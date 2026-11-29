import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupStores, createStore, seedModel } from "./test-helpers";
import { ImageService } from "./images";
import { ServiceSettings } from "./service-settings";
import { buildServerTools, persistLargeToolOutput, type ServerTool, toolCatalog, toolSystemPrompt } from "./tools";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  cleanupStores();
});

const signal = () => new AbortController().signal;
const tool = (tools: ServerTool[], name: string) => tools.find((item) => item.definition.name === name)!;

describe("server tool catalog", () => {
  it("preserves image requests and returns generated assets through the generic tool", async () => {
    const store = createStore();
    const { model } = seedModel(store);
    store.updateModel(model.id, {
      imageProtocol: "openai-images", capabilities: { ...model.capabilities, imageOutput: true }
    });
    const conversation = store.createConversation({ systemPrompt: "" });
    const created = store.createMessageGeneration(conversation.id, "draw an image");
    const context = {
      conversationId: conversation.id, generationId: created.generationId, toolCallId: "image-call",
      snapshot: store.getGenerationRecord(created.generationId)!.agentSnapshot
    };
    const asset = { fileName: "result.png", url: "/api/images/result" };
    const createAndWait = vi.fn().mockResolvedValue({ id: "image-job", status: "completed", revisedPrompt: null, outputAssets: [asset] });
    const imageTool = tool(await buildServerTools(store, false, { imageManager: { createAndWait } as never }), "image_generate");
    const controller = new AbortController();
    expect(imageTool.requiresApproval({ action: "list_models" })).toBe(false);
    expect(imageTool.requiresApproval({ prompt: "a landscape" })).toBe(true);
    expect(JSON.parse(await imageTool.execute({ prompt: "a landscape" }, controller.signal, context))).toMatchObject({
      jobId: "image-job", status: "completed", assets: [asset], markdown: "![result.png](/api/images/result)"
    });
    expect(createAndWait).toHaveBeenLastCalledWith({
      conversationId: conversation.id, toolCallId: "image-call", input: expect.objectContaining({ modelId: model.id, prompt: "a landscape" })
    }, controller.signal);
    const reference = "00000000-0000-4000-8000-000000000001";
    await imageTool.execute({
      model_id: "mock/mock-model", prompt: "Remove the upper-right UI and preserve the rest of the image", operation: "edit", reference_asset_ids: [reference],
      negative_prompt: "text", count: 2, aspect_ratio: "16:9", size: "1536x1024",
      quality: "high", output_format: "webp", seed: 42, strength: 0.5, provider_options: { custom: true }
    }, controller.signal, context);
    expect(createAndWait).toHaveBeenLastCalledWith({
      conversationId: conversation.id, toolCallId: "image-call", input: {
        modelId: model.id, prompt: "Remove the upper-right UI and preserve the rest of the image", operation: "edit", referenceAssetIds: [reference],
        negativePrompt: "text", count: 2, aspectRatio: "16:9", size: "1536x1024",
        quality: "high", outputFormat: "webp", seed: 42, strength: 0.5, providerOptions: { custom: true }
      }
    }, controller.signal);
    await expect(imageTool.execute({ prompt: "a landscape", count: 5 }, controller.signal, context)).rejects.toThrow("参数无效");
    expect(createAndWait).toHaveBeenCalledTimes(2);
    createAndWait.mockResolvedValue({ status: "failed", error: { message: "provider unavailable" } });
    await expect(imageTool.execute({ prompt: "a landscape" }, controller.signal, context)).rejects.toThrow("provider unavailable");
    store.close();
  });

  it("lists readable image models and allows discovery with no configured model", async () => {
    const store = createStore();
    const { model } = seedModel(store);
    const imageManager = { createAndWait: vi.fn() } as never;
    const unavailable = await buildServerTools(store, true, { imageManager });
    expect(JSON.parse(await tool(unavailable, "image_generate").execute({ action: "list_models" }, signal()))).toEqual({ models: [] });

    store.updateModel(model.id, {
      imageProtocol: "openai-images",
      capabilities: { ...model.capabilities, imageOutput: true }
    });
    const available = await buildServerTools(store, true, { imageManager });
    expect(tool(available, "image_generate")).toMatchObject({ available: true });
    expect(JSON.parse(await tool(available, "image_generate").execute({ action: "list_models" }, signal())).models[0].model_id).toBe("mock/mock-model");
    expect(tool(available, "image_generate").definition.inputSchema.required).toEqual([]);
    await expect(tool(available, "image_generate").execute(
      { model_id: "missing", prompt: "a coastal sunset" }, signal(), {} as never
    )).rejects.toThrow("No matching enabled image model");
    store.close();
  });

  it("reports enablement, availability, schemas, and approval requirements", async () => {
    const store = createStore();
    store.updateToolSettings({ enabled: { get_time_info: false }, workspaceShellEnabled: false });
    const enabled = await buildServerTools(store);
    expect(enabled.some((entry) => entry.definition.name === "get_time_info")).toBe(true);
    expect(tool(enabled, "search_web").available).toBe(true);
    expect(tool(enabled, "workspace_shell").available).toBe(true);
    expect(tool(enabled, "workspace_shell").requiresApproval({ command: "pwd" })).toBe(true);
    expect(tool(enabled, "workspace_write_file").definition.inputSchema).toMatchObject({
      type: "object", required: ["path", "text"]
    });
    expect(tool(enabled, "workspace_write_file").definition.description).toContain("relative to the conversation workspace root");
    expect(tool(enabled, "workspace_write_file").definition.inputSchema.properties).toMatchObject({
      path: { description: expect.stringContaining("Use . for the root") }
    });
    expect(tool(enabled, "workspace_shell").definition.inputSchema.properties).toMatchObject({
      command: { description: expect.stringContaining("relative to the conversation workspace root") },
      cwd: { description: expect.stringContaining("Use . for the root") }
    });
    const withoutWorkspace = await buildServerTools(store, false, { workspacePath: null });
    expect(tool(withoutWorkspace, "workspace_read_file").available).toBe(false);
    expect(tool(withoutWorkspace, "workspace_shell").available).toBe(false);

    const catalog = await toolCatalog(store);
    expect(catalog.find((entry) => entry.name === "get_time_info")).toBeTruthy();
    expect(catalog.find((entry) => entry.name === "eval_javascript")).toMatchObject({
      available: true, requiresApproval: true, category: "local"
    });
    expect(catalog.find((entry) => entry.name === "memory_tool")).toMatchObject({ requiresApproval: false });
    store.close();
  });

  it("exposes the optional browser tool only when its runtime is available and forwards cancellation", async () => {
    const store = createStore();
    const absent = tool(await buildServerTools(store), "browser_fetch");
    expect(absent.available).toBe(false);
    await expect(absent.execute({ url: "https://example.com" }, signal())).rejects.toThrow("运行时不可用");
    const fetch = vi.fn(async () => "rendered text");
    const browser = { available: true, error: null, fetch } as unknown as import("./browser-fetch").BrowserFetchManager;
    const enabled = tool(await buildServerTools(store, false, { browser }), "browser_fetch");
    expect(enabled.definition.inputSchema.required).toEqual(["url"]);
    const controller = new AbortController();
    expect(await enabled.execute({ url: "https://example.com" }, controller.signal)).toBe("rendered text");
    expect(fetch).toHaveBeenCalledWith("https://example.com", controller.signal, false);
    store.close();
  });

  it("validates required string arguments and clamps numeric limits", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    await expect(tool(tools, "workspace_read_file").execute({}, signal())).rejects.toThrow("path is required");
    await expect(tool(tools, "conversation_search").execute({ query: 3 }, signal())).rejects.toThrow("query is required");
    await expect(tool(tools, "recent_chats").execute({ limit: -10 }, signal())).resolves.toBe("[]");
    await expect(tool(tools, "memory_tool").execute({ action: "unknown" }, signal())).rejects.toThrow("Unknown memory action");
    expect(tool(tools, "memory_tool").requiresApproval({ action: "delete" })).toBe(true);
    store.close();
  });
});

