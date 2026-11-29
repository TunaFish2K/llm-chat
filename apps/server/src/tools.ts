import { withMessage, type LocalizedMessage } from "@llm-chat/i18n";
import { builtinToolFormatters, type ToolFormatters } from "./tool-presentation";
import { spawn } from "node:child_process";
import { executeShell } from "./shell";
import type { ContainerEnvironments } from "./container-environments";
import type { ExecutionEnvironment } from "@llm-chat/contracts";
import type { ReadonlyShellManager } from "./readonly-shell";
import type { BrowserFetchManager } from "./browser-fetch";
import { lookup } from "node:dns/promises";
import { accessSync, constants as fsConstants } from "node:fs";
import { access as accessAsync, glob, mkdir, readFile, realpath, readdir, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { imageGenerationInputSchema, memoryInputSchema, type AgentSearchConfig, type ToolCatalogItemDto } from "@llm-chat/contracts";
import { describeNetworkError, providerFetch, readBoundedBytes, type ProviderToolDefinition } from "@llm-chat/providers";
import type { Store } from "./database";
import type { AgentSnapshot } from "./generation-types";
import type { TaskManager } from "./background-tasks";
import type { ImageService } from "./images";
import type { ImageGenerationManager } from "./image-generation";
import { mcpManager } from "./mcp";
import { ServiceSettings } from "./service-settings";

export const MAX_TOOL_OUTPUT = 32 * 1024;
const MAX_BACKGROUND_READ_BYTES = 128 * 1024;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_READ_BYTES = 40 * 1024;
const DEFAULT_READ_LINES = 400;
const MAX_READ_LINES = 2000;
const DEFAULT_LIST_LIMIT = 500;
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", "target", "__pycache__", ".venv"]);

type JsonObject = Record<string, unknown>;

export interface ServerTool extends ToolFormatters {
  error?: string | null;
  errorI18n?: LocalizedMessage;
  definition: ProviderToolDefinition;
  label: string;
  category: ToolCatalogItemDto["category"];
  available: boolean;
  containerAutoApproval?: boolean;
  requiresApproval: (input: JsonObject) => boolean | Promise<boolean>;
  execute: (input: JsonObject, signal: AbortSignal, context?: ToolExecutionContext) => Promise<string>;
  activatesTools?: (input: JsonObject) => string[] | Promise<string[]>;
  sourceKind?: "builtin" | "plugin" | "mcp";
  sourceId?: string;
  sourceName?: string;
  revision?: string;
}

export interface ToolExecutionContext {
  conversationId: string;
  generationId: string;
  toolCallId: string;
  snapshot: AgentSnapshot;
}

export interface ToolDependencies {
  environments?: ContainerEnvironments;
  environment?: ExecutionEnvironment;
  conversationId?: string;
  readonlyShell?: ReadonlyShellManager;
  browser?: BrowserFetchManager;
  lookup?: typeof lookup;
  taskManager?: TaskManager;
  imageService?: ImageService;
  imageManager?: ImageGenerationManager;
  workspacePath?: string | null;
  attachmentWorkspacePath?: string;
}

export async function buildServerTools(
  store: Store,
  includeDisabled = false,
  dependencies: ToolDependencies = {}
): Promise<ServerTool[]> {
  const workspace = Object.prototype.hasOwnProperty.call(dependencies, "workspacePath")
    ? dependencies.workspacePath ?? null
    : resolve(store.dataDir, "workspace");
  const container = dependencies.environment?.type === "container" ? dependencies.environment : null;
  const hostUnsandboxed = dependencies.environment?.type === "host" && dependencies.environment.sandbox === false;
  const skills = resolve(store.dataDir, "skills");
  const attachments = dependencies.attachmentWorkspacePath ?? null;
  await Promise.all([
    ...(workspace ? [mkdir(workspace, { recursive: true, mode: 0o700 })] : []),
    ...(attachments ? [mkdir(attachments, { recursive: true, mode: 0o700 })] : []),
    mkdir(skills, { recursive: true, mode: 0o700 })
  ]);
  const rootFor = (input: JsonObject): string => {
    const requested = input.workspace === "attachments" ? attachments : workspace;
    if (!requested) throw new Error(input.workspace === "attachments" ? "Conversation attachment workspace is unavailable" : "Conversation has no project workspace");
    return requested;
  };
  const services = new ServiceSettings(store);
  const workspaceProperty = { workspace: workspaceSelectorProperty() };

  const tools: ServerTool[] = [
    {
      ...tool("browser_fetch", "浏览器读取网页", "web", "Load a public webpage in an isolated headless Firefox browser, execute page JavaScript and return readable text. Use for pages that need a real browser. Does not solve CAPTCHAs or log in. Private addresses are blocked.", {
        url: stringProperty("Public HTTP or HTTPS URL")
      }, false, async (input, signal) => {
        if (!dependencies.browser) throw withMessage(new Error("浏览器运行时不可用"), "error.browser_runtime_unavailable");
        return dependencies.browser.fetch(requiredString(input, "url"), signal, Boolean(container));
      }, dependencies.browser?.available ?? false),
      ...(dependencies.browser?.errorI18n ? { errorI18n: dependencies.browser.errorI18n } : {}),
      error: dependencies.browser?.error ?? null
    },
    tool("get_time_info", "当前时间", "local", "Get the server's current local date, time, timezone, UTC offset, and Unix timestamp.", {}, false,
      async () => JSON.stringify(timeInfo())),
    tool("eval_javascript", "JavaScript", "local", "Run a calculation in an isolated JavaScript context. No Node.js, filesystem, network, or DOM APIs are available.", {
      code: stringProperty("JavaScript code to evaluate. The last expression is returned.")
    }, true, async (input, signal) => runJavascript(requiredString(input, "code"), signal)),
    tool("fetch_url", "读取网页", "web", "Fetch a public HTTP or HTTPS URL and return readable text. Private and loopback addresses are blocked.", {
      url: stringProperty("Public HTTP or HTTPS URL")
    }, false, async (input, signal) => fetchPublicText(requiredString(input, "url"), signal, dependencies.lookup ?? lookup, Boolean(container))),
    tool("search_web", "网页搜索", "web", "Use action=list_engines to list available search services in recommended order. Use action=search (default) to search. Prefer earlier services unless another fits the task better. Omit engine_id to use the first available service. Returns titles, URLs, and snippets.", {
      action: { type: "string", enum: ["list_engines", "search"] },
      engine_id: stringProperty("Readable service id from list_engines, such as tavily or searxng"),
      query: stringProperty("Focused search query"),
      limit: integerProperty("Number of results, 1 to 10")
    }, false, async (input, signal) => {
      const engines = services.engines().filter((engine) => engine.available);
      if (input.action === "list_engines") return JSON.stringify({ engines: engines.map((engine, index) => ({ id: engine.id, name: engine.provider === "tavily" ? "Tavily" : "SearXNG", priority: index + 1 })) });
      const engine = input.engine_id ? engines.find((item) => item.id === input.engine_id) : engines[0];
      if (!engine) throw new Error("No matching enabled search engine. Use action=list_engines to see available services.");
      return searchWeb(engine, engine.apiKey, requiredString(input, "query"), optionalInteger(input, "limit", 5, 1, 10), signal);
    }),
    tool("image_generate", "生成图片", "local", "Use action=list_models to list available image models and readable model_id values in recommended order. Prefer earlier models unless another fits the task better. Use action=generate (default) with prompt and optional model_id to generate, edit, inpaint, or vary images. Omit model_id to use the first available model. For image edits, prefer operation=edit with the original reference_asset_ids and a natural-language description of the desired change and what to preserve. Delegate visual localization, removal, and background reconstruction to the image model. For example, to remove UI in the upper-right corner, send the original image and that instruction directly. Do not first measure coordinates, crop, create masks, or run image-processing scripts unless the user explicitly requests pixel-level control, or a direct edit fails and such processing is necessary. Results are saved as image assets.", {
      action: { type: "string", enum: ["list_models", "generate"] },
      model_id: stringProperty("Readable model id returned by list_models, for example openai/gpt-image-2"),
      prompt: stringProperty("Natural-language image request. For edits, describe the desired change and what to preserve; semantic locations such as 'upper-right UI' are sufficient without measured coordinates."),
      operation: { type: "string", enum: ["generate", "edit", "inpaint", "variation"] },
      reference_asset_ids: { type: "array", items: { type: "string", format: "uuid" }, maxItems: 4, description: "Original image asset IDs to edit or use as references. Prefer passing the original directly rather than preprocessing it." },
      mask_asset_id: { type: ["string", "null"], format: "uuid", description: "Optional mask for precise region control; omit for ordinary natural-language edits." },
      negative_prompt: stringProperty("Optional negative prompt"),
      count: integerProperty("Number of images, 1 to 4"),
      aspect_ratio: stringProperty("Optional aspect ratio such as 1:1 or 16:9"),
      size: stringProperty("Provider image size"),
      quality: { type: "string", enum: ["auto", "low", "medium", "high"] },
      output_format: { type: "string", enum: ["png", "jpeg", "webp"] },
      seed: integerProperty("Optional deterministic seed"),
      strength: { type: "number", minimum: 0, maximum: 1 },
      provider_options: { type: "object", additionalProperties: true }
    }, (input) => input.action !== "list_models", async (input, signal, context) => {
      const models = services.images().filter((model) => model.available);
      if (input.action === "list_models") return JSON.stringify({ models: models.map(({ modelId: _internal, enabled: _enabled, available: _available, ...model }, index) => ({ ...model, model_id: model.id, priority: index + 1,
        operations: model.protocol === "google-imagen" ? ["generate"] : model.protocol === "google-interactions" ? ["generate", "edit"] : ["generate", "edit", "inpaint", "variation"] })) });
      if (!dependencies.imageManager || !context) throw new Error("Image generation service and tool context are required");
      const selected = input.model_id ? models.find((model) => model.id === input.model_id || model.modelId === input.model_id) : models[0];
      if (!selected) throw new Error("No matching enabled image model. Use action=list_models to see available model_id values.");
      const parsed = imageGenerationInputSchema.safeParse({
        modelId: selected.modelId,
        prompt: input.prompt,
        ...(input.operation !== undefined ? { operation: input.operation } : {}),
        ...(input.reference_asset_ids !== undefined ? { referenceAssetIds: input.reference_asset_ids } : {}),
        ...(input.mask_asset_id !== undefined ? { maskAssetId: input.mask_asset_id } : {}),
        ...(input.negative_prompt !== undefined ? { negativePrompt: input.negative_prompt } : {}),
        ...(input.count !== undefined ? { count: input.count } : {}),
        ...(input.aspect_ratio !== undefined ? { aspectRatio: input.aspect_ratio } : {}),
        ...(input.size !== undefined ? { size: input.size } : {}),
        ...(input.quality !== undefined ? { quality: input.quality } : {}),
        ...(input.output_format !== undefined ? { outputFormat: input.output_format } : {}),
        ...(input.seed !== undefined ? { seed: input.seed } : {}),
        ...(input.strength !== undefined ? { strength: input.strength } : {}),
        ...(input.provider_options !== undefined ? { providerOptions: input.provider_options } : {})
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        if (issue?.path[0] === "modelId") {
          throw new Error("Choose a model_id returned by action=list_models.");
        }
        throw withMessage(new Error(`image_generate 参数无效：${parsed.error.issues.map((item) => `${item.path.join(".") || "input"} ${item.message}`).join("；")}`), "error.invalid_image_generate_arguments", { value1: parsed.error.issues.map((item) => `${item.path.join(".") || "input"} ${item.message}`).join("；") });
      }
      const request = parsed.data;
      const job = await dependencies.imageManager.createAndWait({
        conversationId: context.conversationId,
        toolCallId: context.toolCallId,
        input: request
      }, signal);
      if (job.status !== "completed") throw new Error(job.error?.message ?? `图片生成任务${job.status}`);
      return JSON.stringify({
        jobId: job.id,
        status: job.status,
        revisedPrompt: job.revisedPrompt,
        assets: job.outputAssets,
        markdown: job.outputAssets.map((asset) => `![${asset.fileName}](${asset.url})`).join("\n")
      });
    }),
    tool("recent_chats", "最近对话", "conversation", "List recent conversation titles and update times. Use conversation_search to read matching content.", {
      limit: integerProperty("Number of conversations, 1 to 30")
    }, false, async (input) => JSON.stringify(store.recentChats(optionalInteger(input, "limit", 10, 1, 30)))),
    tool("conversation_search", "搜索对话", "conversation", "Search the user's server-side conversation history for a focused text query.", {
      query: stringProperty("Text to search for"),
      limit: integerProperty("Maximum results, 1 to 50")
    }, false, async (input) => JSON.stringify(store.searchChats(requiredString(input, "query"), optionalInteger(input, "limit", 15, 1, 50)))),
    tool("memory_tool", "长期记忆", "memory", "Create, edit, or delete durable user memories. Avoid sensitive personal data and merge duplicates.", {
      action: { type: "string", enum: ["create", "edit", "delete"], description: "Memory operation" },
      id: integerProperty("Memory id for edit or delete"),
      content: stringProperty("Memory text for create or edit")
    }, (input) => input.action === "delete", async (input) => memoryAction(store, input)),
    tool("workspace_list", "列出文件", "workspace", "List files and directories relative to the conversation workspace root (directories end with /). Use . for the root. Recursive listings skip common build/dependency directories (.git, node_modules, dist, etc.) by default.", {
      ...workspaceProperty,
      path: workspacePathProperty("Directory to list"),
      recursive: booleanProperty("List recursively"),
      max_depth: integerProperty("Maximum depth when recursive=true, 1 to 10; defaults to 3"),
      include_ignored: booleanProperty("Include ignored directories (.git, node_modules, dist, etc.) when recursive=true; defaults to false")
    }, false, async (input) => listWorkspace(rootFor(input), optionalString(input, "path") ?? ".", Boolean(input.recursive), optionalInteger(input, "max_depth", 3, 1, 10), Boolean(input.include_ignored)), Boolean(workspace || attachments)),
    tool("workspace_read_file", "读取文件", "workspace", "Read a UTF-8 text file relative to the conversation workspace root with line numbers (1-based). Supports offset and limit for paginating large files (defaults to 400 lines / 40 KiB per call).", {
      ...workspaceProperty,
      path: workspacePathProperty("File to read"),
      offset: integerProperty("1-based starting line number; defaults to 1"),
      limit: integerProperty("Maximum number of lines to read, 1 to 2000; defaults to 400")
    }, false, async (input) => readWorkspaceFile(rootFor(input), requiredString(input, "path"), optionalInteger(input, "offset", 1, 1, Number.MAX_SAFE_INTEGER), optionalInteger(input, "limit", DEFAULT_READ_LINES, 1, MAX_READ_LINES)), Boolean(workspace || attachments)),
    tool("workspace_write_file", "写入文件", "workspace", "Write a UTF-8 text file using a path relative to the conversation workspace root. The returned path is also workspace-relative.", {
      ...workspaceProperty, path: workspacePathProperty("File to write"),
      text: stringProperty("Complete UTF-8 file content"),
      overwrite: booleanProperty("Whether an existing file may be replaced; defaults to true")
    }, true, async (input) => writeWorkspaceFile(rootFor(input), requiredString(input, "path"), requiredString(input, "text"), input.overwrite !== false), Boolean(workspace || attachments)),
    tool("workspace_edit_file", "编辑文件", "workspace", "Replace text in a UTF-8 file relative to the conversation workspace root and return a unified diff. Matches exact text first, with safe EOL and trailing-whitespace fallbacks when unique.", {
      ...workspaceProperty, path: workspacePathProperty("File to edit"),
      old_text: stringProperty("Text to replace (without line-number prefixes)"),
      new_text: stringProperty("Replacement text"),
      replace_all: booleanProperty("Replace every occurrence; defaults to false")
    }, true, async (input) => editWorkspaceFile(rootFor(input), input), Boolean(workspace || attachments)),
    tool("workspace_glob", "查找文件", "workspace", "Find workspace-relative paths with a glob pattern such as **/*.ts. Returned paths can be used directly by workspace file tools and shell commands.", {
      ...workspaceProperty, pattern: stringProperty("Glob pattern relative to the selected workspace root; use . for the root. Legacy /workspace/... patterns are accepted.")
    }, false, async (input) => globWorkspace(rootFor(input), requiredString(input, "pattern")), Boolean(workspace || attachments)),
    tool("workspace_grep", "搜索文件", "workspace", "Fast text/regex search across UTF-8 workspace files (ripgrep-backed when available; skips binary files, .git, and node_modules). Returns compact path:line matches or matching file paths.", {
      ...workspaceProperty,
      query: stringProperty("Text or regular expression"),
      pattern: stringProperty("File glob relative to the conversation workspace root; defaults to **/* (all files). Legacy /workspace/... patterns are accepted."),
      regex: booleanProperty("Treat query as a regular expression; defaults to false"),
      case_sensitive: booleanProperty("Case-sensitive search; defaults to false"),
      context_lines: integerProperty("Context lines before and after each match, 0 to 10; defaults to 0"),
      files_only: booleanProperty("Return only matching file paths; defaults to false"),
      limit: integerProperty("Maximum match lines or files, 1 to 500; defaults to 100")
    }, false, async (input, signal) => grepWorkspace(rootFor(input), input, signal), Boolean(workspace || attachments)),
    {
      ...tool("workspace_shell_readonly", "只读命令", "workspace", "Prefer this tool for local file reading, searching and analysis with shell pipelines, loops, or installed Node/Python scripts. Runs in a Linux sandbox with NO network. The conversation project is read-only at /workspace and attachments at /attachments. Select workspace and use a relative cwd (default .). Only /tmp is writable (64 MiB, erased after each call); return results through stdout. Other host user files are unavailable. Writes to project files fail; never automatically retry them with workspace_shell.", {
        ...workspaceProperty,
        command: stringProperty("Shell command for local reading or analysis; no network or host file writes"),
        cwd: workspacePathProperty("Working directory inside the selected workspace"),
        timeout: integerProperty("Timeout in seconds, 1 to 120; defaults to 30")
      }, false, async (input, signal) => {
        if (!dependencies.readonlyShell) throw withMessage(new Error("只读 Shell 运行时不可用"), "error.read_only_shell_runtime_unavailable");
        return dependencies.readonlyShell.execute({
          command: requiredString(input, "command"), project: workspace, attachments,
          workspace: input.workspace === "attachments" ? "attachments" : "project",
          cwd: optionalString(input, "cwd") ?? ".",
          timeout: optionalInteger(input, "timeout", 30, 1, 120) * 1000
        }, signal);
      }, Boolean((workspace || attachments) && dependencies.readonlyShell?.available)),
      ...(dependencies.readonlyShell?.errorI18n ? { errorI18n: dependencies.readonlyShell.errorI18n } : {}),
      error: dependencies.readonlyShell?.error ?? (!dependencies.readonlyShell ? "只读 Shell 运行时不可用" : null)
    },
    tool("workspace_shell", "运行命令", "workspace", hostUnsandboxed
      ? "Run a shell command directly on the host inside the selected workspace with the host's shell and environment (HOME, PATH, git/ssh, toolchains, proxies). Use workspace-relative paths and . for the workspace root. Foreground timeout up to 300s (default 60s)."
      : "Run a shell command in the conversation workspace with user approval by default. Prefer workspace_shell_readonly for local reading, searching and analysis. This tool runs without the read-only sandbox. Use workspace-relative paths and . for the workspace root. Foreground timeout up to 300s (default 60s).", {
      ...workspaceProperty, command: stringProperty("Shell command; use paths relative to the conversation workspace root selected by workspace"),
      cwd: workspacePathProperty("Working directory for the command"),
      timeout: integerProperty("Timeout in seconds, 1 to 300; defaults to 60")
    }, true, async (input, signal) => {
      if (!container) return runShell(rootFor(input), input, signal, hostUnsandboxed);
      if (!dependencies.environments || !dependencies.conversationId) throw new Error("Container environment unavailable");
      const root = rootFor(input);
      const cwd = await workspacePath(root, optionalString(input, "cwd") ?? ".");
      const inside = input.workspace === "attachments" ? "/attachments" : "/workdir";
      return dependencies.environments.execute(dependencies.conversationId, container, workspace,
        requiredString(input, "command"), resolve(inside, relative(root, cwd)),
        optionalInteger(input, "timeout", 60, 1, 300) * 1000, signal);
    }, Boolean(workspace || attachments)),
    tool("workspace_publish_image", "发布图片", "workspace", "Import an image from the conversation workspace into immutable llm-chat storage and return a permanent Markdown image link. The published image is also shown to you on your next step, so use this to look at any image you only know by path, such as an uploaded image attachment (workspace=\"attachments\", path from <attached_files>). Use this before showing a machine-local image to the user.", {
      ...workspaceProperty, path: workspacePathProperty("Image file to publish"),
      alt: stringProperty("Short alternative text for the image")
    }, false, async (input, _signal, context) => {
      if (!dependencies.imageService || !context) throw new Error("Image service and tool context are required");
      const asset = await dependencies.imageService.importWorkspaceImage(rootFor(input), normalizeWorkspaceInput(requiredString(input, "path")));
      store.attachImageToToolCall(context.toolCallId, asset.id);
      const alt = (optionalString(input, "alt") ?? asset.fileName).replace(/[\[\]]/g, "").trim() || "image";
      return JSON.stringify({ asset, markdown: `![${alt}](${asset.url})` });
    }, Boolean((workspace || attachments) && dependencies.imageService)),
    tool("workspace_publish_file", "发布文件", "workspace", "Import a file from the selected workspace into immutable llm-chat storage and return a permanent Markdown link. Publishing requires approval because it exposes machine-local data to the user.", {
      ...workspaceProperty,
      path: workspacePathProperty("File to publish"),
      label: stringProperty("Optional download label"),
      mime_type: stringProperty("Optional MIME type; defaults to application/octet-stream")
    }, true, async (input, _signal, context) => {
      if (!dependencies.imageService || !context) throw new Error("File service and tool context are required");
      const asset = await dependencies.imageService.importWorkspaceFile(
        rootFor(input), normalizeWorkspaceInput(requiredString(input, "path")), optionalString(input, "mime_type") ?? "application/octet-stream"
      );
      store.attachFileToToolCall(context.toolCallId, asset.id);
      const label = (optionalString(input, "label") ?? asset.fileName).replace(/[\[\]]/g, "").trim() || "file";
      const markdown = asset.kind === "image" ? `![${label}](${asset.url})` : `[${label}](${asset.url})`;
      return JSON.stringify({ asset, markdown });
    }, Boolean((workspace || attachments) && dependencies.imageService))
  ];

  if (dependencies.taskManager) tools.push(...backgroundTools(dependencies.taskManager, rootFor));

  const skillList = await listSkills(skills);
  tools.push(tool("use_skill", "加载 Skill", "skill", skillList.length
    ? `Load a server-side skill's instructions or a linked file. Available skills: ${skillList.map((item) => `${item.name}: ${item.description}`).join("; ")}`
    : "Load a server-side skill's instructions.", {
      name: stringProperty("Skill name"),
      path: stringProperty("Optional relative file path from a link in SKILL.md")
    }, false, async (input) => useSkill(skills, skillList, input), skillList.length > 0));

  tools.push(...await mcpManager(store).tools());

  if (container) {
    for (const entry of tools) {
      if (entry.category === "mcp" || (entry.sourceKind && entry.sourceKind !== "builtin")) continue;
      if (entry.definition.name.startsWith("workspace_") || entry.definition.name.startsWith("background_")) {
        entry.containerAutoApproval = true;
        entry.requiresApproval = () => false;
      }
      if (entry.definition.name === "workspace_shell") entry.definition.description = "Run a command inside the conversation container without approval. The selected project is mounted at /workdir and attachments at /attachments. Host networking is shared, including localhost and TUN routing. Use this tool for reading, writing, installing dependencies with sudo, and running programs. Relative cwd defaults to the selected workspace root.";
      if (["fetch_url", "browser_fetch"].includes(entry.definition.name)) entry.definition.description = entry.definition.description.replace(/Public HTTP/g, "HTTP").replace(/public HTTP/g, "HTTP").replace(/public webpage/g, "webpage").replace(/Private.*?blocked\./g, "Localhost and private network addresses are allowed in this environment.");
    }
    return tools.filter(entry => entry.definition.name !== "workspace_shell_readonly");
  }
  if (hostUnsandboxed) {
    return tools.filter(entry => entry.definition.name !== "workspace_shell_readonly");
  }
  return tools;
}

export async function toolCatalog(store: Store, dependencies: ToolDependencies = {}): Promise<ToolCatalogItemDto[]> {
  const tools = await buildServerTools(store, true, dependencies);
  return Promise.all(tools.map(async (entry): Promise<ToolCatalogItemDto> => ({
    name: entry.definition.name,
    label: entry.label,
    description: TOOL_UI_DESCRIPTIONS[entry.definition.name] ?? entry.definition.description,
    category: entry.category,
    requiresApproval: await entry.requiresApproval({}),
    available: entry.available,
    approvalMode: "dynamic",
    sourceKind: entry.sourceKind ?? (entry.category === "mcp" ? "mcp" : "builtin"),
    ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
    ...(entry.sourceName ? { sourceName: entry.sourceName } : {}),
    ...(entry.revision ? { revision: entry.revision } : {})
  })));
}

const TOOL_UI_DESCRIPTIONS: Record<string, string> = {
  get_time_info: "读取服务端当前日期、时间、时区和时间戳。",
  eval_javascript: "在无 Node.js、文件、网络和 DOM 权限的隔离环境中执行计算。",
  fetch_url: "读取公开 HTTP/HTTPS 网页；自动阻止私网和回环地址。",
  search_web: "列出全局可用搜索引擎，或选择引擎搜索网页。",
  image_generate: "使用已配置的图片模型生成、编辑或变体图片。",
  recent_chats: "列出最近对话的标题和更新时间。",
  conversation_search: "在服务端保存的历史对话中搜索内容。",
  memory_tool: "增删改跨会话长期记忆；记忆会加入后续对话上下文。",
  workspace_list: "列出服务端沙箱工作区中的文件和目录。",
  workspace_read_file: "读取沙箱工作区内的 UTF-8 文本文件。",
  workspace_write_file: "在沙箱工作区内创建或覆盖文本文件。",
  workspace_edit_file: "通过精确文本替换修改沙箱工作区文件。",
  workspace_glob: "使用 glob 模式查找沙箱工作区文件。",
  workspace_grep: "按文本或正则表达式搜索沙箱工作区文件。",
  workspace_shell: "在工作目录中运行未隔离的 Shell 命令，默认需要审批；本地读取和分析优先使用只读命令。",
  workspace_shell_readonly: "在只读沙箱中读取、搜索和分析当前工作目录及附件；不联网，临时文件在调用结束后销毁。默认免审批。",
  workspace_publish_image: "把工作区图片导入为不可变应用资产，并返回可在回复中使用的永久 Markdown 链接；发布后的图片也会交给模型查看。",
  workspace_publish_file: "把工作区文件导入为不可变应用资产，并返回永久下载链接。发布前需要批准。",
  use_skill: "按需加载服务端 Skills 目录中的专用说明。"
};

function backgroundTools(manager: TaskManager, rootFor: (input: JsonObject) => string): ServerTool[] {
  return [
    tool("background_start", "启动后台任务", "background", "Start a long-running command in the frozen conversation workspace and return its task id immediately. Use paths relative to the workspace root in the command.", {
      workspace: workspaceSelectorProperty(),
      command: stringProperty("Shell command; use paths relative to the selected workspace root"),
      mode: { type: "string", enum: ["pipe", "pty"], description: "Use pty for interactive terminal programs" },
      expected_duration_seconds: integerProperty("Optional expected duration in seconds"),
      hard_timeout_seconds: integerProperty("Optional hard timeout in seconds")
    }, true, async (input, _signal, context) => {
      if (!context) throw new Error("Tool execution context is required");
      const task = manager.create({
        conversationId: context.conversationId, generationId: context.generationId, snapshot: context.snapshot,
        workspacePath: rootFor(input),
        containerCwd: input.workspace === "attachments" ? "/attachments" : "/workdir",
        command: requiredString(input, "command"), mode: input.mode === "pty" ? "pty" : "pipe",
        expectedDurationMs: optionalPositiveSeconds(input, "expected_duration_seconds"),
        hardTimeoutMs: optionalPositiveSeconds(input, "hard_timeout_seconds")
      });
      return JSON.stringify(task);
    }),
    tool("background_list", "后台任务列表", "background", "List background tasks for this conversation.", {}, false,
      async (_input, _signal, context) => JSON.stringify(manager.list(context ? { conversationId: context.conversationId } : {}))),
    tool("background_status", "后台任务状态", "background", "Read current background task metadata.", {
      task_id: stringProperty("Background task id")
    }, false, async (input, _signal, context) => JSON.stringify(requireOwnedTask(manager, requiredString(input, "task_id"), context))),
    tool("background_read", "读取后台输出", "background", "Read incremental task output from a byte cursor. PTY tasks also return a terminal screen projection.", {
      task_id: stringProperty("Background task id"), cursor: integerProperty("Last returned cursor"), limit: integerProperty("Maximum bytes, capped at 131072")
    }, false, async (input, _signal, context) => {
      const id = requiredString(input, "task_id");
      requireOwnedTask(manager, id, context);
      return JSON.stringify(await manager.read(id, optionalInteger(input, "cursor", 0, 0, Number.MAX_SAFE_INTEGER), optionalInteger(input, "limit", MAX_BACKGROUND_READ_BYTES, 1, MAX_BACKGROUND_READ_BYTES)));
    }),
    tool("background_wait", "等待后台输出", "background", "Wait until output settles, task state changes, or timeout expires. Cancelling this call does not stop the task.", {
      task_id: stringProperty("Background task id"), cursor: integerProperty("Last returned cursor"),
      timeout_seconds: integerProperty("Wait timeout, 1 to 120 seconds"), quiet_period_ms: integerProperty("Output quiet period")
    }, false, async (input, signal, context) => {
      const id = requiredString(input, "task_id");
      requireOwnedTask(manager, id, context);
      return JSON.stringify(await abortable(manager.wait(
      id, optionalInteger(input, "cursor", 0, 0, Number.MAX_SAFE_INTEGER),
      optionalInteger(input, "timeout_seconds", 30, 1, 120) * 1_000,
      optionalInteger(input, "quiet_period_ms", 500, 0, 30_000)
    ), signal));
    }),
    tool("background_write", "写入后台终端", "background", "Send raw input to a running background task. A non-empty audit reason is required.", {
      task_id: stringProperty("Background task id"), data: stringProperty("Raw input"), reason: stringProperty("Audit reason")
    }, true, async (input, _signal, context) => {
      const id = requiredString(input, "task_id"); requireOwnedTask(manager, id, context);
      return JSON.stringify(manager.write(id, requiredString(input, "data"), requiredString(input, "reason")));
    }),
    tool("background_stop", "停止后台任务", "background", "Stop a queued or running background task. A non-empty audit reason is required.", {
      task_id: stringProperty("Background task id"), reason: stringProperty("Audit reason")
    }, true, async (input, _signal, context) => {
      const id = requiredString(input, "task_id"); requireOwnedTask(manager, id, context);
      return JSON.stringify(manager.stop(id, requiredString(input, "reason")));
    })
  ];
}

function requireOwnedTask(manager: TaskManager, id: string, context?: ToolExecutionContext) {
  const task = manager.get(id);
  if (!task) throw new Error("Background task not found");
  if (context && task.conversationId !== context.conversationId) throw new Error("Background task belongs to another conversation");
  return task;
}

function optionalPositiveSeconds(input: JsonObject, name: string): number | null {
  const value = input[name];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value * 1_000) : null;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolvePromise, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function toolSystemPrompt(store: Store): string {
  const memories = store.listMemories();
  if (!memories.length) return "";
  return `<memories>\n${memories.map((item) => `  <memory id="${item.id}">${escapeXml(item.content)}</memory>`).join("\n")}\n</memories>`;
}

function clipHeadTail(value: string, budget: number): string {
  if (value.length <= budget) return value;
  const marker = `\n... [truncated ${value.length - budget} characters] ...\n`;
  const contentBudget = Math.max(0, budget - marker.length);
  if (contentBudget < 64) return value.slice(-budget);
  const head = Math.floor(contentBudget * 0.25);
  const tail = contentBudget - head;
  return `${value.slice(0, head)}${marker}${value.slice(-tail)}`;
}

export function truncateShellToolOutput(
  stdout: string,
  stderr: string,
  budget = MAX_TOOL_OUTPUT
): { stdout: string; stderr: string } {
  if (stdout.length + stderr.length <= budget) return { stdout, stderr };
  const half = Math.floor(budget / 2);
  let stdoutBudget: number;
  let stderrBudget: number;
  if (stdout.length <= half) {
    stdoutBudget = stdout.length;
    stderrBudget = budget - stdout.length;
  } else if (stderr.length <= half) {
    stderrBudget = stderr.length;
    stdoutBudget = budget - stderr.length;
  } else {
    stdoutBudget = half;
    stderrBudget = budget - half;
  }
  return {
    stdout: clipHeadTail(stdout, stdoutBudget),
    stderr: clipHeadTail(stderr, stderrBudget)
  };
}

export async function persistLargeToolOutput(
  store: Store,
  callId: string,
  output: string,
  conversationId?: string
): Promise<string> {
  if (output.length <= MAX_TOOL_OUTPUT) return output;
  const safeName = callId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const relativeAttachmentPath = `tool-outputs/${safeName}.txt`;
  const directory = conversationId
    ? resolve(store.dataDir, "attachment-workspaces", conversationId, "tool-outputs")
    : resolve(store.dataDir, "tool_outputs");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = resolve(directory, `${safeName}.txt`);
  await writeFile(path, output, { mode: 0o600 });
  const readHint = conversationId
    ? `Full output saved to attachment workspace. Call workspace_read_file with workspace="attachments", path="${relativeAttachmentPath}", offset=1 to read it.`
    : `Full output saved server-side at ${path}`;
  try {
    const result = JSON.parse(output);
    if (typeof result?.stdout === "string" && typeof result?.stderr === "string") {
      const trimmed = truncateShellToolOutput(result.stdout, result.stderr, MAX_TOOL_OUTPUT);
      return JSON.stringify({
        ...result,
        stdout: trimmed.stdout,
        stderr: trimmed.stderr,
        truncated: true,
        ...(conversationId ? { fullOutputWorkspace: "attachments", fullOutputPath: relativeAttachmentPath } : { fullOutputPath: path }),
        fullOutputHint: readHint,
        originalCharacters: output.length
      });
    }
  } catch { /* Non-JSON tools retain their plain-text preview. */ }
  const head = Math.floor(MAX_TOOL_OUTPUT * 0.25);
  const tail = MAX_TOOL_OUTPUT - head;
  return `${output.slice(0, head)}\n\n[Output truncated: ${output.length} characters. Showing first ${head} and last ${tail} characters. ${readHint}]\n\n${output.slice(-tail)}`;
}

function tool(
  name: string,
  label: string,
  category: ServerTool["category"],
  description: string,
  properties: Record<string, unknown>,
  approval: boolean | ((input: JsonObject) => boolean),
  execute: ServerTool["execute"],
  available = true
): ServerTool {
  return {
    ...builtinToolFormatters(name),
    definition: {
      name,
      description,
      inputSchema: { type: "object", properties, required: inferRequired(name) }
    },
    label,
    category,
    available,
    requiresApproval: typeof approval === "function" ? approval : () => approval,
    execute
  };
}

function inferRequired(name: string): string[] {
  return ({
    eval_javascript: ["code"], fetch_url: ["url"], browser_fetch: ["url"], search_web: [], conversation_search: ["query"], image_generate: [],
    memory_tool: ["action"], workspace_read_file: ["path"], workspace_write_file: ["path", "text"],
    workspace_edit_file: ["path", "old_text", "new_text"], workspace_glob: ["pattern"],
    workspace_grep: ["query"], workspace_shell: ["command"], workspace_shell_readonly: ["command"], use_skill: ["name"],
    background_start: ["command"], background_status: ["task_id"], background_read: ["task_id"],
    background_wait: ["task_id"], background_write: ["task_id", "data", "reason"], background_stop: ["task_id", "reason"],
  } as Record<string, string[]>)[name] ?? [];
}

function stringProperty(description: string): JsonObject { return { type: "string", description }; }
function workspacePathProperty(subject: string): JsonObject {
  return stringProperty(`${subject}, relative to the conversation workspace root. Use . for the root. Legacy /workspace paths are accepted.`);
}
function workspaceSelectorProperty(): JsonObject {
  return { type: "string", enum: ["project", "attachments"], default: "project", description: "Select project workspace or the isolated conversation attachment workspace" };
}
function integerProperty(description: string): JsonObject { return { type: "integer", description }; }
function booleanProperty(description: string): JsonObject { return { type: "boolean", description }; }

function requiredString(input: JsonObject, name: string): string {
  const value = input[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value;
}
function optionalString(input: JsonObject, name: string): string | undefined {
  return typeof input[name] === "string" ? input[name] as string : undefined;
}
function optionalInteger(input: JsonObject, name: string, fallback: number, min: number, max: number): number {
  const value = typeof input[name] === "number" ? Math.floor(input[name]) : fallback;
  return Math.min(max, Math.max(min, value));
}

function timeInfo(): JsonObject {
  const now = new Date();
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    datetime: now.toISOString(),
    local_datetime: new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long", timeZone: zone }).format(now),
    timezone: zone,
    utc_offset_minutes: -now.getTimezoneOffset(),
    timestamp_ms: now.getTime()
  };
}

async function runJavascript(code: string, signal: AbortSignal): Promise<string> {
  const wrapper = `const vm=require('node:vm');const code=Buffer.from(process.argv[1],'base64').toString();const logs=[];const console=Object.freeze({log:(...v)=>logs.push(v.join(' ')),info:(...v)=>logs.push(v.join(' ')),warn:(...v)=>logs.push(v.join(' ')),error:(...v)=>logs.push(v.join(' '))});try{const result=vm.runInNewContext(code,{console},{timeout:1500});process.stdout.write(JSON.stringify({result:result===undefined?null:result,logs}));}catch(error){process.stderr.write(String(error&&error.message||error));process.exitCode=1;}`;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--permission", "-e", wrapper, Buffer.from(code).toString("base64")], {
      stdio: ["ignore", "pipe", "pipe"], signal
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_TOOL_OUTPUT) stdout += String(chunk).slice(0, MAX_TOOL_OUTPUT - stdout.length);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_TOOL_OUTPUT) stderr += String(chunk).slice(0, MAX_TOOL_OUTPUT - stderr.length);
    });
    child.on("error", reject);
    child.on("close", (codeValue) => {
      clearTimeout(timer);
      if (codeValue === 0) resolvePromise(stdout || JSON.stringify({ result: null, logs: [] }));
      else reject(new Error(stderr || "JavaScript execution failed"));
    });
  });
}

