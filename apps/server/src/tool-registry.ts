import { builtinToolFormatters } from "./tool-presentation";
import { agentRuntime, type AgentRuntime, type ToolCatalogItemDto } from "@llm-chat/contracts";
import { isAcpOverlappingTool } from "./acp-boundary";
import type { ContainerEnvironments } from "./container-environments";
import type { Store } from "./database";
import type { GenerationRecord } from "./generation-types";
import type { TaskManager } from "./background-tasks";
import type { PluginManager } from "./plugins";
import type { SkillManager } from "./skills";
import { buildServerTools, type ServerTool } from "./tools";
import { isAbsolute, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import type { ImageService } from "./images";
import type { AppTools } from "./app-tools";
import type { ImageGenerationManager } from "./image-generation";
import type { BrowserFetchManager } from "./browser-fetch";
import type { ReadonlyShellManager } from "./readonly-shell";

export const SEARCH_TOOLS_NAME = "search_tools";

/**
 * Secondary built-in tools kept out of the default direct schema list so core
 * coding/file/web tools stay lean like a bare coding agent. Still authorized
 * and instantly loadable via `search_tools`, or pinned via `directOverrides`.
 */
export const DEFAULT_LAZY_TOOLS = new Set<string>([
  "background_start",
  "background_list",
  "background_status",
  "background_read",
  "background_wait",
  "background_write",
  "background_stop",
  "eval_javascript",
  "image_generate",
  "recent_chats",
  "conversation_search",
  "memory_tool",
  "workspace_publish_image",
  "workspace_publish_file",
  "browser_fetch"
]);

export function isToolDirect(
  name: string,
  policy: { overrides?: Record<string, boolean>; directOverrides?: Record<string, boolean> } | undefined
): boolean {
  const explicit = policy?.directOverrides?.[name];
  if (explicit !== undefined) return explicit;
  if (policy?.overrides?.[name] === true) return true;
  return !DEFAULT_LAZY_TOOLS.has(name);
}

export interface ToolSearchSummary {
  name: string;
  label: string;
  description: string;
  category: ServerTool["category"];
  arguments: string[];
}

export interface ToolSearchResult {
  query: string;
  loadedToolNames: string[];
  tools: ToolSearchSummary[];
}

export function createSearchToolsTool(lazyTools: ServerTool[]): ServerTool {
  return {
    ...builtinToolFormatters(SEARCH_TOOLS_NAME),
    definition: {
      name: SEARCH_TOOLS_NAME,
      description: "Search the authorized lazy tool catalog. Matching tools are loaded for later model steps in this generation.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 500, description: "Tool capability to find" },
          limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Maximum matching tools" }
        },
        required: ["query"],
        additionalProperties: false
      }
    },
    label: "搜索工具",
    category: "local",
    available: true,
    sourceKind: "builtin",
    requiresApproval: () => false,
    activatesTools: (input) => {
      const { query, limit } = searchInput(input);
      return searchTools(lazyTools, query, limit).loadedToolNames;
    },
    execute: async (input) => {
      const { query, limit } = searchInput(input);
      return JSON.stringify(searchTools(lazyTools, query, limit));
    }
  };
}