describe("workspace tools", () => {
  it("publishes a workspace image as an immutable tool artifact", async () => {
    const store = createStore();
    seedModel(store);
    const conversation = store.createConversation({ systemPrompt: "" });
    const created = store.createMessageGeneration(conversation.id, "show image");
    const call = store.upsertToolCall(
      created.generationId,
      { id: "publish-call", name: "workspace_publish_image", arguments: '{"path":"screen.png"}' },
      0,
      0,
      false
    );
    const workspace = join(store.dataDir, "workspace");
    writeFileSync(join(workspace, "screen.png"), new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0]));
    const images = new ImageService(store);
    await images.initialize();
    const tools = await buildServerTools(store, false, { imageService: images });

    const result = JSON.parse(await tool(tools, "workspace_publish_image").execute(
      { path: "screen.png", alt: "machine screen" },
      signal(),
      {
        conversationId: conversation.id,
        generationId: created.generationId,
        toolCallId: call.id,
        snapshot: store.getGenerationRecord(created.generationId)!.agentSnapshot
      }
    ));
    expect(result.markdown).toBe(`![machine screen](${result.asset.url})`);
    expect(result.asset.url).toMatch(/^\/api\/images\/[0-9a-f-]+\?v=[a-f0-9]{64}$/);
    expect(store.getToolCall(call.id)?.artifacts).toEqual([expect.objectContaining({ id: result.asset.id })]);
    const sandboxPath = JSON.parse(await tool(tools, "workspace_publish_image").execute(
      { path: "/workdir/screen.png" },
      signal(),
      {
        conversationId: conversation.id,
        generationId: created.generationId,
        toolCallId: call.id,
        snapshot: store.getGenerationRecord(created.generationId)!.agentSnapshot
      }
    ));
    expect(sandboxPath.asset.url).toMatch(/^\/api\/images\/[0-9a-f-]+\?v=[a-f0-9]{64}$/);
    await expect(tool(tools, "workspace_publish_image").execute(
      { path: "../outside.png" },
      signal(),
      {
        conversationId: conversation.id,
        generationId: created.generationId,
        toolCallId: call.id,
        snapshot: store.getGenerationRecord(created.generationId)!.agentSnapshot
      }
    )).rejects.toThrow("相对工作区");
  });

  it("lists, reads with line numbers and pagination, writes, and enforces overwrite rules", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    const write = tool(tools, "workspace_write_file");
    const read = tool(tools, "workspace_read_file");
    await write.execute({ path: "/workspace/docs/note.txt", text: "hello\nworld\nthird\n" }, signal());
    expect(await read.execute({ path: "docs/note.txt" }, signal())).toBe(
      "[path: docs/note.txt | lines 1-3 of 3]\n1| hello\n2| world\n3| third"
    );
    expect(await read.execute({ path: "docs/note.txt", offset: 2, limit: 1 }, signal())).toBe(
      "[path: docs/note.txt | lines 2-2 of 3 | truncated — call workspace_read_file with offset=3 to continue]\n2| world"
    );
    await expect(write.execute({ path: "docs/note.txt", text: "no", overwrite: false }, signal()))
      .rejects.toThrow("already exists");
    await write.execute({ path: "docs/note.txt", text: "updated", overwrite: true }, signal());
    const listed = await tool(tools, "workspace_list").execute({ path: "/workspace", recursive: true }, signal());
    expect(listed.split("\n")).toEqual(["docs/", "docs/note.txt"]);
    writeFileSync(join(store.dataDir, "workspace", "bin.dat"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    await expect(read.execute({ path: "bin.dat" }, signal())).rejects.toThrow(/binary/i);
    store.close();
  });

  it("returns workspace-relative paths that shell commands can use and represents the root as .", async () => {
    const store = createStore();
    store.updateToolSettings({ workspaceShellEnabled: true });
    const tools = await buildServerTools(store);
    const written = JSON.parse(await tool(tools, "workspace_write_file").execute({
      path: "llm-chat/README.md", text: "workspace relative\n"
    }, signal()));
    expect(written.path).toBe("llm-chat/README.md");
    expect(await tool(tools, "workspace_read_file").execute({ path: written.path }, signal()))
      .toBe("[path: llm-chat/README.md | lines 1-1 of 1]\n1| workspace relative");
    expect(JSON.parse(await tool(tools, "workspace_glob").execute({ pattern: "." }, signal()))).toEqual(["."]);
    expect((await tool(tools, "workspace_list").execute({ path: "." }, signal())).split("\n"))
      .toContain("llm-chat/");
    const shellResult = JSON.parse(await tool(tools, "workspace_shell").execute({
      command: `cat ${written.path}`, cwd: "."
    }, signal()));
    expect(shellResult).toMatchObject({ exitCode: 0, stdout: "workspace relative\n" });
    expect(JSON.stringify({ written, shellResult })).not.toContain(store.dataDir);
    store.close();
  });

  it("accepts legacy /workspace inputs across file, search, and shell tools", async () => {
    const store = createStore();
    store.updateToolSettings({ workspaceShellEnabled: true });
    const tools = await buildServerTools(store);
    await tool(tools, "workspace_write_file").execute({ path: "/workspace/project/file.txt", text: "legacy" }, signal());
    expect(await tool(tools, "workspace_read_file").execute({ path: "/workspace/project/file.txt" }, signal()))
      .toBe("[path: project/file.txt | lines 1-1 of 1]\n1| legacy");
    expect(JSON.parse(await tool(tools, "workspace_glob").execute({ pattern: "/workspace/project/*.txt" }, signal())))
      .toEqual(["project/file.txt"]);
    expect(await tool(tools, "workspace_grep").execute({
      query: "legacy", pattern: "/workspace/project/*.txt"
    }, signal())).toBe("project/file.txt:1:legacy");
    await expect(tool(tools, "workspace_shell").execute({
      command: "test -f file.txt", cwd: "/workspace/project"
    }, signal())).resolves.toBeTruthy();
    await expect(tool(tools, "workspace_shell").execute({
      command: "test -f file.txt", cwd: "project"
    }, signal())).resolves.toBeTruthy();
    expect(await tool(tools, "workspace_list").execute({ path: "/workspace" }, signal()))
      .toBe(await tool(tools, "workspace_list").execute({ path: "." }, signal()));
    store.close();
  });

  it("edits with exact, line-prefix, EOL, and trailing-space fallbacks and returns diffs and diagnostics", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    await tool(tools, "workspace_write_file").execute({ path: "repeat.txt", text: "one two one\nalpha  \nbeta\n" }, signal());
    const edit = tool(tools, "workspace_edit_file");
    await expect(edit.execute({ path: "repeat.txt", old_text: "one", new_text: "1" }, signal()))
      .rejects.toThrow(/occurs 2 times.*lines 1, 1/);
    const replaced = await edit.execute({
      path: "repeat.txt", old_text: "one", new_text: "1", replace_all: true
    }, signal());
    expect(replaced).toContain("Edited repeat.txt (2 replacements");
    expect(replaced).toContain("-one two one");
    expect(replaced).toContain("+1 two 1");
    // Strips accidental line-number prefix and handles trailing whitespace cleanly
    const fuzzy = await edit.execute({
      path: "repeat.txt", old_text: "2| alpha\n3| beta", new_text: "ALPHA\nbeta"
    }, signal());
    expect(fuzzy).toContain("-alpha  ");
    expect(fuzzy).toContain("+ALPHA");
    await expect(edit.execute({ path: "repeat.txt", old_text: "ALPHA\nwrong_line", new_text: "" }, signal()))
      .rejects.toThrow(/was not found.*Nearest matching lines/);
    expect(await tool(tools, "workspace_read_file").execute({ path: "repeat.txt" }, signal()))
      .toContain("1| 1 two 1\n2| ALPHA\n3| beta");
    store.close();
  });

  it("supports confined glob and grep with regex, context, files_only, line clipping, and file-size filtering", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    const workspace = join(store.dataDir, "workspace");
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "a.ts"), `Alpha\n${"x".repeat(600)} needle\nbeta\n`);
    writeFileSync(join(workspace, "src", "big.ts"), Buffer.alloc(8 * 1024 * 1024 + 1, 65));
    expect(JSON.parse(await tool(tools, "workspace_glob").execute({ pattern: "**/*.ts" }, signal())))
      .toEqual(expect.arrayContaining(["src/a.ts", "src/big.ts"]));
    const plain = await tool(tools, "workspace_grep").execute({ query: "NEEDLE", pattern: "**/*.ts" }, signal());
    expect(plain).toContain("src/a.ts:2:");
    expect(plain.length).toBeLessThanOrEqual(505);
    const withCtx = await tool(tools, "workspace_grep").execute({ query: "NEEDLE", pattern: "**/*.ts", context_lines: 1 }, signal());
    expect(withCtx).toContain("src/a.ts-1-Alpha");
    expect(withCtx).toContain("src/a.ts-3-beta");
    const filesOnly = await tool(tools, "workspace_grep").execute({ query: "NEEDLE", files_only: true }, signal());
    expect(filesOnly).toBe("src/a.ts");
    const regex = await tool(tools, "workspace_grep").execute({ query: "^(alpha|beta)$", regex: true }, signal());
    expect(regex.split("\n")).toEqual(["src/a.ts:1:Alpha", "src/a.ts:3:beta"]);
    await expect(tool(tools, "workspace_glob").execute({ pattern: "../*" }, signal())).rejects.toThrow("relative");
    await expect(tool(tools, "workspace_grep").execute({ query: "[", regex: true }, signal())).rejects.toThrow();
    store.close();
  });

  it("caps directory, glob, and grep result counts and ignores noisy directories recursively", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    const workspace = join(store.dataDir, "workspace");
    const many = join(workspace, "many");
    mkdirSync(many);
    mkdirSync(join(workspace, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(workspace, "node_modules", "pkg", "index.js"), "ignored");
    for (let index = 0; index < 510; index += 1) writeFileSync(join(many, `${index}.txt`), "match\n");
    const listed = (await tool(tools, "workspace_list").execute({ path: "many" }, signal())).split("\n");
    expect(listed).toHaveLength(501);
    expect(listed.at(-1)).toContain("Truncated at 500");
    const recursive = await tool(tools, "workspace_list").execute({ path: ".", recursive: true, max_depth: 2 }, signal());
    expect(recursive).not.toContain("node_modules/");
    const globbed = JSON.parse(await tool(tools, "workspace_glob").execute({ pattern: "many/*.txt" }, signal()));
    expect(globbed).toHaveLength(510);
    writeFileSync(join(workspace, "lines.txt"), Array(120).fill("match").join("\n"));
    const grepped = (await tool(tools, "workspace_grep").execute({ query: "match", pattern: "lines.txt" }, signal())).split("\n");
    expect(grepped).toHaveLength(101);
    expect(grepped.at(-1)).toContain("Truncated at 100");
    store.close();
  });

  it("rejects escapes, wrong file types, oversized reads, and symlink escapes", async () => {
    const store = createStore();
    const tools = await buildServerTools(store);
    const workspace = join(store.dataDir, "workspace");
    const outside = join(store.dataDir, "outside.txt");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(workspace, "link.txt"));
    await expect(tool(tools, "workspace_read_file").execute({ path: "/workspace/../outside.txt" }, signal()))
      .rejects.toThrow(/workspace/);
    await expect(tool(tools, "workspace_read_file").execute({ path: "/workspace" }, signal()))
      .rejects.toThrow("not a file");
    await expect(tool(tools, "workspace_read_file").execute({ path: "link.txt" }, signal()))
      .rejects.toThrow("outside /workspace");
    await expect(tool(tools, "workspace_write_file").execute({ path: "link.txt", text: "overwrite" }, signal()))
      .rejects.toThrow("outside /workspace");
    await expect(tool(tools, "workspace_read_file").execute({ path: "/etc/passwd" }, signal()))
      .rejects.toThrow("inside /workspace");
    await expect(tool(tools, "workspace_read_file").execute({ path: "/workspace-other/file.txt" }, signal()))
      .rejects.toThrow("inside /workspace");
    await expect(tool(tools, "workspace_read_file").execute({ path: "../outside.txt" }, signal()))
      .rejects.toThrow("escapes /workspace");
    const outsideDirectory = join(store.dataDir, "outside-directory");
    mkdirSync(outsideDirectory);
    symlinkSync(outsideDirectory, join(workspace, "directory-link"));
    await expect(tool(tools, "workspace_write_file").execute({
      path: "directory-link/new/note.txt", text: "escape"
    }, signal())).rejects.toThrow("outside /workspace");
    expect(existsSync(join(outsideDirectory, "new"))).toBe(false);
    writeFileSync(outside, "secret");
    expect(await tool(tools, "workspace_grep").execute({ query: "secret" }, signal())).toBe("No matches found.");
    writeFileSync(join(workspace, "large.txt"), Buffer.alloc(8 * 1024 * 1024 + 1));
    await expect(tool(tools, "workspace_read_file").execute({ path: "large.txt" }, signal()))
      .rejects.toThrow("larger than 8 MiB");
    store.close();
  });
});