const DEFAULT_TAVILY_BASE_URL = "https://api.tavily.com";

function searchEndpoint(baseUrl: string): URL {
  const endpoint = new URL(baseUrl);
  if (endpoint.pathname === "/" || !endpoint.pathname) endpoint.pathname = "/search";
  return endpoint;
}

async function searchWeb(
  config: AgentSearchConfig | undefined,
  apiKey: string,
  query: string,
  limit: number,
  signal: AbortSignal
): Promise<string> {
  if (!config) throw new Error("Web search is not configured for this Agent");
  if (config.provider === "tavily") {
    if (!apiKey) throw new Error("Tavily API key is not configured");
    const response = await providerFetch(searchEndpoint(config.baseUrl || DEFAULT_TAVILY_BASE_URL), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        query,
        max_results: limit,
        search_depth: "basic",
        include_answer: false,
        include_raw_content: false
      }),
      signal
    });
    if (!response.ok) throw new Error(`Tavily search returned HTTP ${response.status}`);
    const payload = await response.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return JSON.stringify((payload.results ?? []).slice(0, limit).map((item, index) => ({
      id: index + 1, title: item.title ?? "", url: item.url ?? "", text: item.content ?? ""
    })));
  }

  if (!config.baseUrl) throw new Error("SearXNG is not configured");
  const endpoint = searchEndpoint(config.baseUrl);
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("format", "json");
  const response = await providerFetch(endpoint, {
    headers: { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    signal
  });
  if (!response.ok) throw new Error(`SearXNG search returned HTTP ${response.status}`);
  const payload = await response.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return JSON.stringify((payload.results ?? []).slice(0, limit).map((item, index) => ({
    id: index + 1, title: item.title ?? "", url: item.url ?? "", text: item.content ?? ""
  })));
}