export function searchTools(tools: ServerTool[], query: string, limit = 5): ToolSearchResult {
  const terms = normalizedTerms(query);
  const ranked = tools.map((tool) => ({ tool, score: scoreTool(tool, terms) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score
      || left.tool.definition.name.localeCompare(right.tool.definition.name, "en"))
    .slice(0, Math.min(10, Math.max(1, Math.floor(limit))));
  const summaries = ranked.map(({ tool }): ToolSearchSummary => ({
    name: tool.definition.name,
    label: tool.label,
    description: tool.definition.description,
    category: tool.category,
    arguments: schemaPropertyNames(tool.definition.inputSchema)
  }));
  return { query, loadedToolNames: summaries.map((tool) => tool.name), tools: summaries };
}

export class ToolRegistry {
  constructor(
    private readonly store: Store,
    private readonly tasks: TaskManager,
    private readonly plugins: PluginManager,
    private readonly skills: SkillManager,
    private readonly images?: ImageService,
    private readonly appTools?: AppTools,
    private readonly imageJobs?: ImageGenerationManager,
    private readonly browser?: BrowserFetchManager,
    private readonly readonlyShell?: ReadonlyShellManager,
    private readonly environments?: ContainerEnvironments
  ) {}

  async tools(
    record?: GenerationRecord,
    includeUnavailable = false
  ): Promise<ServerTool[]> {
    if (record && record.agentSnapshot.extensionsPinned !== true) {
      record.agentSnapshot.toolRevisions = this.plugins.activeRevisions();
      record.agentSnapshot.skillRevisions = this.skills.activeRevisions(record.agentSnapshot.execution.enabledSkillIds);
      record.agentSnapshot.extensionsPinned = true;
      this.store.updateGenerationExtensionSnapshot(record.id, record.agentSnapshot);
    }
    const environment = record?.agentSnapshot.execution.environment;
    if (record && environment?.type === "container" && environment.image === "llm-chat-runtime:alpine") {
      await this.environments?.register(record.conversationId, environment, record.agentSnapshot.workspacePath, record.agentSnapshot.toolRevisions);
    }
    const workspace = record && environment?.type === "container" && this.environments
      ? this.environments.workspace(record.conversationId, record.agentSnapshot.workspacePath)
      : record?.agentSnapshot.workspacePath;
    const builtins = (await buildServerTools(this.store, true, {
      taskManager: this.tasks,
      ...(this.environments ? { environments: this.environments } : {}),
      ...(environment ? { environment } : {}),
      ...(this.readonlyShell ? { readonlyShell: this.readonlyShell } : {}),
      ...(this.browser ? { browser: this.browser } : {}),
      ...(this.images ? { imageService: this.images } : {}),
      ...(this.imageJobs ? { imageManager: this.imageJobs } : {}),
      ...(record ? {
        workspacePath: workspace ?? null,
        conversationId: record.conversationId,
        attachmentWorkspacePath: resolve(this.store.dataDir, "attachment-workspaces", record.conversationId),
      } : {})
    })).filter((tool) => tool.definition.name !== "use_skill");
    const management = this.appTools ? this.appTools.tools() : this.managementTools();
    const all = [...builtins, await this.skills.tool(record), ...management, ...await this.plugins.tools(record)];
    const policy = record?.agentSnapshot.execution.tools;
    for (const tool of all) {
      if (tool.sourceKind !== "plugin" && tool.category !== "mcp") Object.assign(tool, builtinToolFormatters(tool.definition.name));
    }
    if (record && this.environments && environment?.type !== "container") {
      for (const tool of builtins.filter(tool => /^(workspace_|background_start$)/.test(tool.definition.name))) {
        const execute = tool.execute;
        tool.execute = async (...args) => { await this.environments!.enterHost(record.conversationId); return execute(...args); };
      }
    }
    return all.filter((tool) => (includeUnavailable || tool.available)
      && (!policy || (policy.overrides[tool.definition.name] ?? (tool.definition.name === "browser_fetch" ? false : policy.defaultEnabled))));
  }

  async catalog(agentId?: string, runtime?: AgentRuntime): Promise<ToolCatalogItemDto[]> {
    const resolvedRuntime: AgentRuntime = runtime
      ?? (agentId ? agentRuntime(this.store.getAgent(agentId)?.execution) : "llm");
    const entries = (await this.tools(undefined, true))
      .filter((entry) => resolvedRuntime !== "acp" || !isAcpOverlappingTool(entry.definition.name));
    return Promise.all(entries.map(async (entry): Promise<ToolCatalogItemDto> => ({
      name: entry.definition.name, label: entry.label, description: entry.definition.description,
      category: entry.category, requiresApproval: await entry.requiresApproval({}), available: entry.available,
      approvalMode: "dynamic", sourceKind: entry.sourceKind ?? (entry.category === "mcp" ? "mcp" : "builtin"),
      ...(entry.errorI18n ? { errorI18n: entry.errorI18n } : {}),
      ...(entry.error ? { error: entry.error, operationalState: "error" as const } : {}),
      ...(entry.sourceId ? { sourceId: entry.sourceId } : {}), ...(entry.sourceName ? { sourceName: entry.sourceName } : {}),
      ...(entry.revision ? { revision: entry.revision } : {})
    })));
  }

  close(): void { this.plugins.close(); this.skills.close(); }

  private managementTools(): ServerTool[] {
    const definition = (name: string, description: string, properties: Record<string, unknown>, execute: ServerTool["execute"]): ServerTool => ({
      definition: { name, description, inputSchema: { type: "object", properties, required: name.includes("install") ? ["source_path"] : [name.startsWith("plugin_") ? "plugin_id" : "source_path"] } },
      label: name, category: "plugin", available: true, sourceKind: "builtin", requiresApproval: () => true, execute
    });
    const source = async (input: Record<string, unknown>, workspacePath: string | null): Promise<string> => {
      if (!workspacePath) throw new Error("Conversation has no workspace");
      const value = typeof input.source_path === "string" ? input.source_path : "";
      if (!value) throw new Error("source_path is required");
      const path = isAbsolute(value) ? resolve(value) : resolve(workspacePath, value);
      const canonical = await realpath(path);
      if (canonical !== workspacePath && !canonical.startsWith(`${workspacePath}${sep}`)) throw new Error("Plugin or skill source must be inside the conversation workspace");
      return canonical;
    };
    return [
      definition("plugin_install", "Install or update an ESM tool plugin from a directory in the conversation workspace.", { source_path: { type: "string" } },
        async (input, _signal, context) => JSON.stringify(await this.plugins.install(await source(input, context?.snapshot.workspacePath ?? null)))),
      definition("plugin_reload", "Reload the active managed plugin revision.", { plugin_id: { type: "string" } },
        async (input) => JSON.stringify(await this.plugins.reload(required(input, "plugin_id")))),
      definition("plugin_unload", "Unload a managed plugin for new generations.", { plugin_id: { type: "string" } },
        async (input) => JSON.stringify(this.plugins.unload(required(input, "plugin_id")))),
      definition("plugin_remove", "Remove a managed plugin and its revisions.", { plugin_id: { type: "string" } },
        async (input) => { await this.plugins.remove(required(input, "plugin_id")); return JSON.stringify({ success: true }); }),
      definition("skill_install", "Install or update a Skill from a directory in the conversation workspace.", { source_path: { type: "string" } },
        async (input, _signal, context) => JSON.stringify(await this.skills.install(await source(input, context?.snapshot.workspacePath ?? null)))),
      definition("skill_reload", "Reload a Skill source directory from the conversation workspace.", { source_path: { type: "string" } },
        async (input, _signal, context) => JSON.stringify(await this.skills.install(await source(input, context?.snapshot.workspacePath ?? null))))
    ];
  }
}

function required(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

function searchInput(input: Record<string, unknown>): { query: string; limit: number } {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || query.length > 500) throw new Error("query must be 1 to 500 characters");
  const limit = input.limit === undefined ? 5 : input.limit;
  if (!Number.isInteger(limit) || Number(limit) < 1 || Number(limit) > 10) {
    throw new Error("limit must be an integer from 1 to 10");
  }
  return { query, limit: Number(limit) };
}

const TOOL_SEARCH_SYNONYMS: ReadonlyArray<readonly string[]> = [
  ["background", "task", "daemon", "pty", "terminal", "long", "async", "后台", "后台任务", "终端", "长任务"],
  ["image", "draw", "paint", "picture", "photo", "generate", "edit", "图片", "画图", "生图", "绘图", "修图"],
  ["memory", "remember", "preference", "记忆", "长期记忆", "记住"],
  ["conversation", "chat", "history", "recent", "对话", "会话", "历史", "最近"],
  ["publish", "export", "download", "share", "attachment", "发布", "导出", "下载", "分享", "附件"],
  ["browser", "firefox", "render", "webpage", "浏览器", "网页", "渲染"],
  ["javascript", "eval", "calc", "calculate", "math", "计算", "表达式"],
  ["skill", "guide", "workflow", "技能", "说明", "流程"],
  ["agent", "model", "connection", "mcp", "plugin", "settings", "设置", "模型", "连接", "插件"]
];

function expandSynonymTerms(terms: string[]): string[][] {
  return terms.map((term) => {
    const group = new Set([term]);
    for (const synonyms of TOOL_SEARCH_SYNONYMS) {
      if (synonyms.some((word) => word === term || (term.length >= 2 && (word.includes(term) || term.includes(word))))) {
        for (const word of synonyms) group.add(word);
      }
    }
    return [...group];
  });
}

function scoreTool(tool: ServerTool, terms: string[]): number {
  if (!terms.length) return 0;
  const fields = [
    { value: tool.definition.name, weight: 8 },
    { value: tool.label, weight: 6 },
    { value: tool.category, weight: 4 },
    ...schemaPropertyNames(tool.definition.inputSchema).map((value) => ({ value, weight: 5 })),
    { value: tool.definition.description, weight: 2 }
  ].map((field) => ({ ...field, normalized: normalizeSearchText(field.value), tokens: normalizedTerms(field.value) }));
  const expanded = expandSynonymTerms(terms);
  let total = 0;
  for (let index = 0; index < terms.length; index += 1) {
    const primary = terms[index]!;
    const candidates = expanded[index]!;
    let best = 0;
    for (const candidate of candidates) {
      const factor = candidate === primary ? 1 : 0.65;
      for (const field of fields) {
        const match = field.normalized === candidate
          ? 400
          : field.tokens.includes(candidate)
            ? 200
            : field.tokens.some((token) => token.startsWith(candidate))
              ? 100
              : field.tokens.some((token) => token.includes(candidate))
                ? 40
                : field.normalized.includes(candidate) ? 10 : 0;
        best = Math.max(best, Math.round(match * field.weight * factor));
      }
    }
    if (!best) return 0;
    total += best;
  }
  return total;
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("en-US")
    .replace(/[_-]+/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function normalizedTerms(value: string): string[] {
  return [...new Set(normalizeSearchText(value).split(/\s+/).filter(Boolean))];
}

function schemaPropertyNames(schema: unknown): string[] {
  const result = new Set<string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const object = value as Record<string, unknown>;
    if (object.properties && typeof object.properties === "object" && !Array.isArray(object.properties)) {
      for (const [name, property] of Object.entries(object.properties as Record<string, unknown>)) {
        result.add(name);
        visit(property);
      }
    }
    for (const key of ["items", "anyOf", "oneOf", "allOf"] as const) {
      const nested = object[key];
      if (Array.isArray(nested)) nested.forEach(visit);
      else visit(nested);
    }
  };
  visit(schema);
  return [...result].sort((left, right) => left.localeCompare(right, "en"));
}