describe("JavaScript and shell tools", () => {
  it("returns JavaScript results and logs without exposing Node globals", async () => {
    const store = createStore();
    const javascript = tool(await buildServerTools(store), "eval_javascript");
    expect(JSON.parse(await javascript.execute({ code: "console.log('sum', 3); 1 + 2" }, signal())))
      .toEqual({ result: 3, logs: ["sum 3"] });
    expect(JSON.parse(await javascript.execute({ code: "[typeof process, typeof require, typeof fetch, typeof Buffer]" }, signal())).result)
      .toEqual(["undefined", "undefined", "undefined", "undefined"]);
    await expect(javascript.execute({ code: "throw new Error('boom')" }, signal())).rejects.toThrow("boom");
    store.close();
  });

  it("times out and aborts JavaScript execution", async () => {
    const store = createStore();
    const javascript = tool(await buildServerTools(store), "eval_javascript");
    await expect(javascript.execute({ code: "while (true) {}" }, signal())).rejects.toThrow(/timed out|execution failed/i);
    const controller = new AbortController();
    const pending = javascript.execute({ code: "while (true) {}" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    store.close();
  }, 5_000);

  it("runs enabled shell commands and exposes nonzero, timeout, and abort failures", async () => {
    const store = createStore();
    store.updateToolSettings({ workspaceShellEnabled: true });
    const shell = tool(await buildServerTools(store), "workspace_shell");
    expect(shell.available).toBe(true);
    expect(JSON.parse(await shell.execute({ command: "pwd; printf ok; printf warn >&2" }, signal())))
      .toMatchObject({ exitCode: 0, stdout: expect.stringContaining("ok"), stderr: "warn" });
    await expect(shell.execute({ command: "printf bad >&2; exit 7" }, signal())).rejects.toMatchObject({ code: 7 });
    await expect(shell.execute({ command: "sleep 2", timeout: 1 }, signal())).rejects.toThrow();
    const controller = new AbortController();
    const pending = shell.execute({ command: "sleep 5" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    store.close();
  }, 5_000);
});

describe("fetch and search tools", () => {
  it.each([
    "file:///etc/passwd", "http://user:pass@93.184.216.34/", "http://127.0.0.1/",
    "http://10.0.0.1/", "http://172.16.0.1/", "http://192.168.1.1/", "http://169.254.1.1/",
    "http://224.0.0.1/", "http://[::1]/", "http://[fe80::1]/", "http://[fc00::1]/"
  ])("blocks unsafe URL %s before fetching", async (url) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const store = createStore();
    const fetchTool = tool(await buildServerTools(store), "fetch_url");
    await expect(fetchTool.execute({ url }, signal())).rejects.toThrow(/allowed|credentials|blocked/);
    expect(fetchMock).not.toHaveBeenCalled();
    store.close();
  });

  it("validates every DNS answer and every redirect target", async () => {
    const lookup = vi.fn(async (hostname: string) => hostname === "public.test"
      ? [{ address: "93.184.216.34", family: 4 }]
      : [{ address: "192.168.1.2", family: 4 }]);
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: "http://private.test/secret" } }));
    vi.stubGlobal("fetch", fetchMock);
    const store = createStore();
    const fetchTool = tool(await buildServerTools(store, false, { lookup: lookup as never }), "fetch_url");
    await expect(fetchTool.execute({ url: "https://public.test/start" }, signal())).rejects.toThrow("blocked");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith("private.test", { all: true });
    store.close();
  });

  it("handles status, redirects, content limits, HTML conversion, and abort", async () => {
    const store = createStore();
    const fetchTool = tool(await buildServerTools(store), "fetch_url");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<h1>Hello &amp; world</h1><script>secret()</script>", {
      headers: { "content-type": "text/html" }
    })));
    expect(JSON.parse(await fetchTool.execute({ url: "https://93.184.216.34/page" }, signal())).text).toBe("Hello & world");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("bad", { status: 503 })));
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).rejects.toThrow("HTTP 503");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { headers: { "content-length": String(2 * 1024 * 1024 + 1) } })));
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).rejects.toThrow("larger than 2 MiB");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(2 * 1024 * 1024 + 1))));
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).rejects.toThrow("larger than 2 MiB");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x".repeat(140_000), { headers: { "content-type": "text/plain" } })));
    expect(JSON.parse(await fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).text).toHaveLength(32 * 1024);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302 })));
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).rejects.toThrow("Location");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 302, headers: { location: "/again" } })));
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, signal())).rejects.toThrow("Too many redirects");
    vi.stubGlobal("fetch", vi.fn(async (_url: URL, init?: RequestInit) => {
      if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
      return new Response("late");
    }));
    const controller = new AbortController();
    controller.abort();
    await expect(fetchTool.execute({ url: "https://93.184.216.34/" }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    store.close();
  });

  it("builds SearXNG requests with auth and maps limited results and errors", async () => {
    const store = createStore();
    new ServiceSettings(store).update({ searchEngines: [{ id: "searxng", provider: "searxng", enabled: true, baseUrl: "https://search.test", apiKey: "token" }] });
    const search = tool(await buildServerTools(store), "search_web");
    const fetchMock = vi.fn(async (_url: URL | string, _init?: RequestInit) => Response.json({ results: [
      { title: "One", url: "https://one.test", content: "first" },
      { title: "Two" }, { title: "Three" }
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = JSON.parse(await search.execute({ query: "a & b", limit: 2 }, signal()));
    expect(result).toEqual([
      { id: 1, title: "One", url: "https://one.test", text: "first" },
      { id: 2, title: "Two", url: "", text: "" }
    ]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/search?q=a+%26+b&format=json");
    expect(init?.headers).toMatchObject({ authorization: "Bearer token" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 429 })));
    await expect(search.execute({ query: "x" }, signal())).rejects.toThrow("HTTP 429");
    new ServiceSettings(store).update({ searchEngines: [{ id: "searxng", provider: "searxng", enabled: false, baseUrl: "" }] });
    const unavailable = tool(await buildServerTools(store, true), "search_web");
    await expect(unavailable.execute({ query: "x" }, signal())).rejects.toThrow("No matching enabled search engine");
    store.close();
  });

  it("builds Tavily requests and maps results", async () => {
    const store = createStore();
    new ServiceSettings(store).update({ searchEngines: [{ id: "tavily", provider: "tavily", enabled: true, baseUrl: "", apiKey: "tvly-secret" }] });
    const search = tool(await buildServerTools(store), "search_web");
    const fetchMock = vi.fn(async (_url: URL | string, _init?: RequestInit) => Response.json({ results: [
      { title: "Tavily result", url: "https://one.test", content: "snippet" }
    ] }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(search.execute({ query: "hello", limit: 3 }, signal())).resolves.toBe(JSON.stringify([
      { id: 1, title: "Tavily result", url: "https://one.test", text: "snippet" }
    ]));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.tavily.com/search");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ authorization: "Bearer tvly-secret" });
    expect(JSON.parse(String(init?.body))).toMatchObject({ query: "hello", max_results: 3, search_depth: "basic" });
    store.close();
  });
});

describe("memory, chat, skill, and large-output tools", () => {
  it("creates, edits, deletes, and reports missing memories", async () => {
    const store = createStore();
    const memory = tool(await buildServerTools(store), "memory_tool");
    const created = JSON.parse(await memory.execute({ action: "create", content: "Use <Chinese> & concise." }, signal()));
    expect(toolSystemPrompt(store)).toContain("Use &lt;Chinese&gt; &amp; concise.");
    expect(JSON.parse(await memory.execute({ action: "edit", id: created.id, content: "Updated" }, signal())).content).toBe("Updated");
    expect(JSON.parse(await memory.execute({ action: "delete", id: created.id }, signal()))).toEqual({ success: true, id: created.id });
    await expect(memory.execute({ action: "edit", id: created.id, content: "gone" }, signal())).rejects.toThrow("不存在");
    await expect(memory.execute({ action: "delete", id: created.id }, signal())).rejects.toThrow("不存在");
    store.close();
  });

  it("lists recent chats and searches user and assistant content", async () => {
    const store = createStore();
    seedModel(store);
    const conversation = store.createConversation({ title: "Project", systemPrompt: "" });
    const generation = store.createMessageGeneration(conversation.id, "find user needle");
    store.updateGenerationBlock(generation.generationId, 1, "text", "assistant needle", true);
    const tools = await buildServerTools(store);
    expect(JSON.parse(await tool(tools, "recent_chats").execute({ limit: 10 }, signal())))
      .toEqual([expect.objectContaining({ id: conversation.id, title: "Project" })]);
    const matches = JSON.parse(await tool(tools, "conversation_search").execute({ query: "needle", limit: 10 }, signal()));
    expect(matches).toHaveLength(2);
    expect(matches[0]).toMatchObject({ conversationId: conversation.id, title: "Project" });
    store.close();
  });

  it("loads valid skills and confines linked paths and symlinks", async () => {
    const store = createStore();
    const skillDir = join(store.dataDir, "skills", "writer");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: writer\ndescription: Write clearly\n---\nUse short sentences.\n");
    writeFileSync(join(skillDir, "guide.md"), "Guide");
    mkdirSync(join(store.dataDir, "skills", "invalid"));
    const outside = join(store.dataDir, "outside.md");
    writeFileSync(outside, "secret");
    symlinkSync(outside, join(skillDir, "outside.md"));
    const skillTool = tool(await buildServerTools(store), "use_skill");
    expect(skillTool.available).toBe(true);
    await expect(skillTool.execute({ name: "writer" }, signal())).resolves.toContain("Use short sentences");
    await expect(skillTool.execute({ name: "writer", path: "guide.md" }, signal())).resolves.toBe("Guide");
    await expect(skillTool.execute({ name: "missing" }, signal())).rejects.toThrow("not available");
    await expect(skillTool.execute({ name: "writer", path: "../SKILL.md" }, signal())).rejects.toThrow("escapes");
    await expect(skillTool.execute({ name: "writer", path: "outside.md" }, signal())).rejects.toThrow("outside");
    store.close();
  });

  it("persists large output under a sanitized private filename and returns a head-and-tail preview", async () => {
    const store = createStore();
    expect(await persistLargeToolOutput(store, "small", "x".repeat(20_000))).toHaveLength(20_000);
    const output = `HEAD_MARKER_${"x".repeat(140_000)}_TAIL_MARKER`;
    const preview = await persistLargeToolOutput(store, "../unsafe call", output);
    const path = join(store.dataDir, "tool_outputs", ".._unsafe_call.txt");
    expect(preview).toContain(`Output truncated: ${output.length} characters`);
    expect(preview).toContain(path);
    expect(preview.startsWith("HEAD_MARKER_")).toBe(true);
    expect(preview.endsWith("_TAIL_MARKER")).toBe(true);
    expect(statSync(path).size).toBe(output.length);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(store.dataDir, "tool_outputs")).mode & 0o777).toBe(0o700);
    chmodSync(path, 0o600);
    store.close();
  });

  it("keeps large shell failures parseable with dynamic stdout/stderr budgets and the end of stderr", async () => {
    const store = createStore();
    const balanced = JSON.parse(await persistLargeToolOutput(store, "shell-failure", JSON.stringify({
      exitCode: 23, stdout: "x".repeat(100_000), stderr: "y".repeat(100_000) + "root cause", timedOut: false, cancelled: false
    })));
    expect(balanced).toMatchObject({ exitCode: 23, truncated: true, timedOut: false, cancelled: false });
    expect(balanced.stdout).toHaveLength(16 * 1024);
    expect(balanced.stderr).toHaveLength(16 * 1024);
    expect(balanced.stderr).toMatch(/root cause$/);
    expect(existsSync(balanced.fullOutputPath)).toBe(true);

    const skewed = JSON.parse(await persistLargeToolOutput(store, "shell-skewed", JSON.stringify({
      exitCode: 1, stdout: "ok", stderr: "z".repeat(150_000) + "tail", timedOut: false, cancelled: false
    })));
    expect(skewed.stdout).toBe("ok");
    expect(skewed.stderr).toHaveLength(32 * 1024 - 2);
    expect(skewed.stderr).toMatch(/tail$/);
    store.close();
  });
});

it("routes container commands with mapped paths and makes only workspace and task tools automatic", async () => {
  const store = createStore();
  const execute = vi.fn().mockResolvedValue('{"stdout":"container"}');
  const environment = { type: "container", engine: "docker", image: "llm-chat-runtime:local", idleTimeoutMinutes: 15 } as const;
  const workspace = `${store.dataDir}/workspace`;
  const tools = await buildServerTools(store, true, {
    environment, conversationId: "chat", workspacePath: workspace,
    environments: { execute } as unknown as import("./container-environments").ContainerEnvironments,
    taskManager: {} as import("./background-tasks").TaskManager
  });
  const shell = tools.find(entry => entry.definition.name === "workspace_shell")!;
  expect(shell.containerAutoApproval).toBe(true);
  expect(await shell.requiresApproval({})).toBe(false);
  const signal = new AbortController().signal;
  await shell.execute({ command: "pwd", cwd: "/workdir", timeout: 5 }, signal);
  expect(execute).toHaveBeenCalledWith("chat", environment, workspace, "pwd", "/workdir", 5000, signal);
  expect(tools.find(entry => entry.definition.name === "background_start")!.containerAutoApproval).toBe(true);
  expect(tools.find(entry => entry.definition.name === "image_generate")!.containerAutoApproval).toBeUndefined();
  expect(tools.find(entry => entry.definition.name === "memory_tool")!.requiresApproval({ action: "delete" })).toBe(true);
  expect(tools.some(entry => entry.definition.name === "workspace_shell_readonly")).toBe(false);
  const unavailable = await buildServerTools(store, true, { environment, workspacePath: workspace });
  await expect(unavailable.find(entry => entry.definition.name === "workspace_shell")!.execute({ command: "pwd" }, signal)).rejects.toThrow("Container environment unavailable");
});

it("allows local HTTP targets only for the container environment and still validates URL schemes", async () => {
  const store = createStore();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("local service")));
  const environment = { type: "container", engine: "docker", image: "llm-chat-runtime:local", idleTimeoutMinutes: 15 } as const;
  const tools = await buildServerTools(store, true, { environment });
  const fetcher = tools.find(entry => entry.definition.name === "fetch_url")!;
  expect(await fetcher.execute({ url: "http://127.0.0.1:8080" }, new AbortController().signal)).toContain("local service");
  await expect(fetcher.execute({ url: "file:///etc/passwd" }, new AbortController().signal)).rejects.toThrow("Only HTTP");
  await expect(fetcher.execute({ url: "http://user:password@localhost" }, new AbortController().signal)).rejects.toThrow("credentials");
});