async function fetchPublicText(rawUrl: string, signal: AbortSignal, resolveHost: typeof lookup, allowPrivate = false): Promise<string> {
  let current = new URL(rawUrl);
  for (let redirects = 0; redirects <= 4; redirects += 1) {
    if (allowPrivate) assertHttpUrl(current);
    else await assertPublicUrl(current, resolveHost);
    const response = await providerFetch(current, { redirect: "manual", headers: { "user-agent": "llm-chat-tool/1.0", accept: "text/html,text/plain,application/json" }, signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect response has no Location header");
      current = new URL(location, current);
      continue;
    }
    if (!response.ok) throw new Error(`URL returned HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_FETCH_BYTES) throw new Error("Response is larger than 2 MiB");
    const bytes = await readBoundedBytes(response, MAX_FETCH_BYTES);
    if (!bytes) throw new Error("Response is larger than 2 MiB");
    const contentType = response.headers.get("content-type") ?? "";
    const raw = new TextDecoder().decode(bytes);
    const text = contentType.includes("text/html") ? htmlToText(raw) : raw;
    return JSON.stringify({ url: current.toString(), contentType, text: text.slice(0, MAX_TOOL_OUTPUT) });
  }
  throw new Error("Too many redirects");
}

export function assertHttpUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only HTTP and HTTPS URLs are allowed");
  if (url.username || url.password) throw new Error("URLs with credentials are not allowed");
}

export async function assertPublicUrl(url: URL, resolveHost: typeof lookup): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only HTTP and HTTPS URLs are allowed");
  if (url.username || url.password) throw new Error("URLs with credentials are not allowed");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(hostname) ? [{ address: hostname }] : await resolveHost(hostname, { all: true }).catch((error: unknown) => {
    throw describeNetworkError(error, url) ?? error;
  });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new Error("Private or loopback addresses are blocked");
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 6) {
    const normalized = new URL(`http://[${address}]`).hostname.slice(1, -1);
    // Only global unicast; reject mapped IPv4, local, multicast and transition ranges.
    return !/^[23][0-9a-f]{3}:/.test(normalized) || /^2001:(?:0:|db8:)/.test(normalized)
      || normalized.startsWith("2001::") || normalized.startsWith("2002:");
  }
  if (isIP(address) !== 4) return true;
  const parts = address.split(".").map(Number);
  return parts[0] === 10 || parts[0] === 127 || parts[0] === 0 || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127)
    || (parts[0] === 198 && [18, 19].includes(parts[1]!))
    || parts[0]! >= 224;
}

function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ").trim();
}