it("reports missing workspace and runtime prerequisites before performing tools", async () => {
  const store = createStore();
  const tools = await buildServerTools(store, true, { workspacePath: null });
  for (const workspace of ["project", "attachments"]) {
    await expect(tool(tools, "workspace_list").execute({ workspace }, signal())).rejects.toThrow(workspace === "project" ? "no project workspace" : "attachment workspace is unavailable");
  }
  await expect(tool(tools, "workspace_shell_readonly").execute({ command: "pwd" }, signal())).rejects.toThrow("运行时不可用");
  for (const name of ["image_generate", "workspace_publish_image", "workspace_publish_file"]) {
    await expect(tool(tools, name).execute({}, signal())).rejects.toThrow("service and tool context are required");
  }
  const execute = vi.fn().mockResolvedValue("read only");
  const readonlyShell = { available: true, error: null, execute } as never;
  const enabled = tool(await buildServerTools(store, true, { readonlyShell, attachmentWorkspacePath: join(store.dataDir, "attachments") }), "workspace_shell_readonly");
  await enabled.execute({ command: "pwd", workspace: "attachments", cwd: "docs", timeout: 999 }, signal());
  expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: "attachments", cwd: "docs", timeout: 120000 }), expect.any(AbortSignal));
  await enabled.execute({ command: "pwd" }, signal());
  expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ workspace: "project", cwd: ".", timeout: 30000 }), expect.any(AbortSignal));
});

it.each(["google-imagen", "google-interactions"] as const)("discovers supported %s image operations and reports cancelled jobs", async imageProtocol => {
  const store = createStore();
  const { model } = seedModel(store);
  store.updateModel(model.id, { imageProtocol, capabilities: { ...model.capabilities, imageOutput: true } });
  const createAndWait = vi.fn().mockResolvedValue({ status: "cancelled", error: null });
  const imageTool = tool(await buildServerTools(store, false, { imageManager: { createAndWait } as never }), "image_generate");
  const { models } = JSON.parse(await imageTool.execute({ action: "list_models" }, signal()));
  expect(models[0].operations).toEqual(imageProtocol === "google-imagen" ? ["generate"] : ["generate", "edit"]);
  await expect(imageTool.execute({ model_id: model.id, prompt: "a tree" }, signal(), { conversationId: "chat", toolCallId: "call" } as never)).rejects.toThrow("cancelled");
  expect(createAndWait).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ modelId: model.id }) }), expect.any(AbortSignal));
});

it("handles sparse search results, empty bodies, custom endpoints, and service selection", async () => {
  const store = createStore();
  new ServiceSettings(store).update({ searchEngines: [
    { id: "tavily", provider: "tavily", enabled: true, baseUrl: "https://search.test/custom", apiKey: "secret" },
    { id: "searxng", provider: "searxng", enabled: true, baseUrl: "https://search.test/search" }
  ] });
  const search = tool(await buildServerTools(store), "search_web");
  expect(JSON.parse(await search.execute({ action: "list_engines" }, signal())).engines).toEqual([
    { id: "tavily", name: "Tavily", priority: 1 }, { id: "searxng", name: "SearXNG", priority: 2 }
  ]);
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ results: [{}] }))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(new Response("bad", { status: 503 }));
  vi.stubGlobal("fetch", fetchMock);
  expect(JSON.parse(await search.execute({ engine_id: "tavily", query: "tree" }, signal()))).toEqual([{ id: 1, title: "", url: "", text: "" }]);
  expect(String(fetchMock.mock.calls[0]![0])).toBe("https://search.test/custom");
  expect(await search.execute({ engine_id: "tavily", query: "tree" }, signal())).toBe("[]");
  expect(await search.execute({ engine_id: "searxng", query: "tree" }, signal())).toBe("[]");
  expect(fetchMock.mock.calls[2]![1].headers).not.toHaveProperty("authorization");
  await expect(search.execute({ engine_id: "tavily", query: "tree" }, signal())).rejects.toThrow("503");
  await expect(search.execute({ engine_id: "missing", query: "tree" }, signal())).rejects.toThrow("No matching");
});