async function memoryAction(store: Store, input: JsonObject): Promise<string> {
  const action = requiredString(input, "action");
  if (action === "create") {
    const { content } = memoryInputSchema.parse({ content: requiredString(input, "content") });
    return JSON.stringify(store.createMemory(content));
  }
  const id = optionalInteger(input, "id", 0, 1, Number.MAX_SAFE_INTEGER);
  if (action === "edit") {
    const { content } = memoryInputSchema.parse({ content: requiredString(input, "content") });
    return JSON.stringify(store.updateMemory(id, content));
  }
  if (action === "delete") { store.deleteMemory(id); return JSON.stringify({ success: true, id }); }
  throw new Error(`Unknown memory action: ${action}`);
}

async function workspacePath(root: string, input: string, mustExist = true): Promise<string> {
  const relativePath = normalizeWorkspaceInput(input);
  if (isAbsolute(relativePath)) throw new Error("Path must be inside /workspace");
  const target = resolve(root, relativePath || ".");
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error("Path escapes /workspace");
  if (mustExist) {
    const canonicalRoot = await realpath(root);
    const canonical = await realpath(target);
    if (canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}${sep}`)) throw new Error("Path resolves outside /workspace");
  }
  return target;
}

function normalizeWorkspaceInput(input: string): string {
  if (input === "/workdir" || input === "/attachments") return ".";
  if (input.startsWith("/workdir/")) return input.slice(9) || ".";
  if (input.startsWith("/attachments/")) return input.slice(13) || ".";
  if (input === "/workspace") return ".";
  if (input.startsWith("/workspace/")) return input.slice("/workspace/".length) || ".";
  return input || ".";
}

function displayWorkspacePath(root: string, path: string): string {
  const value = relative(root, path).split(sep).join("/");
  return value || ".";
}

async function listWorkspace(
  root: string,
  path: string,
  recursive: boolean,
  maxDepth = 3,
  includeIgnored = false
): Promise<string> {
  const target = await workspacePath(root, path);
  const canonicalRoot = await realpath(root);
  const lines: string[] = [];
  let truncated = false;

  const walk = async (directory: string, depth: number): Promise<void> => {
    const raw = await readdir(directory, { withFileTypes: true });
    const sorted = [...raw].sort((left, right) => {
      const leftDir = left.isDirectory() ? 0 : 1;
      const rightDir = right.isDirectory() ? 0 : 1;
      return leftDir - rightDir || left.name.localeCompare(right.name, "en");
    });
    for (const entry of sorted) {
      if (recursive && !includeIgnored && entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      if (lines.length >= DEFAULT_LIST_LIMIT) {
        truncated = true;
        return;
      }
      const fullPath = resolve(directory, entry.name);
      const rel = displayWorkspacePath(root, fullPath);
      if (entry.isDirectory()) {
        lines.push(`${rel}/`);
        if (recursive && depth < maxDepth) {
          try {
            const canonicalChild = await realpath(fullPath);
            if (canonicalChild === canonicalRoot || canonicalChild.startsWith(`${canonicalRoot}${sep}`)) {
              await walk(fullPath, depth + 1);
            }
          } catch { /* Skip unreadable or broken directory entries. */ }
          if (truncated) return;
        }
      } else if (entry.isFile()) {
        lines.push(rel);
      } else {
        lines.push(`${rel} (other)`);
      }
    }
  };

  await walk(target, 1);
  if (!lines.length) return "(empty directory)";
  if (truncated) {
    lines.push(`[Truncated at ${DEFAULT_LIST_LIMIT} entries; narrow path or lower max_depth to inspect further]`);
  }
  return lines.join("\n");
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8192);
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

async function readWorkspaceFile(
  root: string,
  path: string,
  offset = 1,
  limit = DEFAULT_READ_LINES
): Promise<string> {
  const target = await workspacePath(root, path);
  const info = await stat(target);
  if (!info.isFile()) throw new Error("Path is not a file");
  if (info.size > MAX_FILE_BYTES) throw new Error("File is larger than 8 MiB");
  const relPath = displayWorkspacePath(root, target);
  const raw = await readFile(target);
  if (isBinaryBuffer(raw)) {
    throw new Error(`File appears to be binary (${info.size} bytes); use workspace_publish_image for images or shell tools to inspect binary files`);
  }
  if (raw.length === 0) return `[path: ${relPath} | empty file (0 lines)]`;
  const text = raw.toString("utf8");
  const allLines = text.split(/\r?\n/);
  if (text.endsWith("\n") && allLines.length > 1 && allLines.at(-1) === "") allLines.pop();
  const totalLines = allLines.length;
  const startIndex = Math.max(0, offset - 1);
  if (startIndex >= totalLines) {
    return `[path: ${relPath} | offset ${offset} exceeds file length (${totalLines} lines)]`;
  }
  const outputLines: string[] = [];
  let usedBytes = 0;
  let byteLimited = false;
  for (let index = startIndex; index < totalLines && outputLines.length < limit; index += 1) {
    const lineNumber = index + 1;
    let lineText = allLines[index] ?? "";
    const formatted = `${lineNumber}| ${lineText}`;
    const lineBytes = Buffer.byteLength(formatted) + 1;
    if (outputLines.length > 0 && usedBytes + lineBytes > MAX_READ_BYTES) {
      byteLimited = true;
      break;
    }
    if (outputLines.length === 0 && lineBytes > MAX_READ_BYTES) {
      const clipped = lineText.slice(0, Math.max(100, MAX_READ_BYTES - 64));
      outputLines.push(`${lineNumber}| ${clipped}... [line truncated]`);
      byteLimited = true;
      break;
    }
    outputLines.push(formatted);
    usedBytes += lineBytes;
  }
  const endLine = startIndex + outputLines.length;
  const hasMore = endLine < totalLines;
  const header = hasMore
    ? `[path: ${relPath} | lines ${offset}-${endLine} of ${totalLines} | ${byteLimited ? "40 KiB limit reached" : "truncated"} — call workspace_read_file with offset=${endLine + 1} to continue]`
    : `[path: ${relPath} | lines ${offset}-${endLine} of ${totalLines}]`;
  return `${header}\n${outputLines.join("\n")}`;
}

async function safeWriteTarget(root: string, path: string): Promise<string> {
  const target = await workspacePath(root, path, false);
  const canonicalRoot = await realpath(root);
  const parent = dirname(target);
  let existingAncestor = parent;
  while (true) {
    try {
      const canonicalAncestor = await realpath(existingAncestor);
      if (canonicalAncestor !== canonicalRoot && !canonicalAncestor.startsWith(`${canonicalRoot}${sep}`)) {
        throw new Error("Path resolves outside /workspace");
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      existingAncestor = dirname(existingAncestor);
    }
  }
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const canonicalParent = await realpath(parent);
  if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(`${canonicalRoot}${sep}`)) {
    throw new Error("Path resolves outside /workspace");
  }
  try {
    const canonical = await realpath(target);
    if (canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}${sep}`)) {
      throw new Error("Path resolves outside /workspace");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return target;
}