it("bounds workspace searches and resolves legacy attachment paths without escaping roots", async () => {
  const store = createStore();
  const attachments = join(store.dataDir, "attachments");
  const tools = await buildServerTools(store, false, { attachmentWorkspacePath: attachments });
  const write = tool(tools, "workspace_write_file");
  await write.execute({ workspace: "attachments", path: "/attachments/log.txt", text: "needle\n".repeat(550), overwrite: false }, signal());
  const grepLines = (await tool(tools, "workspace_grep").execute({ workspace: "attachments", query: "needle", limit: 500 }, signal())).split("\n");
  expect(grepLines).toHaveLength(501);
  expect(await tool(tools, "workspace_list").execute({ workspace: "attachments", path: "/attachments/" }, signal())).toBe("log.txt");
  await tool(tools, "workspace_edit_file").execute({ workspace: "attachments", path: "log.txt", old_text: "needle", replace_all: true }, signal());
  expect(await tool(tools, "workspace_read_file").execute({ workspace: "attachments", path: "/attachments/log.txt", limit: 3 }, signal())).toBe(
    "[path: log.txt | lines 1-3 of 550 | truncated — call workspace_read_file with offset=4 to continue]\n1| \n2| \n3| "
  );
  symlinkSync(join(attachments, "log.txt"), join(attachments, "link.txt"));
  expect((await tool(tools, "workspace_list").execute({ workspace: "attachments" }, signal())).split("\n")).toContain("link.txt (other)");
  for (const path of ["/workdir/", "/workspace/"]) {
    expect(JSON.parse(await tool(tools, "workspace_glob").execute({ pattern: path }, signal()))).toEqual(["."]);
  }
  writeFileSync(join(store.dataDir, "skills", "README.md"), "not a skill directory");
  mkdirSync(join(store.dataDir, "skills", "plain"));
  writeFileSync(join(store.dataDir, "skills", "plain", "SKILL.md"), "Plain instructions without metadata");
  const skill = tool(await buildServerTools(store), "use_skill");
  expect(await skill.execute({ name: "plain" }, signal())).toBe("Plain instructions without metadata");
});

it("disables readonly sandbox and inherits host env when host sandbox is false, while keeping approvals and workspace bounds", async () => {
  const store = createStore();
  const prev = process.env.LLM_CHAT_HOST_SANDBOX_OFF;
  process.env.LLM_CHAT_HOST_SANDBOX_OFF = "direct-host-ok";
  try {
    const tools = await buildServerTools(store, true, {
      environment: { type: "host", sandbox: false },
      readonlyShell: { available: true, error: null, execute: vi.fn() } as never
    });
    expect(tools.some((entry) => entry.definition.name === "workspace_shell_readonly")).toBe(false);
    const shell = tool(tools, "workspace_shell");
    expect(await shell.requiresApproval({ command: "pwd" })).toBe(true);
    expect(shell.definition.description).toContain("directly on the host");
    const output = JSON.parse(await shell.execute({ command: "printf '%s' \"$LLM_CHAT_HOST_SANDBOX_OFF\"" }, signal()));
    expect(output.stdout).toBe("direct-host-ok");
    await expect(tool(tools, "workspace_read_file").execute({ path: "../outside.txt" }, signal())).rejects.toThrow("escapes /workspace");
    await expect(tool(tools, "fetch_url").execute({ url: "http://127.0.0.1:8080" }, signal())).rejects.toThrow("Private or loopback");
  } finally {
    if (prev === undefined) delete process.env.LLM_CHAT_HOST_SANDBOX_OFF;
    else process.env.LLM_CHAT_HOST_SANDBOX_OFF = prev;
    store.close();
  }
});