async function writeWorkspaceFile(root: string, path: string, text: string, overwrite: boolean): Promise<string> {
  const target = await safeWriteTarget(root, path);
  if (!overwrite) {
    try { await accessAsync(target, fsConstants.F_OK); throw new Error("File already exists"); } catch (error) {
      if (error instanceof Error && error.message === "File already exists") throw error;
    }
  }
  await writeFile(target, text, { encoding: "utf8", mode: 0o600 });
  const info = await stat(target);
  return JSON.stringify({ path: displayWorkspacePath(root, target), sizeBytes: info.size, updatedAt: info.mtimeMs });
}

function stripLineNumberPrefixes(value: string): string {
  const lines = value.split(/\r?\n/);
  const nonEmpty = lines.filter((line) => line.length > 0);
  if (!nonEmpty.length || !nonEmpty.every((line) => /^\s*\d+\|\s?/.test(line))) return value;
  return lines.map((line) => line.replace(/^\s*\d+\|\s?/, "")).join("\n");
}

function matchLineNumbers(content: string, needle: string): number[] {
  const lines: number[] = [];
  let cursor = 0;
  let line = 1;
  while (true) {
    const index = content.indexOf(needle, cursor);
    if (index < 0) break;
    for (let pos = cursor; pos < index; pos += 1) {
      if (content[pos] === "\n") line += 1;
    }
    lines.push(line);
    cursor = index + Math.max(1, needle.length);
  }
  return lines;
}

function findNearestBlockHint(original: string, oldText: string): string {
  const fileLines = original.split(/\r?\n/);
  const needleLines = oldText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!fileLines.length || !needleLines.length) return "";
  const needleSet = new Set(needleLines);
  const windowSize = Math.min(fileLines.length, Math.max(needleLines.length, 3));
  let bestStart = -1;
  let bestScore = 0;
  for (let start = 0; start <= fileLines.length - windowSize; start += 1) {
    let score = 0;
    for (let offset = 0; offset < windowSize; offset += 1) {
      const trimmed = (fileLines[start + offset] ?? "").trim();
      if (!trimmed) continue;
      if (needleSet.has(trimmed)) score += 3;
      else if (needleLines.some((item) => item.length >= 6 && (trimmed.includes(item) || item.includes(trimmed)))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  if (bestStart < 0 || bestScore === 0) return "";
  const previewStart = Math.max(0, bestStart - 1);
  const previewEnd = Math.min(fileLines.length, bestStart + windowSize + 1);
  const snippet = fileLines.slice(previewStart, previewEnd).map((line, i) => `${previewStart + i + 1}| ${line}`).join("\n");
  return ` Nearest matching lines (L${previewStart + 1}-L${previewEnd}):\n${snippet}`;
}

function buildCompactDiff(original: string, updated: string): string {
  const oldLines = original.split(/\r?\n/);
  const newLines = updated.split(/\r?\n/);
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const ctxStart = Math.max(0, prefix - 3);
  const oldCtxEnd = Math.min(oldLines.length, oldEnd + 4);
  const newCtxEnd = Math.min(newLines.length, newEnd + 4);
  const header = `@@ -${ctxStart + 1},${Math.max(0, oldCtxEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, newCtxEnd - ctxStart)} @@`;
  const diffLines = [header];
  for (let i = ctxStart; i < prefix; i += 1) diffLines.push(` ${oldLines[i]}`);
  for (let i = prefix; i <= oldEnd; i += 1) diffLines.push(`-${oldLines[i]}`);
  for (let i = prefix; i <= newEnd; i += 1) diffLines.push(`+${newLines[i]}`);
  for (let i = oldEnd + 1; i < oldCtxEnd; i += 1) diffLines.push(` ${oldLines[i]}`);
  if (diffLines.length > 80) {
    return [...diffLines.slice(0, 78), `... (${diffLines.length - 78} more diff lines omitted)`].join("\n");
  }
  return diffLines.join("\n");
}

async function editWorkspaceFile(root: string, input: JsonObject): Promise<string> {
  const path = requiredString(input, "path");
  const oldText = requiredString(input, "old_text");
  const newText = typeof input.new_text === "string" ? input.new_text : "";
  const replaceAll = Boolean(input.replace_all);
  const target = await workspacePath(root, path);
  const relPath = displayWorkspacePath(root, target);
  const original = await readFile(target, "utf8");
  const hasCrlf = original.includes("\r\n");

  const applyLiteral = (source: string, needle: string, replacement: string): { updated: string; replacements: number } | null => {
    const count = source.split(needle).length - 1;
    if (!count) return null;
    if (!replaceAll && count !== 1) {
      const lines = matchLineNumbers(source, needle);
      throw new Error(`old_text occurs ${count} times (lines ${lines.join(", ")}); set replace_all=true or provide more context`);
    }
    return {
      updated: replaceAll ? source.split(needle).join(replacement) : source.replace(needle, replacement),
      replacements: replaceAll ? count : 1
    };
  };

  let applied = applyLiteral(original, oldText, newText);
  if (!applied) {
    const stripped = stripLineNumberPrefixes(oldText);
    if (stripped !== oldText) applied = applyLiteral(original, stripped, newText);
  }
  if (!applied) {
    const normOrig = original.replace(/\r\n/g, "\n");
    const normOld = stripLineNumberPrefixes(oldText).replace(/\r\n/g, "\n");
    const normNew = newText.replace(/\r\n/g, "\n");
    const lfResult = applyLiteral(normOrig, normOld, normNew);
    if (lfResult) {
      applied = {
        updated: hasCrlf ? lfResult.updated.replace(/\n/g, "\r\n") : lfResult.updated,
        replacements: lfResult.replacements
      };
    }
  }
  if (!applied && !replaceAll) {
    const eol = hasCrlf ? "\r\n" : "\n";
    const fileLines = original.split(/\r?\n/);
    const needleLines = stripLineNumberPrefixes(oldText).split(/\r?\n/);
    if (needleLines.length > 0 && needleLines.length <= fileLines.length) {
      const hits: number[] = [];
      for (let start = 0; start <= fileLines.length - needleLines.length; start += 1) {
        let allMatch = true;
        for (let offset = 0; offset < needleLines.length; offset += 1) {
          if (fileLines[start + offset]!.trimEnd() !== needleLines[offset]!.trimEnd()) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) hits.push(start);
      }
      if (hits.length === 1) {
        const start = hits[0]!;
        const replacementLines = newText.split(/\r?\n/);
        const nextLines = [...fileLines.slice(0, start), ...replacementLines, ...fileLines.slice(start + needleLines.length)];
        applied = { updated: nextLines.join(eol), replacements: 1 };
      } else if (hits.length > 1) {
        throw new Error(`old_text occurs ${hits.length} times (lines ${hits.map((h) => h + 1).join(", ")}); set replace_all=true or provide more context`);
      }
    }
  }

  if (!applied) {
    throw new Error(`old_text was not found in ${relPath}.${findNearestBlockHint(original, oldText)}`);
  }

  await writeFile(target, applied.updated, "utf8");
  const sizeBytes = Buffer.byteLength(applied.updated);
  const diff = buildCompactDiff(original, applied.updated);
  return `Edited ${relPath} (${applied.replacements} replacement${applied.replacements === 1 ? "" : "s"}, ${sizeBytes} bytes)\n${diff}`;
}

async function globWorkspace(root: string, pattern: string): Promise<string> {
  const workspacePattern = normalizeWorkspaceInput(pattern);
  if (isAbsolute(workspacePattern) || workspacePattern.split("/").includes("..")) throw new Error("Glob must be relative to /workspace");
  if (workspacePattern === ".") return JSON.stringify(["."]);
  const matches: string[] = [];
  for await (const item of glob(workspacePattern, { cwd: root, withFileTypes: true, exclude: ["**/node_modules/**", "**/.git/**"] })) {
    matches.push(displayWorkspacePath(root, resolve(item.parentPath, item.name)));
    if (matches.length >= 1_000) break;
  }
  return JSON.stringify(matches);
}

let cachedRgPath: string | null | undefined;
function resolveRipgrep(): string | null {
  if (cachedRgPath !== undefined) return cachedRgPath;
  const searchDirs = [...(process.env.PATH ?? "").split(":"), "/usr/bin", "/usr/local/bin", "/bin"].filter(Boolean);
  for (const dir of searchDirs) {
    if (!isAbsolute(dir)) continue;
    const candidate = join(dir, "rg");
    try {
      accessSync(candidate, fsConstants.X_OK);
      cachedRgPath = candidate;
      return candidate;
    } catch { /* Continue probing PATH. */ }
  }
  cachedRgPath = null;
  return null;
}

async function grepWithRipgrep(
  rgBinary: string,
  root: string,
  options: { query: string; pattern: string; regex: boolean; caseSensitive: boolean; contextLines: number; filesOnly: boolean; limit: number },
  signal?: AbortSignal
): Promise<string> {
  const args = [
    "--no-heading",
    "--color=never",
    "--max-filesize", "8M",
    "--glob", "!.git/**",
    "--glob", "!node_modules/**",
    options.caseSensitive ? "--case-sensitive" : "--ignore-case",
    ...(options.regex ? [] : ["--fixed-strings"]),
    ...(options.filesOnly ? ["--files-with-matches"] : ["--line-number"]),
    ...(options.contextLines > 0 && !options.filesOnly ? ["-C", String(options.contextLines)] : []),
    ...(options.pattern !== "**/*" ? ["--glob", options.pattern] : []),
    "--", options.query, "."
  ];
  return new Promise((resolvePromise, reject) => {
    signal?.throwIfAborted();
    const child = spawn(rgBinary, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const lines: string[] = [];
    let matchCount = 0;
    let truncated = false;
    let buffer = "";
    let stderr = "";
    const abort = () => { child.kill("SIGKILL"); };
    signal?.addEventListener("abort", abort, { once: true });

    const consumeLine = (rawLine: string) => {
      if (!rawLine || truncated) return;
      const cleaned = rawLine.startsWith("./") ? rawLine.slice(2) : rawLine;
      const isSeparator = cleaned === "--";
      const isMatchLine = options.filesOnly || (!isSeparator && /^[^:]+:\d+:/.test(cleaned));
      if (isMatchLine) {
        if (matchCount >= options.limit) {
          truncated = true;
          child.kill("SIGTERM");
          return;
        }
        matchCount += 1;
      }
      lines.push(cleaned.length > 500 ? `${cleaned.slice(0, 500)}…` : cleaned);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        consumeLine(buffer.slice(0, nl).replace(/\r$/, ""));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
    child.on("error", (error) => {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
      if (buffer.trim()) consumeLine(buffer.replace(/\r$/, ""));
      if (!truncated && code !== 0 && code !== 1) {
        reject(new Error(stderr.trim() || `rg failed with exit code ${code}`));
        return;
      }
      if (!lines.length) { resolvePromise("No matches found."); return; }
      if (truncated) lines.push(`[Truncated at ${options.limit} matches; narrow query or pattern for more]`);
      resolvePromise(lines.join("\n"));
    });
  });
}

async function grepWorkspace(root: string, input: JsonObject, signal?: AbortSignal): Promise<string> {
  const query = requiredString(input, "query");
  const pattern = normalizeWorkspaceInput(optionalString(input, "pattern") || "**/*");
  if (isAbsolute(pattern) || pattern.split("/").includes("..")) throw new Error("Glob must be relative to /workspace");
  const isRegex = Boolean(input.regex);
  const caseSensitive = Boolean(input.case_sensitive);
  const contextLines = optionalInteger(input, "context_lines", 0, 0, 10);
  const filesOnly = Boolean(input.files_only);
  const limit = optionalInteger(input, "limit", 100, 1, 500);
  const matcher = isRegex ? new RegExp(query, caseSensitive ? "" : "i") : null;
  const canonicalRoot = await realpath(root);

  const rgBinary = resolveRipgrep();
  if (rgBinary) {
    return grepWithRipgrep(rgBinary, canonicalRoot, {
      query, pattern, regex: isRegex, caseSensitive, contextLines, filesOnly, limit
    }, signal);
  }

  const lines: string[] = [];
  let count = 0;
  let truncated = false;
  const needle = caseSensitive ? query : query.toLocaleLowerCase();
  for await (const item of glob(pattern, { cwd: canonicalRoot, withFileTypes: true, exclude: ["**/node_modules/**", "**/.git/**"] })) {
    signal?.throwIfAborted();
    if (!item.isFile()) continue;
    const path = resolve(item.parentPath, item.name);
    const canonical = await realpath(path);
    if (canonical !== canonicalRoot && !canonical.startsWith(`${canonicalRoot}${sep}`)) continue;
    const info = await stat(path);
    if (info.size > MAX_FILE_BYTES) continue;
    let raw: Buffer;
    try { raw = await readFile(path); } catch { continue; }
    if (isBinaryBuffer(raw)) continue;
    const fileLines = raw.toString("utf8").split(/\r?\n/);
    const rel = displayWorkspacePath(canonicalRoot, path);
    const matchedIndices: number[] = [];
    for (let index = 0; index < fileLines.length; index += 1) {
      const line = fileLines[index]!;
      const hit = matcher ? matcher.test(line) : (caseSensitive ? line : line.toLocaleLowerCase()).includes(needle);
      if (matcher?.global) matcher.lastIndex = 0;
      if (hit) matchedIndices.push(index);
    }
    if (!matchedIndices.length) continue;
    if (filesOnly) {
      lines.push(rel);
      count += 1;
      if (count >= limit) { truncated = true; break; }
      continue;
    }
    let lastPrinted = -1;
    for (const matchIndex of matchedIndices) {
      if (count >= limit) { truncated = true; break; }
      const from = Math.max(0, matchIndex - contextLines);
      const to = Math.min(fileLines.length - 1, matchIndex + contextLines);
      if (contextLines > 0 && lastPrinted >= 0 && from > lastPrinted + 1) lines.push("--");
      for (let i = Math.max(from, lastPrinted + 1); i <= to; i += 1) {
        const sepChar = i === matchIndex ? ":" : "-";
        const entry = `${rel}${sepChar}${i + 1}${sepChar}${fileLines[i]!}`;
        lines.push(entry.length > 500 ? `${entry.slice(0, 500)}…` : entry);
      }
      lastPrinted = to;
      count += 1;
    }
    if (truncated) break;
  }
  if (!lines.length) return "No matches found.";
  if (truncated) lines.push(`[Truncated at ${limit} matches; narrow query or pattern for more]`);
  return lines.join("\n");
}

async function runShell(root: string, input: JsonObject, signal: AbortSignal, directHost = false): Promise<string> {
  const cwd = await workspacePath(root, optionalString(input, "cwd") ?? ".");
  const timeout = optionalInteger(input, "timeout", 60, 1, 300) * 1_000;
  return executeShell(requiredString(input, "command"), cwd, timeout, signal, { directHost });
}

interface SkillMetadata { name: string; description: string; directory: string; }
async function listSkills(root: string): Promise<SkillMetadata[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const result: SkillMetadata[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = resolve(root, entry.name, "SKILL.md");
    try {
      const content = await readFile(file, "utf8");
      const frontmatter = content.match(/^---\s*\n([\s\S]*?)\n---/);
      const name = frontmatter?.[1]?.match(/^name:\s*(.+)$/m)?.[1]?.trim() || entry.name;
      const description = frontmatter?.[1]?.match(/^description:\s*(.+)$/m)?.[1]?.trim() || "";
      result.push({ name, description, directory: resolve(root, entry.name) });
    } catch { /* Not a valid skill directory. */ }
  }
  return result;
}

async function useSkill(root: string, skills: SkillMetadata[], input: JsonObject): Promise<string> {
  const skill = skills.find((item) => item.name === requiredString(input, "name"));
  if (!skill) throw new Error("Skill is not available");
  const relativePath = optionalString(input, "path") ?? "SKILL.md";
  const target = resolve(skill.directory, relativePath);
  if (target !== skill.directory && !target.startsWith(`${skill.directory}${sep}`)) throw new Error("Skill path escapes its directory");
  const canonical = await realpath(target);
  if (!canonical.startsWith(`${await realpath(root)}${sep}`)) throw new Error("Skill path resolves outside the skills directory");
  return readFile(canonical, "utf8");
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
