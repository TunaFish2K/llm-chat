import { createHash, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { providerReasoningEffort } from "@llm-chat/contracts";
import { seedModel as seedStoreModel } from "./test-helpers";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInput, ModelSettings } from "@llm-chat/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app";
import { AuthManager } from "./auth";
import { offlineSourceId } from "./offline-history";
import type { InjectOptions } from "fastify";
import { mcpManager } from "./mcp";
import { toolSystemPrompt } from "./tools";
import { LocalContainerEngine } from "./container-engine";
import { DEFAULT_AGENT_SYSTEM_PROMPT } from "./generation-policy";
import { ImageService } from "./images";
import { ImageGenerationManager } from "./image-generation";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    try { await app.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("server API", () => {
  it("updates model enablement atomically through the batch endpoint", async () => {
    const app = await testApp();
    const { model } = seedStoreModel(app.store);
    const post = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/models/batch-enable", payload });
    expect((await post({ modelIds: [], enabled: false })).statusCode).toBe(400);
    expect((await post({ modelIds: [model.id], enabled: "false" })).statusCode).toBe(400);
    expect((await post({ modelIds: [model.id, randomUUID()], enabled: false })).statusCode).toBe(404);
    expect(app.store.getModel(model.id)?.enabled).toBe(true);
    const disabled = await post({ modelIds: [model.id, model.id], enabled: false });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toEqual([expect.objectContaining({ id: model.id, enabled: false })]);
    expect((await post({ modelIds: [model.id], enabled: true })).json()[0].enabled).toBe(true);
  });

  it("upgrades existing proxy password cookies without accepting OIDC tokens in a legacy cookie", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-chat-oidc-cookie-")); dirs.push(dir);
    let password = "";
    const authentication = { password: { enabled: true }, oidc: { issuer: "https://id.example", clientId: "chat", clientSecretFile: "/unused",
      clientAuthentication: "client_secret_basic" as const, publicOrigins: ["https://chat.example"], allowedSubjects: ["owner"] } };
    const app = await buildApp({ dataFile: join(dir, "store.sqlite"), logger: false, authentication,
      authAnnounce: message => { password = message.match(/\d{8}/)?.[0] ?? ""; } });
    apps.push(app);
    const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-llm-chat-request": "1" }, payload: { password } });
    const cookie = String(login.headers["set-cookie"]).split(";", 1)[0]!;
    const migrated = await app.inject({ method: "GET", url: "/api/auth/session", headers: { host: "chat.example", cookie } });
    expect(migrated.statusCode).toBe(200);
    expect(migrated.json()).toMatchObject({ method: "password", password: true });
    expect(String(migrated.headers["set-cookie"])).toContain("__Host-llm_chat_session=");
    const oidc = new AuthManager(app.store, () => {}, authentication).loginOidc("https://id.example", "owner");
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: { host: "chat.example", cookie: "llm_chat_session=" + oidc.token } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/auth/methods", headers: { host: "chat.example" } })).json()).toMatchObject({ password: true, oidc: true });
    expect((await app.inject({ method: "GET", url: "/api/auth/methods", headers: { host: "forged.example" } })).json()).toMatchObject({ password: true, oidc: false });
  });

  it.each(["start", "send"])("publishes failed generation state if attachment preparation fails after accepting %s", async kind => {
    const app = await testApp(); seedStoreModel(app.store);
    const run = vi.spyOn(app.runner, "start").mockImplementation(() => {});
    vi.spyOn(ImageService.prototype, "materializeMessageAttachments").mockRejectedValueOnce(new Error("Disk unavailable"));
    const conversation = app.store.createConversation({ systemPrompt: "" });
    const clientSubmissionId = randomUUID();
    const url = kind === "start" ? "/api/conversations/start" : `/api/conversations/${conversation.id}/messages`;
    const response = await app.inject({ method: "POST", url, payload: { agentId: app.store.getSettings().defaultAgentId, text: "accepted", clientSubmissionId } });
    expect(response.statusCode).toBe(500);
    const receipt = (await app.inject({ method: "GET", url: `/api/submissions/${clientSubmissionId}` })).json();
    expect(receipt).toMatchObject({ clientSubmissionId, kind });
    const generationId = kind === "start" ? receipt.result.generation.generationId : receipt.result.generationId;
    expect(app.store.getGeneration(generationId)).toMatchObject({ status: "failed", error: { code: "attachment_materialization_failed" } });
    expect(run).not.toHaveBeenCalled();
  });

  it("returns correlated acceptance and read-only receipts for start, send and queue", async () => {
    const app = await testApp(); seedStoreModel(app.store);
    vi.spyOn(app.runner, "start").mockImplementation(() => {});
    const agentId = app.store.getSettings().defaultAgentId!;
    const startId = randomUUID();
    const started = await app.inject({ method: "POST", url: "/api/conversations/start", payload: { agentId, text: "once", clientSubmissionId: startId } });
    expect(started.statusCode, started.body).toBe(202);
    const result = started.json();
    expect(result.acceptance).toMatchObject({ clientSubmissionId: startId, kind: "start", conversation: { id: result.conversation.id } });
    expect(result.acceptance.messages.some((message: { text: string }) => message.text === "once")).toBe(true);
    const before = app.store.listMessages(result.conversation.id).length;
    for (let i = 0; i < 3; i++) expect((await app.inject({ method: "GET", url: `/api/submissions/${startId}` })).json()).toMatchObject({ kind: "start", clientSubmissionId: startId });
    expect(app.store.listMessages(result.conversation.id)).toHaveLength(before);
    expect((await app.inject({ method: "GET", url: `/api/submissions/${startId}`, headers: { cookie: "" } })).statusCode).toBe(401);
    const conversation = app.store.createConversation({ agentId });
    const sendId = randomUUID();
    const sent = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { text: "message", clientSubmissionId: sendId } });
    expect(sent.statusCode, sent.body).toBe(202);
    expect(sent.json().acceptance).toMatchObject({ kind: "send", clientSubmissionId: sendId, messages: [{ role: "user", text: "message" }, { role: "assistant" }] });
    const queueId = randomUUID();
    const queued = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/queued-messages`, payload: { text: "queued", clientSubmissionId: queueId } });
    expect(queued.statusCode, queued.body).toBe(202);
    expect((await app.inject({ method: "GET", url: `/api/submissions/${queueId}` })).json()).toMatchObject({ kind: "queue", messages: [], result: { text: "queued" } });
    expect((await app.inject({ method: "GET", url: `/api/submissions/${randomUUID()}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/submissions/invalid" })).statusCode).toBe(400);
    app.store.deleteConversation(result.conversation.id);
    expect((await app.inject({ method: "GET", url: `/api/submissions/${startId}` })).statusCode).toBe(404);
  });

  it("serves authenticated prompt defaults and applies them only when omitted", async () => {
    const app = await testApp();
    const id = app.store.getSettings().defaultAgentId!;
    const agent = app.store.getAgent(id)!;
    app.store.updateAgent(id, { execution: { ...agent.execution, baseSystemPrompt: "existing prompt" } });
    expect((await app.inject({ method: "GET", url: "/api/agents/defaults", headers: { cookie: "" } })).statusCode).toBe(401);
    const response = await app.inject({ method: "GET", url: "/api/agents/defaults" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ baseSystemPrompt: DEFAULT_AGENT_SYSTEM_PROMPT });
    for (const baseSystemPrompt of [undefined, "custom prompt", ""]) {
      const created = await app.inject({ method: "POST", url: "/api/agents", payload: {
        card: agent.card, execution: { ...agent.execution, baseSystemPrompt }
      } });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().execution.baseSystemPrompt).toBe(baseSystemPrompt ?? DEFAULT_AGENT_SYSTEM_PROMPT);
    }
    expect(app.store.getAgent(id)!.execution.baseSystemPrompt).toBe("existing prompt");
  });

  it("reports local engines and scopes environment controls to their conversation", async () => {
    const probe = vi.spyOn(LocalContainerEngine.prototype, "probe").mockImplementation(async function (this: LocalContainerEngine) {
      return { engine: this.engine, available: false, version: null, error: "Not installed" };
    });
    const app = await testApp();
    const conversation = app.store.createConversation({ systemPrompt: "" });
    expect(probe).not.toHaveBeenCalled();
    const catalog = await app.inject({ method: "GET", url: "/api/container-engines" });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toEqual([
      { engine: "docker", available: false, version: null, error: "Not installed" },
      { engine: "podman", available: false, version: null, error: "Not installed" }
    ]);
    const list = await app.inject({ method: "GET", url: `/api/conversations/${conversation.id}/environments` });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/conversations/missing/environments" })).statusCode).toBe(404);
    const wrong = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/environments/foreign/stop`, payload: { reset: true } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.message).toBe("Environment not found");
    expect((await app.inject({ method: "POST", url: "/api/conversations/missing/environments/foreign/stop", payload: {} })).statusCode).toBe(404);
  });

  it("removes dedicated Codex APIs and tools while keeping background tools and old session data", async () => {
    const app = await testApp();
    const conversation = app.store.createConversation({ systemPrompt: "" });
    app.store.sqlite.prepare(`INSERT INTO codex_sessions
      (id, conversation_id, thread_id, cwd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run("old-session", conversation.id, "old-thread", app.store.dataDir, "idle", 1, 1);
    app.store.sqlite.prepare(`INSERT INTO codex_events (session_id, kind, method, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .run("old-session", "message", "old-event", '{"text":"historical output"}', 1);
    const sessions = app.store.sqlite.prepare("SELECT * FROM codex_sessions").all();
    const events = app.store.sqlite.prepare("SELECT * FROM codex_events").all();
    await app.close();
    const reopened = await testApp({ dir: app.dir, password: app.password });
    for (const [method, url] of [
      ["GET", "/api/codex/runtime"], ["GET", "/api/codex/threads"],
      ["GET", "/api/codex/sessions"], ["POST", "/api/codex/sessions"],
      ["GET", "/api/codex/sessions/old-session"], ["DELETE", "/api/codex/sessions/old-session"],
      ["POST", "/api/codex/sessions/old-session/turns"],
      ["POST", "/api/codex/sessions/old-session/respond"], ["POST", "/api/codex/sessions/old-session/interrupt"]
    ] as const) {
      const response = await reopened.inject({ method, url });
      expect(response.statusCode).toBe(404);
      expect(response.json().error).toEqual({ code: "not_found", message: "API 不存在", i18n: { key: "error.api_not_found" } });
    }
    const catalogResponse = await reopened.inject({ method: "GET", url: "/api/tools/catalog" });
    expect(catalogResponse.statusCode).toBe(200);
    const catalog = catalogResponse.json() as Array<{ name: string }>;
    expect(catalog.some((tool) => tool.name.startsWith("codex_"))).toBe(false);
    expect(catalog.map((tool) => tool.name)).toEqual(expect.arrayContaining([
      "workspace_shell", "workspace_shell_readonly", "workspace_read_file", "workspace_write_file",
      "background_start", "background_read", "background_wait", "background_write", "background_stop"
    ]));
    expect(reopened.store.sqlite.prepare("SELECT * FROM codex_sessions").all()).toEqual(sessions);
    expect(reopened.store.sqlite.prepare("SELECT * FROM codex_events").all()).toEqual(events);
  });

  it("validates directory input and returns actionable workspace errors", async () => {
    const app = await testApp();
    const root = mkdtempSync(join(tmpdir(), "llm-chat-directory-api-"));
    dirs.push(root);
    const path = join(root, "中文 project ");
    mkdirSync(path);
    const file = join(root, "file.txt");
    writeFileSync(file, "content");
    const browse = await app.inject({ method: "GET", url: `/api/filesystem/directories?path=${encodeURIComponent(path)}` });
    expect(browse.statusCode).toBe(200);
    expect(browse.json().path).toBe(path);
    const validate = await app.inject({ method: "POST", url: "/api/filesystem/validate", payload: { path } });
    expect(validate.statusCode).toBe(200);
    expect(validate.json()).toEqual({ path });
    const defaultDirectory = await app.inject({ method: "GET", url: "/api/filesystem/directories" });
    expect(defaultDirectory.statusCode).toBe(200);
    expect(defaultDirectory.json().parentPath).toBeNull();
    for (const [invalid, message] of [
      ["", "请输入目录路径"], ["relative", "必须是绝对路径"],
      [join(root, "missing"), "目录不存在"], [file, "不是目录"],
      [`${root}/bad\0path`, "非法字符"], [`/${"a".repeat(4096)}`, "目录路径过长"]
    ]) {
      const responses = await Promise.all([
        app.inject({ method: "GET", url: `/api/filesystem/directories?path=${encodeURIComponent(invalid!)}` }),
        app.inject({ method: "POST", url: "/api/filesystem/validate", payload: { path: invalid } })
      ]);
      for (const response of responses) {
        expect(response.statusCode).toBe(400);
        expect(response.json().error.code).toBe("workspace_invalid");
        expect(response.json().error.message).toContain(message);
      }
    }
  });

  it("deduplicates simultaneous starts and message retries before busy checks", async () => {
    const app = await testApp(); seedStoreModel(app.store);
    vi.spyOn(app.runner, "start").mockImplementation(() => {});
    const payload = { agentId: app.store.getSettings().defaultAgentId!, text: "once", clientSubmissionId: randomUUID() };
    const responses = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/api/conversations/start", payload })));
    expect(responses.map(response => response.statusCode)).toEqual([202, 202]);
    expect(responses[0]!.json()).toEqual(responses[1]!.json());
    const first = responses[0]!.json();
    app.store.finishGeneration(first.generation.generationId, "completed", {});
    const next = { text: "second", clientSubmissionId: randomUUID() };
    const url = `/api/conversations/${first.conversation.id}/messages`;
    const original = await app.inject({ method: "POST", url, payload: next });
    const repeated = await app.inject({ method: "POST", url, payload: next });
    expect(original.statusCode).toBe(202); expect(repeated.statusCode).toBe(202);
    expect(repeated.json()).toEqual(original.json());
    expect(app.store.listMessages(first.conversation.id).filter(message => message.role === "user")).toHaveLength(2);
    const conflict = await app.inject({ method: "POST", url, payload: { ...next, text: "different" } });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("submission_conflict");
    const queueUrl = `/api/conversations/${first.conversation.id}/queued-messages`;
    const queued = { text: "queued once", clientSubmissionId: randomUUID(), mode: "queue" };
    const one = await app.inject({ method: "POST", url: queueUrl, payload: queued });
    const two = await app.inject({ method: "POST", url: queueUrl, payload: queued });
    expect(one.statusCode).toBe(202); expect(two.json()).toEqual(one.json());
  });

  it("rejects submissions from an unrefreshed client before writing, while legacy sends still work", async () => {
    const app = await testApp();
    seedStoreModel(app.store);
    vi.spyOn(app.runner, "start").mockImplementation(() => {});
    const conversation = app.store.createConversation({ systemPrompt: "" });
    const counts = () => ["conversations", "messages", "generations", "queued_messages"].map((table) =>
      app.store.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()!.count);
    const before = counts();
    for (const url of ["/api/conversations/start", `/api/conversations/${conversation.id}/messages`, `/api/conversations/${conversation.id}/queued-messages`]) {
      const response = await app.inject({ method: "POST", url, payload: {
        clientRequestId: "00000000-0000-4000-8000-000000000001", text: "do not duplicate", agentId: app.store.getSettings().defaultAgentId
      } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: { code: "client_update_required", message: "版本已回退，请刷新页面后重试", i18n: { key: "error.the_version_was_rolled_back_refresh_the_page_and_try_again" } } });
      expect(counts()).toEqual(before);
    }
    const started = await app.inject({ method: "POST", url: "/api/conversations/start", payload: {
      text: "normal start", agentId: app.store.getSettings().defaultAgentId
    } });
    expect(started.statusCode).toBe(202);
    const sent = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { text: "normal send" } });
    expect(sent.statusCode).toBe(202);
    const queued = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/queued-messages`, payload: { text: "normal queue" } });
    expect(queued.statusCode).toBe(202);
    expect(app.store.listQueuedMessages(conversation.id)).toEqual([expect.objectContaining({ text: "normal queue" })]);
  });

  it("requires a Web artifact before opening the application", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-chat-missing-web-"));
    dirs.push(dir);
    await expect(buildApp({ dataFile: join(dir, "test.sqlite"), logger: false, webRoot: join(dir, "missing") }))
      .rejects.toThrow("Web build artifact is missing");
    const webRoot = testWebRoot(dir);
    rmSync(join(webRoot, "app-shell.json"));
    await expect(buildApp({ dataFile: join(dir, "test.sqlite"), logger: false, webRoot }))
      .rejects.toThrow("app-shell.json");
  });

  it("lets other channels on any domain or IP reach this server without leaking cross-site cookies", async () => {
    const app = await testApp();
    const identity = await app.inject({ method: "GET", url: "/api/identity", headers: { cookie: "" } });
    expect(identity.statusCode).toBe(200);
    const { id } = identity.json() as { id: string };
    expect(id).toBe(offlineSourceId(app.store));
    expect(identity.headers["x-llm-chat-server-id"]).toBe(id);
    expect(identity.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(identity.headers.vary).toContain("origin");

    // Multi-level subdomains on the same site work via same-site cookies.
    const host = "chat.home.example.com:36611";
    const sibling = "https://v4.example.com";
    const preflight = await app.inject({ method: "OPTIONS", url: "/api/conversations", headers: {
      host, origin: sibling, "sec-fetch-site": "same-site", "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type, x-llm-chat-request"
    } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers).toMatchObject({
      "access-control-allow-origin": sibling, "access-control-allow-credentials": "true", "access-control-max-age": "7200"
    });
    expect(String(preflight.headers["access-control-allow-headers"])).toContain("authorization");
    expect(String(preflight.headers["access-control-allow-headers"])).toContain("x-llm-chat-request-id");
    const created = await app.inject({ method: "POST", url: "/api/conversations", payload: { agentId: app.store.getSettings().defaultAgentId },
      headers: { host, origin: sibling, "sec-fetch-site": "same-site" } });
    expect(created.statusCode).toBe(201);
    expect(created.headers["access-control-allow-origin"]).toBe(sibling);
    expect(String(created.headers["access-control-expose-headers"])).toContain("x-llm-chat-server-id");
    const shell = await app.inject({ method: "GET", url: "/app-shell.json", headers: { host, origin: sibling, "sec-fetch-site": "same-site" } });
    expect(shell.headers["access-control-allow-origin"]).toBe(sibling);
    expect(String(shell.headers["content-security-policy"])).toContain("connect-src 'self' https: http:");
    expect(String(shell.headers["content-security-policy"])).toContain("img-src 'self' data: blob: https: http:");

    // Different domains and IPs get CORS headers, but cross-site requests never trust ambient cookies.
    const otherDomain = "https://chat.other.example";
    const crossRead = await app.inject({ method: "GET", url: "/api/settings",
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site" } });
    expect(crossRead.statusCode).toBe(401);
    expect(crossRead.headers["access-control-allow-origin"]).toBe(otherDomain);
    const crossWriteWithoutBearer = await app.inject({ method: "POST", url: "/api/conversations", payload: {},
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site" } });
    expect(crossWriteWithoutBearer.statusCode).toBe(403);
    expect(crossWriteWithoutBearer.json()).toMatchObject({ error: { code: "cross_site_request_rejected" } });

    // Cross-site password login issues a bearer token (no cookie) that authenticates reads, writes, password changes, and logout.
    const crossLogin = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: app.password },
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", cookie: "" } });
    expect(crossLogin.statusCode).toBe(200);
    expect(crossLogin.headers["set-cookie"]).toBeUndefined();
    const { token } = crossLogin.json() as { ok: true; token: string };
    expect(token).toBeTruthy();

    const bearerRead = await app.inject({ method: "GET", url: "/api/settings",
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", authorization: `Bearer ${token}`, cookie: "" } });
    expect(bearerRead.statusCode).toBe(200);
    const bearerWrite = await app.inject({ method: "POST", url: "/api/conversations", payload: { agentId: app.store.getSettings().defaultAgentId },
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", authorization: `Bearer ${token}`, cookie: "" } });
    expect(bearerWrite.statusCode).toBe(201);

    const changed = await app.inject({ method: "PUT", url: "/api/auth/password", payload: { password: "new-password-1234" },
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", authorization: `Bearer ${token}`, cookie: "" } });
    expect(changed.statusCode).toBe(200);
    const nextToken = (changed.json() as { token: string }).token;
    expect(nextToken).toBeTruthy();
    expect(nextToken).not.toBe(token);

    const loggedOut = await app.inject({ method: "POST", url: "/api/auth/logout", payload: {},
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", authorization: `Bearer ${nextToken}`, cookie: "" } });
    expect(loggedOut.statusCode).toBe(204);
    const afterLogout = await app.inject({ method: "GET", url: "/api/settings",
      headers: { host, origin: otherDomain, "sec-fetch-site": "cross-site", authorization: `Bearer ${nextToken}`, cookie: "" } });
    expect(afterLogout.statusCode).toBe(401);

    const otherIp = await app.inject({ method: "GET", url: "/api/identity", headers: { host: "192.0.2.1:3000", origin: "http://192.0.2.2:3000", "sec-fetch-site": "cross-site" } });
    expect(otherIp.headers["access-control-allow-origin"]).toBe("http://192.0.2.2:3000");
  });

  it("ignores forwarded protocol and IP headers for cookies and login rate limits", async () => {
    const app = await testApp();
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: app.password },
      headers: { "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.1" } });
    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toContain("llm_chat_session=");
    expect(login.headers["set-cookie"]).not.toContain("Secure");
    expect(login.headers["set-cookie"]).not.toContain("__Host-");
    for (let index = 0; index < 6; index++) {
      const failed = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "wrong-password" },
        headers: { "x-forwarded-for": `192.0.2.${index + 2}` } });
      expect(failed.statusCode).toBe(401);
    }
    const limited = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: "wrong-password" },
      headers: { "x-forwarded-for": "198.51.100.1" } });
    expect(limited.statusCode).toBe(429);
  });

  it("rejects deleting a family with an active image job in a hidden branch", async () => {
    const app = await testApp();
    const store = app.store;
    const { model, connection } = seedStoreModel(store);
    const imageModel = store.updateModel(model.id, { imageProtocol: "openai-images", capabilities: { ...model.capabilities, imageOutput: true } })!;
    const root = store.createConversation({ systemPrompt: "" });
    const child = store.forkConversation(root.id, { mode: "continue", throughMessageId: null }).conversation;
    const job = store.createImageGenerationJob({ conversationId: child.id,
      assistantMessageId: store.createImageAssistantMessage(child.id), model: imageModel,
      connection: store.getConnection(connection.id)!, request: {
        modelId: model.id, prompt: "beach", operation: "generate", referenceAssetIds: [], count: 1
      } });
    const blocked = await app.inject({ method: "DELETE", url: `/api/conversations/${root.id}` });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error.code).toBe("conversation_image_tasks_active");
    expect(store.getConversation(root.id)).toBeDefined();
    expect(store.getImageGenerationJob(job.id)?.status).toBe("queued");
    store.updateImageGenerationJob(job.id, { status: "cancelled", completedAt: Date.now() });
    expect((await app.inject({ method: "DELETE", url: `/api/conversations/${root.id}` })).statusCode).toBe(204);
    expect(store.getConversation(child.id)).toBeUndefined();
    expect(store.getImageGenerationJob(job.id)).toBeUndefined();
  });

  it("serves independent image workspace models, sessions and timeline versions", async () => {
    const app = await testApp();
    vi.spyOn(ImageGenerationManager.prototype, "start").mockImplementation(() => {});
    const { model } = seedStoreModel(app.store);
    const imageModel = app.store.updateModel(model.id, {
      imageProtocol: "openai-images",
      capabilities: { ...model.capabilities, imageOutput: true, imageEdit: true, imageMultiple: true }
    })!;
    const catalog = await app.inject({ method: "GET", url: "/api/image-models" });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json()).toEqual([expect.objectContaining({
      id: imageModel.id,
      capabilities: expect.objectContaining({ operations: ["generate", "edit"], maxReferenceImages: 4 })
    })]);

    const created = await app.inject({ method: "POST", url: "/api/image-sessions", payload: {
      title: "Launch art", draft: { modelId: imageModel.id, prompt: "moon base" }
    } });
    expect(created.statusCode, created.body).toBe(201);
    const sessionId = created.json().id as string;
    expect((await app.inject({ method: "GET", url: "/api/image-sessions" })).json()).toEqual([
      expect.objectContaining({ id: sessionId, title: "Launch art", nodeCount: 0 })
    ]);
    const updated = await app.inject({ method: "PATCH", url: `/api/image-sessions/${sessionId}`, payload: {
      title: "Moon studies", draft: { count: 2 }
    } });
    expect(updated.json()).toMatchObject({ title: "Moon studies", draft: { prompt: "moon base", count: 2 } });

    const upload = await app.inject({ method: "POST", url: "/api/images", payload: {
      fileName: "reference.png", dataBase64: "iVBORw0KGgo="
    } });
    const assetId = upload.json().id as string;
    const attached = await app.inject({ method: "POST", url: `/api/image-sessions/${sessionId}/assets`, payload: { assetIds: [assetId] } });
    expect(attached.json().assets).toEqual([expect.objectContaining({ id: assetId })]);

    const generated = await app.inject({ method: "POST", url: `/api/image-sessions/${sessionId}/nodes`, payload: {
      modelId: imageModel.id, prompt: "moon base", operation: "edit", referenceAssetIds: [assetId], count: 1
    } });
    expect(generated.statusCode, generated.body).toBe(202);
    const first = generated.json();
    expect(first).toMatchObject({ imageSessionId: sessionId, conversationId: null, status: "queued" });
    expect((await app.inject({ method: "DELETE", url: `/api/image-sessions/${sessionId}` })).json().error.code).toBe("image_generation_active");
    expect((await app.inject({ method: "DELETE", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}` })).json().error.code).toBe("image_generation_active");
    expect((await app.inject({ method: "DELETE", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}/versions/${first.id}` })).json().error.code).toBe("image_generation_active");

    expect((await app.inject({ method: "POST", url: `/api/image-generations/${first.id}/cancel`, payload: {} })).json().status).toBe("cancelled");
    const retried = await app.inject({ method: "POST", url: `/api/image-generations/${first.id}/retry`, payload: {} });
    expect(retried.statusCode).toBe(202);
    const second = retried.json();
    expect(second.imageNodeId).toBe(first.imageNodeId);
    await app.inject({ method: "POST", url: `/api/image-generations/${second.id}/cancel`, payload: {} });
    const rerun = await app.inject({
      method: "POST", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}/versions`, payload: { jobId: first.id }
    });
    expect(rerun.statusCode).toBe(202);
    const third = rerun.json();
    await app.inject({ method: "POST", url: `/api/image-generations/${third.id}/cancel`, payload: {} });
    // Editing the prompt adds a version on the same node; dropping every reference turns it back into generation.
    const edited = await app.inject({
      method: "POST", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}/versions`,
      payload: { jobId: first.id, prompt: "moon base at dawn", referenceAssetIds: [] }
    });
    expect(edited.statusCode, edited.body).toBe(202);
    expect(edited.json()).toMatchObject({ imageNodeId: first.imageNodeId, prompt: "moon base at dawn" });
    expect(app.store.getImageGenerationInput(edited.json().id)).toMatchObject({ prompt: "moon base at dawn", operation: "generate", referenceAssetIds: [], count: 1 });
    await app.inject({ method: "POST", url: `/api/image-generations/${edited.json().id}/cancel`, payload: {} });
    expect((await app.inject({
      method: "POST", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}/versions`,
      payload: { jobId: first.id, referenceAssetIds: [crypto.randomUUID()] }
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: "PATCH", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}`, payload: { selectedJobId: first.id }
    })).json().selectedJobId).toBe(first.id);
    expect((await app.inject({
      method: "DELETE", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}/versions/${third.id}`
    })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/image-sessions/${sessionId}/nodes/${first.imageNodeId}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/image-sessions/${sessionId}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/image-sessions/${sessionId}` })).statusCode).toBe(404);
  });

  it("rejects retired global generation settings and saves Agent-owned prompts", async () => {
    const app = await testApp();
    const settings = (await app.inject({ method: "GET", url: "/api/settings" })).json();
    for (const field of ["defaultModelId", "defaultContextPolicy", "reasoningEffort", "defaultSystemPrompt"]) {
      expect(settings).not.toHaveProperty(field);
      const response = await app.inject({ method: "PATCH", url: "/api/settings", payload: { [field]: "old value" } });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain("生成配置已移至 Agent");
    }
    const agent = app.store.getAgent(settings.defaultAgentId)!;
    const response = await app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, payload: {
      execution: { ...agent.execution, baseSystemPrompt: "Agent rules" }
    } });
    expect(response.statusCode).toBe(200);
    expect(response.json().execution.baseSystemPrompt).toBe("Agent rules");
    const { baseSystemPrompt: _base, ...legacyExecution } = agent.execution;
    const legacyUpdate = await app.inject({ method: "PATCH", url: `/api/agents/${agent.id}`, payload: { execution: legacyExecution } });
    expect(legacyUpdate.json().execution.baseSystemPrompt).toBe("Agent rules");
  });

  it("persists pre-send model selections and applies them when creating a conversation", async () => {
    const app = await testApp(); const model = await createApiModel(app);
    const id = app.store.getSettings().defaultAgentId;
    const agent = app.store.getAgent(id)!;
    app.store.updateAgent(id, { execution: { ...agent.execution, modelId: null } });
    const selection = await app.inject({ method: "PATCH", url: `/api/agents/${id}/model-selection`, payload: { modelId: model.id } });
    expect(selection.statusCode).toBe(200);
    expect(selection.json()).toMatchObject({ lastSelectedModelId: model.id, execution: { modelId: null } });
    const bootstrap = (await app.inject({ method: "GET", url: "/api/bootstrap" })).json();
    expect(bootstrap.agents.find((item: { id: string }) => item.id === id).lastSelectedModelId).toBe(model.id);
    const created = await app.inject({ method: "POST", url: "/api/conversations", payload: { agentId: id } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ modelId: model.id, executionOverrides: { modelId: model.id } });
    const patch = await app.inject({ method: "PATCH", url: `/api/conversations/${created.json().id}`, payload: { modelId: model.id } });
    expect(patch.statusCode).toBe(200);
    expect((await app.inject({ method: "PATCH", url: `/api/agents/${id}/model-selection`, payload: { modelId: "invalid" } })).statusCode).toBe(400);
  });

  it("searches active message text and empty conversation titles, escapes wildcards and rejects oversized queries", async () => {
    const app = await testApp(); const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "正文 needle 100%", modelId: model.id, contextPolicy: "full" });
    app.store.finishGeneration(started.generation.generationId, "completed", {});
    app.store.updateConversation(started.conversation.id, { title: "正文命中" });
    const title = app.store.createConversation({ title: "needle title", systemPrompt: "" });
    const response = (await app.inject({ method: "GET", url: "/api/conversations/search?query=needle" })).json();
    expect(response.map((item: { conversationId: string }) => item.conversationId)).toEqual([title.id, started.conversation.id]);
    expect(response[1].snippet).toContain("needle");
    expect((await app.inject({ method: "GET", url: "/api/conversations/search?query=%25" })).json()).toHaveLength(1);
    app.store.sqlite.prepare("UPDATE messages SET history_active = 0 WHERE conversation_id = ?").run(started.conversation.id);
    expect((await app.inject({ method: "GET", url: "/api/conversations/search?query=needle" })).json()).toHaveLength(1);
    expect((await app.inject({ method: "GET", url: `/api/conversations/search?query=${"x".repeat(201)}` })).statusCode).toBe(400);
  });

  it("retires history mutations without cancelling work, and exposes paused queues independently", async () => {
    const app = await testApp(); const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "original", modelId: model.id, contextPolicy: "full" });
    const id = started.conversation.id;
    app.store.setGenerationWaitingApproval(started.generation.generationId);
    app.store.sqlite.prepare("UPDATE conversations SET queue_paused = 1 WHERE id = ?").run(id);
    const item = app.store.enqueueMessage(id, "waiting", [], "steer");
    const original = app.store.listMessages(id);
    for (const action of ["undo", "redo", "rewind"]) {
      const response = await app.inject({ method: "POST", url: `/api/conversations/${id}/history`, payload: { action, revision: 0 } });
      expect(response.statusCode).toBe(410);
      expect(response.json().error.code).toBe("history_retired");
    }
    expect(app.store.listMessages(id)).toEqual(original);
    expect(app.store.getGeneration(started.generation.generationId)?.status).toBe("waiting-approval");
    expect((await app.inject({ method: "GET", url: `/api/conversations/${id}/queue` })).json()).toMatchObject({ paused: true, items: [{ id: item.id, mode: "steer" }] });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${id}/history` })).json()).toEqual({
      revision: 0, canUndo: false, canRedo: false, records: [], queuePaused: true
    });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${id}/queued-messages` })).json()).toHaveLength(1);
    await app.inject({ method: "POST", url: `/api/conversations/${id}/queue/resume` });
    expect((await app.inject({ method: "GET", url: `/api/conversations/${id}/queue` })).json()).toMatchObject({ paused: false, items: [{ id: item.id }] });
    expect((await app.inject({ method: "GET", url: "/api/conversations/missing/queue" })).statusCode).toBe(404);
  });

  it("steers queued messages to the next tool return through the API", async () => {
    const app = await testApp(); const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "original", modelId: model.id, contextPolicy: "full" });
    const id = started.conversation.id;
    app.store.setGenerationWaitingApproval(started.generation.generationId);
    const first = app.store.enqueueMessage(id, "one", []);
    app.store.enqueueMessage(id, "two", []);
    app.store.enqueueMessage(id, "three", []);
    const steer = (scope: unknown, conversationId = id) => app.inject({ method: "POST", url: `/api/conversations/${conversationId}/queue/steer`, payload: { scope } });
    expect((await steer("first")).json()).toMatchObject({ paused: false, items: [{ id: first.id, mode: "steer" }, { text: "two", mode: "queue" }, { text: "three" }] });
    expect((await steer("all")).json()).toEqual({ paused: false, items: [expect.objectContaining({ id: first.id, text: "one\n\ntwo\n\nthree", mode: "steer" })] });
    expect((await steer("everything")).statusCode).toBe(400);
    expect((await steer("all", "missing")).statusCode).toBe(404);
  });

  it("persists queued attachments and supports scoped deletion while a generation is waiting", async () => {
    const app = await testApp();
    const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "first", modelId: model.id, contextPolicy: "full" });
    app.store.setGenerationWaitingApproval(started.generation.generationId);
    const path = `/api/conversations/${started.conversation.id}/queued-messages`;
    const asset = app.store.createFileAsset({ sha256: "a".repeat(64), fileName: "a.txt", mimeType: "text/plain", kind: "file", byteSize: 1, storageKey: "test" });
    const a = await app.inject({ method: "POST", url: path, payload: { text: "", assetIds: [asset.id] } });
    expect(a.statusCode).toBe(202);
    expect(a.json()).toMatchObject({ status: "pending", attachments: [{ id: asset.id }] });
    const b = await app.inject({ method: "POST", url: path, payload: { text: "b" } });
    expect((await app.inject({ method: "POST", url: path, payload: { text: "" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/conversations/${started.conversation.id}/messages`, payload: { text: "bypass" } })).json())
      .toMatchObject({ error: { code: "conversation_busy" } });
    expect((await app.inject({ method: "DELETE", url: `${path}/${b.json().id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: path })).json()).toHaveLength(1);
    expect((await app.inject({ method: "DELETE", url: path })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: path })).json()).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/conversations/missing/queued-messages" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/generations/${started.generation.generationId}/cancel` })).json()).toEqual({ ok: true, status: "stopped" });
  });

  it("dispatches text-only queued and steered messages on text-only models while still rejecting queued images without vision support", async () => {
    const app = await testApp();
    const { model } = seedStoreModel(app.store);
    app.store.updateModel(model.id, { contextWindow: 65536 });
    expect(model.capabilities.imageInput).toBe(false);
    let callCount = 0;
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        if (init?.signal?.aborted) return Promise.reject(init.signal.reason ?? new Error("Aborted"));
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("Aborted")), { once: true });
        });
      }
      return Promise.resolve(sse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]));
    });
    vi.stubGlobal("fetch", fetchImpl);

    const started = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: { agentId: app.store.getSettings().defaultAgentId, text: "first" }
    });
    expect(started.statusCode).toBe(202);
    const { conversation, generation } = started.json();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    const queued = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/queued-messages`,
      payload: { text: "queued text" }
    });
    expect(queued.statusCode).toBe(202);
    const steered = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/queued-messages`,
      payload: { text: "steered text", mode: "steer" }
    });
    expect(steered.statusCode).toBe(202);

    const cancelled = await app.inject({ method: "POST", url: `/api/generations/${generation.generationId}/cancel`, payload: {} });
    expect(cancelled.statusCode).toBe(200);
    await vi.waitFor(async () => {
      const queueState = (await app.inject({ method: "GET", url: `/api/conversations/${conversation.id}/queue` })).json();
      expect(queueState.items).toEqual([]);
      const messages = app.store.listMessages(conversation.id);
      expect(messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual(["first", "steered text", "queued text"]);
      const generations = messages.filter((m) => m.role === "assistant" && m.generations.length > 0).map((m) => m.generations[0]);
      expect(generations).toMatchObject([{ status: "stopped" }, { status: "completed" }, { status: "completed" }]);
    });

    const uploaded = await app.inject({
      method: "POST",
      url: "/api/images",
      payload: {
        fileName: "pixel.png",
        dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      }
    });
    expect(uploaded.statusCode).toBe(201);
    const queuedImage = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/queued-messages`,
      payload: { text: "", assetIds: [uploaded.json().id] }
    });
    expect(queuedImage.statusCode).toBe(202);
    await vi.waitFor(async () => {
      const queueState = (await app.inject({ method: "GET", url: `/api/conversations/${conversation.id}/queue` })).json();
      expect(queueState.items).toMatchObject([{
        status: "failed",
        error: expect.stringContaining("备用识图模型"),
        errorI18n: { key: "error.this_model_does_not_support_images_configure_a_fallback_vision_model_for" }
      }]);
    });
  });

  it("serves immutable image assets through SHA-256 cache URLs", async () => {
    const app = await testApp();
    const dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const uploaded = await app.inject({
      method: "POST",
      url: "/api/images",
      payload: { fileName: "pixel.png", dataBase64 }
    });
    expect(uploaded.statusCode).toBe(201);
    const asset = uploaded.json();
    expect(asset.url).toBe(`/api/images/${asset.id}?v=${asset.sha256}`);
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);

    const first = await app.inject({ method: "GET", url: asset.url });
    expect(first.statusCode).toBe(200);
    expect(first.headers["content-type"]).toContain("image/png");
    expect(first.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(first.headers.vary).toContain("origin");
    expect(first.headers.etag).toBe(`"${asset.sha256}"`);
    expect(first.rawPayload.equals(Buffer.from(dataBase64, "base64"))).toBe(true);

    const canonical = await app.inject({ method: "GET", url: `/api/images/${asset.id}?v=wrong` });
    expect(canonical.statusCode).toBe(307);
    expect(canonical.headers.location).toBe(asset.url);
    expect(canonical.headers["cache-control"]).toBe("no-store");

    const cached = await app.inject({
      method: "GET",
      url: asset.url,
      headers: { "if-none-match": first.headers.etag! }
    });
    expect(cached.statusCode).toBe(304);
    expect(cached.headers["cache-control"]).toBe("private, max-age=31536000, immutable");

    const privateProxy = await app.inject({
      method: "GET",
      url: "/api/image-proxy?url=http%3A%2F%2F127.0.0.1%2Fsecret.png"
    });
    expect(privateProxy.statusCode).toBe(400);
    expect(privateProxy.json()).toMatchObject({ error: { code: "image_proxy_private_address" } });
  });

  it("uploads resumable files through authenticated stream routes and serves HEAD and suffix ranges", async () => {
    const app = await testApp();
    const bytes = Buffer.from("0123456789");
    const input = { id: randomUUID(), fileName: "报告.html", mimeType: "text/html", byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const created = await app.inject({ method: "POST", url: "/api/file-uploads", payload: input });
    expect(created.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url: `/api/file-uploads/${input.id}` })).headers["cache-control"]).toBe("no-store");
    const put = (offset: number, payload: Buffer) => app.inject({ method: "PATCH", url: `/api/file-uploads/${input.id}?offset=${offset}`, headers: { "content-type": "application/octet-stream" }, payload });
    expect((await put(0, bytes.subarray(0, 4))).json()).toMatchObject({ offset: 4 });
    expect((await put(0, bytes)).statusCode).toBe(409);
    expect((await put(4, bytes.subarray(4))).json()).toMatchObject({ offset: 10 });
    // Small files are verified inline, so completion answers with the finished asset instead of 202.
    const completed = await app.inject({ method: "POST", url: `/api/file-uploads/${input.id}/complete` });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ state: "completed" });
    const asset: import("@llm-chat/contracts").FileAssetDto = completed.json().asset;
    expect((await app.inject({ method: "GET", url: `/api/file-uploads/${input.id}` })).json()).toMatchObject({ state: "completed", asset: { id: asset.id } });
    const head = await app.inject({ method: "HEAD", url: asset!.url });
    expect(head.statusCode).toBe(200); expect(head.body).toBe(""); expect(head.headers["content-length"]).toBe("10");
    const suffix = await app.inject({ method: "GET", url: asset!.url, headers: { range: "bytes=-3", "accept-encoding": "gzip" } });
    expect(suffix.statusCode).toBe(206); expect(suffix.body).toBe("789"); expect(suffix.headers["content-encoding"]).toBeUndefined();
    const headRange = await app.inject({ method: "HEAD", url: asset!.url, headers: { range: "bytes=1-3" } });
    expect(headRange.statusCode).toBe(206); expect(headRange.body).toBe(""); expect(headRange.headers["content-length"]).toBe("3");
    expect((await app.inject({ method: "POST", url: `/api/file-uploads/${input.id}/complete` })).json()).toMatchObject({ asset: { id: input.id } });
    expect((await app.inject({ method: "DELETE", url: `/api/file-uploads/${input.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: `/api/file-uploads/${input.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "PATCH", url: "/api/file-uploads/bad?offset=-1", payload: {} })).statusCode).toBe(400);
    const badBody = await app.inject({ method: "PATCH", url: `/api/file-uploads/${randomUUID()}?offset=0`, payload: {} });
    expect(badBody.statusCode).toBe(400);
    const unauthenticated = await app.inject({ method: "PATCH", url: `/api/file-uploads/${randomUUID()}?offset=0`, headers: { cookie: "", "content-type": "application/octet-stream" }, payload: bytes });
    expect(unauthenticated.statusCode).toBe(401);
    const forbidden = await app.inject({ method: "POST", url: "/api/file-uploads", headers: { "sec-fetch-site": "cross-site" }, payload: input });
    expect(forbidden.statusCode).toBe(403);
    const big = { ...input, id: randomUUID(), byteSize: 8 * 1024 ** 2 };
    expect((await app.inject({ method: "POST", url: "/api/file-uploads", payload: big })).statusCode).toBe(201);
    const oversized = await app.inject({ method: "PATCH", url: `/api/file-uploads/${big.id}?offset=0`, headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(4 * 1024 ** 2 + 1) });
    expect(oversized.statusCode).toBe(413);
  });

  it.each([false, true])("completes JSON upload requests over real HTTP (chunked: %s)", async (chunked) => {
    const app = await testApp();
    const origin = await app.listen();
    const bytes = Buffer.from("complete through a proxy");
    const createUpload = async () => {
      const input = { id: randomUUID(), fileName: "proxy.txt", mimeType: "text/plain", byteSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      expect((await app.inject({ method: "POST", url: "/api/file-uploads", payload: input })).statusCode).toBe(201);
      expect((await app.inject({ method: "PATCH", url: `/api/file-uploads/${input.id}?offset=0`, headers: { "content-type": "application/octet-stream" }, payload: bytes })).statusCode).toBe(200);
      return input;
    };
    const complete = (id: string, options: { body?: string; contentType?: string } = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(`${origin}/api/file-uploads/${id}/complete`, {
        method: "POST", headers: {
          cookie: app.cookie, "x-llm-chat-request": "1",
          ...(options.contentType !== undefined ? { "content-type": options.contentType } : {}),
          ...(chunked ? { "transfer-encoding": "chunked" } : { "content-length": String(Buffer.byteLength(options.body ?? "")) })
        }
      }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode!, body: text }));
      });
      request.on("error", reject);
      request.setTimeout(5_000, () => request.destroy(new Error("Completion request timed out")));
      request.end(options.body);
    });
    const first = await createUpload();
    const nonEmptyWithoutType = await complete(first.id, { body: "raw" });
    expect(nonEmptyWithoutType.status).toBe(415);
    expect(JSON.parse(nonEmptyWithoutType.body)).toMatchObject({ error: { code: "unsupported_media_type", i18n: { key: "error.validation" } } });
    const unsupportedType = await complete(first.id, { body: "{}", contentType: "application/xml" });
    expect(unsupportedType.status).toBe(415);
    expect(JSON.parse(unsupportedType.body)).toMatchObject({ error: { code: "unsupported_media_type", i18n: { key: "error.validation" } } });
    expect((await app.inject({ method: "GET", url: `/api/file-uploads/${first.id}` })).json()).toMatchObject({ state: "uploading", offset: bytes.length });

    if (chunked) {
      const emptyChunked = await complete(first.id);
      expect(emptyChunked.status).toBe(200);
      expect(JSON.parse(emptyChunked.body)).toMatchObject({ state: "completed", asset: { id: first.id } });
    }
    const second = chunked ? await createUpload() : first;
    const completed = await complete(second.id, { body: "{}", contentType: "application/json" });
    expect(completed.status).toBe(200);
    expect(JSON.parse(completed.body)).toMatchObject({ state: "completed", asset: { id: second.id } });
    expect(await complete(second.id, { body: "{}", contentType: "application/json" })).toEqual(completed);
  });

  it("handles bodyless chunked POST/DELETE requests and malformed JSON over real HTTP", async () => {
    const app = await testApp();
    const origin = await app.listen();
    const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "hello", modelId: model.id, contextPolicy: "full" });
    const id = started.conversation.id;
    app.store.setGenerationWaitingApproval(started.generation.generationId);
    const memory = app.store.createMemory("remember");
    const sendChunked = (method: "POST" | "DELETE", path: string, options: { body?: string; contentType?: string } = {}) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = httpRequest(`${origin}${path}`, {
          method,
          headers: {
            cookie: app.cookie,
            "x-llm-chat-request": "1",
            "transfer-encoding": "chunked",
            ...(options.contentType !== undefined ? { "content-type": options.contentType } : {})
          }
        }, (response) => {
          let text = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => { text += chunk; });
          response.on("error", reject);
          response.on("end", () => resolve({ status: response.statusCode!, body: text }));
        });
        request.on("error", reject);
        request.setTimeout(5_000, () => request.destroy(new Error("Chunked request timed out")));
        request.end(options.body);
      });

    const steerEnqueued = await sendChunked("POST", `/api/conversations/${id}/queued-messages`, {
      contentType: "application/json",
      body: JSON.stringify({ text: "one", assetIds: [], mode: "steer" })
    });
    expect(steerEnqueued.status).toBe(202);
    expect(JSON.parse(steerEnqueued.body)).toMatchObject({ text: "one", mode: "steer" });

    const queued = await sendChunked("POST", `/api/conversations/${id}/queued-messages`, {
      contentType: "application/json",
      body: JSON.stringify({ text: "two", assetIds: [] })
    });
    expect(queued.status).toBe(202);

    const steered = await sendChunked("POST", `/api/conversations/${id}/queue/steer`, {
      contentType: "application/json",
      body: JSON.stringify({ scope: "all" })
    });
    expect(steered.status).toBe(200);
    expect(JSON.parse(steered.body)).toMatchObject({ paused: false, items: [{ text: "one\n\ntwo", mode: "steer" }] });

    const extra = await sendChunked("POST", `/api/conversations/${id}/queued-messages`, {
      contentType: "application/json",
      body: JSON.stringify({ text: "three", assetIds: [] })
    });
    expect(extra.status).toBe(202);
    const extraId = JSON.parse(extra.body).id as string;

    expect((await sendChunked("DELETE", `/api/conversations/${id}/queued-messages/${extraId}`)).status).toBe(204);
    expect((await sendChunked("DELETE", `/api/conversations/${id}/queued-messages`)).status).toBe(204);
    expect(app.store.listQueuedMessages(id)).toEqual([]);

    const cancelled = await sendChunked("POST", `/api/generations/${started.generation.generationId}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(JSON.parse(cancelled.body)).toEqual({ ok: true, status: "stopped" });

    expect((await sendChunked("DELETE", `/api/memories/${memory.id}`)).status).toBe(204);
    expect(app.store.listMemories()).toEqual([]);

    const invalidJson = await sendChunked("POST", `/api/conversations/${id}/queue/steer`, { contentType: "application/json", body: "{bad" });
    expect(invalidJson.status).toBe(400);
    expect(JSON.parse(invalidJson.body)).toMatchObject({ error: { code: "validation_error", i18n: { key: "error.validation" } } });

    const emptyJson = await sendChunked("POST", `/api/conversations/${id}/queue/steer`, { contentType: "application/json", body: "" });
    expect(emptyJson.status).toBe(400);
    expect(JSON.parse(emptyJson.body)).toMatchObject({ error: { code: "validation_error", i18n: { key: "error.validation" } } });
  });

  it("uploads arbitrary files and serves immutable, ranged downloads without trusting their MIME type", async () => {
    const app = await testApp();
    const bytes = Buffer.from("0123456789", "utf8");
    const uploaded = await app.inject({
      method: "POST",
      url: "/api/files",
      headers: {
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("report.html"),
        "x-file-type": "text/html"
      },
      payload: bytes
    });
    expect(uploaded.statusCode).toBe(201);
    const asset = uploaded.json();
    expect(asset).toMatchObject({ fileName: "report.html", mimeType: "text/html", kind: "file", byteSize: 10 });
    expect(asset.url).toBe(`/api/files/${asset.id}?v=${asset.sha256}`);

    const complete = await app.inject({ method: "GET", url: asset.url });
    expect(complete.statusCode).toBe(200);
    expect(complete.headers["content-type"]).toContain("application/octet-stream");
    expect(complete.headers["content-disposition"]).toBe("attachment; filename*=UTF-8''report.html");
    expect(complete.headers["x-content-type-options"]).toBe("nosniff");
    expect(complete.headers["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(complete.rawPayload.equals(bytes)).toBe(true);

    const range = await app.inject({ method: "GET", url: asset.url, headers: { range: "bytes=2-5" } });
    expect(range.statusCode).toBe(206);
    expect(range.headers["content-range"]).toBe("bytes 2-5/10");
    expect(range.body).toBe("2345");
    const invalid = await app.inject({ method: "GET", url: asset.url, headers: { range: "bytes=99-100" } });
    expect(invalid.statusCode).toBe(416);
    expect(invalid.headers["content-range"]).toBe("bytes */10");
  });

  it("protects password APIs with request-source and session checks without a configured public origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-chat-auth-api-"));
    dirs.push(dir);
    let initialPassword = "";
    const app = await buildApp({
      dataFile: join(dir, "test.sqlite"), logger: false, webRoot: testWebRoot(dir),
      authAnnounce: (message) => { initialPassword = message.match(/\d{8}/)?.[0] ?? ""; },
      skillDiscoveryRoot: join(dir, "agent-skills")
    });
    apps.push(app);

    const health = await app.inject({ method: "GET", url: "/api/health" });
    expect(health.statusCode).toBe(200);
    expect(health.headers["cache-control"]).toBe("no-store");
    const protectedRoute = await app.inject({ method: "GET", url: "/api/bootstrap" });
    expect(protectedRoute.statusCode).toBe(401);
    expect(protectedRoute.json()).toMatchObject({ error: { code: "authentication_required" } });
    expect(initialPassword).toMatch(/^\d{8}$/);
    const missingSource = await app.inject({ method: "POST", url: "/api/auth/login", payload: { password: initialPassword } });
    expect(missingSource.statusCode).toBe(403);
    expect(missingSource.json()).toMatchObject({ error: { code: "request_header_required" } });
    const crossSite = await app.inject({
      method: "POST", url: "/api/conversations", payload: {},
      headers: {
        "x-llm-chat-request": "1",
        "sec-fetch-site": "cross-site",
        origin: "https://attacker.example"
      }
    });
    expect(crossSite.statusCode).toBe(403);
    expect(crossSite.json()).toMatchObject({ error: { code: "cross_site_request_rejected" } });
    const missingOrigin = await app.inject({
      method: "POST", url: "/api/auth/login", payload: { password: initialPassword },
      headers: { "x-llm-chat-request": "1", "sec-fetch-site": "cross-site" }
    });
    expect(missingOrigin.statusCode).toBe(403);
    expect(missingOrigin.json()).toMatchObject({ error: { code: "cross_site_request_rejected" } });
    const wrong = await app.inject({
      method: "POST", url: "/api/auth/login", payload: { password: "00000000" },
      headers: { "x-llm-chat-request": "1", "sec-fetch-site": "same-origin", origin: "http://localhost:3000" }
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toMatchObject({ error: { code: "password_invalid" } });
    const login = await app.inject({
      method: "POST", url: "/api/auth/login", payload: { password: initialPassword },
      headers: { "x-llm-chat-request": "1", "sec-fetch-site": "same-origin", origin: "http://127.0.0.1:3000" }
    });
    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toContain("llm_chat_session=");
    expect(login.headers["set-cookie"]).not.toContain("Secure");
    const setCookie = login.headers["set-cookie"]!;
    const cookie = (Array.isArray(setCookie) ? setCookie[0]! : setCookie).split(";", 1)[0]!;
    const authenticated = await app.inject({ method: "GET", url: "/api/bootstrap", headers: { cookie } });
    expect(authenticated.statusCode).toBe(200);
    const tooShort = await app.inject({
      method: "PUT", url: "/api/auth/password", payload: { password: "short" },
      headers: { cookie, "x-llm-chat-request": "1", origin: "http://chat.internal" }
    });
    expect(tooShort.statusCode).toBe(400);
    const changed = await app.inject({
      method: "PUT", url: "/api/auth/password", payload: { password: "new-password-123" },
      headers: { cookie, "x-llm-chat-request": "1", origin: "http://chat.internal" }
    });
    expect(changed.statusCode).toBe(200);
    const changedSetCookie = changed.headers["set-cookie"]!;
    const changedCookie = (Array.isArray(changedSetCookie) ? changedSetCookie[0]! : changedSetCookie).split(";", 1)[0]!;
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/bootstrap", headers: { cookie: changedCookie } })).statusCode).toBe(200);
  });

  it("never returns API key values from connection endpoints", async () => {
    const app = await testApp();
    const created = await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Private", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "secret-value", secretHeaders: { "X-Key": "header-value" }
    } });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain("secret-value");
    expect(created.body).not.toContain("header-value");
    const listed = await app.inject({ method: "GET", url: "/api/connections" });
    expect(listed.body).not.toContain("secret-value");
    await app.close();
  });

  it("fetches configured connection balances with cache, refresh, and sanitized errors", async () => {
    const app = await testApp();
    const missing = await app.inject({ method: "GET", url: "/api/connections/missing/balance" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "connection_not_found" } });

    const created = (await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Balance", protocol: "openai-chat", baseUrl: "https://provider.test/v1",
      apiKey: "route-secret", secretHeaders: { "X-Secret": "header-secret" }
    } })).json();
    const disabled = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance` });
    expect(disabled.statusCode).toBe(400);
    expect(disabled.json()).toMatchObject({ error: { code: "balance_disabled" } });

    const configured = await app.inject({
      method: "PATCH",
      url: `/api/connections/${created.id}`,
      payload: {
        balanceConfig: { enabled: true, apiPath: "/account/balance", resultExpression: "data.cents / 100" }
      }
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.body).not.toContain("route-secret");
    let cents = 1250;
    const fetchMock = vi.fn(async () => Response.json({ data: { cents } }));
    vi.stubGlobal("fetch", fetchMock);

    const first = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance` });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ connectionId: created.id, value: 12.5, cached: false, fetchedAt: expect.any(Number) });
    cents = 2000;
    const cached = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance` });
    expect(cached.json()).toMatchObject({ value: 12.5, cached: true });
    const refreshed = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance?refresh=true` });
    expect(refreshed.json()).toMatchObject({ value: 20, cached: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await app.inject({
      method: "PATCH", url: `/api/connections/${created.id}`,
      payload: { balanceConfig: { enabled: true, apiPath: "/account/balance", resultExpression: "data.missing" } }
    });
    const invalid = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance` });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json()).toMatchObject({ error: { code: "balance_invalid_result" } });

    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ error: { message: "route-secret header-secret" } }), { status: 401 }
    )));
    await app.inject({
      method: "PATCH", url: `/api/connections/${created.id}`,
      payload: { balanceConfig: { enabled: true, apiPath: "/account/failed", resultExpression: "data.cents" } }
    });
    const upstream = await app.inject({ method: "GET", url: `/api/connections/${created.id}/balance` });
    expect(upstream.statusCode).toBe(502);
    expect(upstream.json()).toMatchObject({ error: { code: "balance_upstream_error" } });
    expect(upstream.body).not.toContain("route-secret");
    expect(upstream.body).not.toContain("header-secret");
  });

  it("runs a generation in the background and persists the final snapshot", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { choices: [{ delta: { reasoning_content: "思考" } }] },
      { choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }
    ])));
    const app = await testApp();
    const connection = (await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "key", secretHeaders: {}
    } })).json();
    const settings: ModelSettings = {
      common: { maxOutputTokens: 128, stopSequences: [] },
      protocol: { reasoningEffort: "high", verbosity: "low" }
    };
    const modelInput: ModelInput = {
      connectionId: connection.id,
      modelKey: "mock",
      reasoningEffortsOverride: ["low", "medium", "high", "xhigh", "max"],
      displayName: "Mock",
      contextWindow: 65536,
      maxOutputTokens: 128,
      capabilities: { imageInput: false, tools: true, temperature: true, topP: true, reasoning: true, reasoningSummary: false, adaptiveThinking: false, manualThinking: false },
      defaultSettings: settings,
      enabled: true
    };
    const model = (await app.inject({ method: "POST", url: "/api/models", payload: modelInput })).json();
    const defaultAgentId = (await app.inject({ method: "GET", url: "/api/settings" })).json().defaultAgentId;
    const defaultAgent = (await app.inject({ method: "GET", url: `/api/agents/${defaultAgentId}` })).json();
    await app.inject({ method: "PATCH", url: `/api/agents/${defaultAgentId}`, payload: {
      execution: { ...defaultAgent.execution, modelId: model.id, baseSystemPrompt: "系统提示", reasoningEffort: "low" }
    } });
    const startResponse = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: agentStartPayload(app, model.id, { text: "你好", contextPolicy: "summarize", reasoningEffort: "low" })
    });
    expect(startResponse.statusCode).toBe(202);
    const started = startResponse.json();
    const conversation = started.conversation;
    expect(conversation).toMatchObject({
      title: "你好",
      modelId: model.id,
      systemPrompt: "",
      contextPolicy: "summarize"
    });
    const generation = await waitForGeneration(app, started.generation.generationId);
    expect(generation).toMatchObject({ status: "completed", usage: { totalTokens: 6 } });
    // Effective settings carry the request effort and no legacy reasoning knobs.
    expect(providerReasoningEffort(generation.settings)).toBe("low");
    expect(generation.settings.protocol.reasoningEffort).toBeUndefined();
    expect(generation.settings.protocol.verbosity).toBeUndefined();
    expect(generation.settings.common.maxOutputTokens).toBe(128);
    expect(generation.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "reasoning", content: "思考" }),
      expect.objectContaining({ type: "text", content: "完成" })
    ]));
    const messages = (await app.inject({ method: "GET", url: `/api/conversations/${conversation.id}/messages` })).json();
    expect(messages[0].generatedModel).toBeNull();
    expect(messages[2].generatedModel).toMatchObject({ modelId: model.id, displayName: "Mock" });
    await app.close();
  });

  it("does not create a conversation when start validation fails", async () => {
    const app = await testApp();
    const response = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: agentStartPayload(app, "00000000-0000-4000-8000-000000000000", { text: "你好" })
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "model_not_found" } });
    expect((await app.inject({ method: "GET", url: "/api/conversations" })).json()).toEqual([]);
    await app.close();
  });

  it("starts with provider default when a non-reasoning model inherits an effort", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }])));
    const app = await testApp();
    const connection = (await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "key", secretHeaders: {}
    } })).json();
    const model = (await app.inject({ method: "POST", url: "/api/models", payload: {
      connectionId: connection.id,
      modelKey: "plain",
      displayName: "Plain",
      contextWindow: 2048,
      maxOutputTokens: 128,
      capabilities: { tools: true, temperature: true, topP: true, reasoning: false, reasoningSummary: false, adaptiveThinking: false, manualThinking: false },
      defaultSettings: { common: { maxOutputTokens: 128, stopSequences: [] }, protocol: {} },
      enabled: true
    } })).json();
    const response = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: agentStartPayload(app, model.id, { text: "你好", reasoningEffort: "high" })
    });
    expect(response.statusCode).toBe(202);
    const settings = app.store.getGeneration(response.json().generation.generationId)!.settings;
    expect(settings.reasoningSelection).toEqual({ mode: "default" });
    expect(providerReasoningEffort(settings)).toBeNull();
    await app.close();
  });

  it("requires a conversation model before sending", async () => {
    const app = await testApp();
    const conversation = (await app.inject({ method: "POST", url: "/api/conversations", payload: {
      agentId: app.store.getSettings().defaultAgentId
    } })).json();
    const response = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/messages`,
      payload: { text: "你好" }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "conversation_model_required" } });
    await app.close();
  });

  it("uses conversation reasoning overrides for start, send, and retry", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { choices: [{ delta: { content: "好" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
    ])));
    const app = await testApp();
    const connection = (await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "key", secretHeaders: {}
    } })).json();
    const model = (await app.inject({ method: "POST", url: "/api/models", payload: {
      connectionId: connection.id,
      modelKey: "mock",
      reasoningEffortsOverride: ["low", "medium", "high", "xhigh", "max"],
      displayName: "Mock",
      contextWindow: 2048,
      maxOutputTokens: 128,
      capabilities: { tools: true, temperature: true, topP: true, reasoning: true, reasoningSummary: false, adaptiveThinking: false, manualThinking: false },
      defaultSettings: { common: { maxOutputTokens: 128, stopSequences: [] }, protocol: {} },
      enabled: true
    } })).json();
    await app.inject({ method: "PATCH", url: "/api/settings", payload: { reasoningEffort: "medium" } });
    const started = (await app.inject({
      method: "POST", url: "/api/conversations/start", payload: agentStartPayload(app, model.id, { text: "你好", reasoningEffort: "medium" })
    })).json();
    const conversationId = started.conversation.id as string;
    let generation = await waitForGeneration(app, started.generation.generationId);
    expect(providerReasoningEffort(generation.settings)).toBe("medium");

    await app.inject({ method: "PATCH", url: `/api/conversations/${conversationId}`, payload: {
      executionOverrides: { modelId: model.id, reasoningEffort: "xhigh" }
    } });
    const sendResponse = await app.inject({
      method: "POST", url: `/api/conversations/${conversationId}/messages`,
      payload: { text: "第二条" }
    });
    expect(sendResponse.statusCode).toBe(202);
    const message = sendResponse.json();
    generation = await waitForGeneration(app, message.generationId);
    expect(providerReasoningEffort(generation.settings)).toBe("xhigh");

    await app.inject({ method: "PATCH", url: `/api/conversations/${conversationId}`, payload: {
      executionOverrides: { modelId: model.id, reasoningEffort: "max" }
    } });
    const assistantMessageId = started.generation.assistantMessageId as string;
    const retriedResponse = await app.inject({
      method: "POST", url: `/api/messages/${assistantMessageId}/generations`,
      payload: {}
    });
    expect(retriedResponse.statusCode).toBe(202);
    const retried = retriedResponse.json();
    generation = await waitForGeneration(app, retried.generationId);
    expect(providerReasoningEffort(generation.settings)).toBe("max");
    await app.close();
  });

  it("creates immutable conversation forks and exposes sanitized context checkpoints", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sse([
      { choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }
    ])));
    const app = await testApp();
    const model = await createApiModel(app);
    const started = (await app.inject({
      method: "POST", url: "/api/conversations/start", payload: agentStartPayload(app, model.id, { text: "原问题", contextPolicy: "auto" })
    })).json();
    await waitForGeneration(app, started.generation.generationId);
    const sourceMessages = (await app.inject({
      method: "GET", url: `/api/conversations/${started.conversation.id}/messages`
    })).json();
    const sourceUser = sourceMessages.find((message: { role: string }) => message.role === "user");

    const editedResponse = await app.inject({
      method: "POST",
      url: `/api/conversations/${started.conversation.id}/forks`,
      payload: { mode: "edit", messageId: sourceUser.id, text: "修改后的问题" }
    });
    expect(editedResponse.statusCode).toBe(202);
    const edited = editedResponse.json();
    expect(edited.conversation.forkedFrom).toEqual({
      conversationId: started.conversation.id,
      messageId: sourceUser.id,
      messageOrdinal: sourceUser.ordinal,
      mode: "edit",
      greetingIndex: null,
      sourceGreetingIndex: null
    });
    expect(edited.generation).toMatchObject({ generationId: expect.any(String) });
    await waitForGeneration(app, edited.generation.generationId);
    const editedMessages = (await app.inject({
      method: "GET", url: `/api/conversations/${edited.conversation.id}/messages`
    })).json();
    expect(editedMessages.find((message: { role: string }) => message.role === "user"))
      .toMatchObject({ role: "user", text: "修改后的问题" });
    expect((await app.inject({
      method: "GET", url: `/api/conversations/${started.conversation.id}/messages`
    })).json().find((message: { role: string }) => message.role === "user")).toMatchObject({ text: "原问题" });

    app.store.saveSummary({
      conversationId: started.conversation.id,
      throughOrdinal: 2,
      fingerprint: "private-fingerprint",
      text: "较早对话摘要",
      connectionId: model.connectionId,
      modelKey: model.modelKey,
      usage: { totalTokens: 8 }
    });
    const checkpoint = await app.inject({
      method: "GET", url: `/api/conversations/${started.conversation.id}/context/compact`
    });
    expect(checkpoint.statusCode).toBe(200);
    expect(checkpoint.json()).toMatchObject({ conversationId: started.conversation.id, throughOrdinal: 2, text: "较早对话摘要" });
    expect(checkpoint.json()).not.toHaveProperty("sourceFingerprint");
  });

  it("executes an automatic tool and continues the same generation", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let requestIndex = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      requestIndex += 1;
      return requestIndex === 1
        ? sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_time", function: { name: "get_time_info", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }])
        : sse([{ choices: [{ delta: { content: "现在知道时间了" }, finish_reason: "stop" }] }]);
    }));
    const app = await testApp();
    const model = await createApiModel(app);
    const started = (await app.inject({
      method: "POST", url: "/api/conversations/start", payload: agentStartPayload(app, model.id, { text: "现在几点" })
    })).json();
    const generation = await waitForGeneration(app, started.generation.generationId);
    expect(generation.status).toBe("completed");
    expect(generation.toolCalls).toEqual([expect.objectContaining({
      id: "call_time", name: "get_time_info", approvalState: "completed", requiresApproval: false
    })]);
    expect(generation.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ content: "现在知道时间了" })]));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", tool_calls: expect.any(Array) }),
      expect.objectContaining({ role: "tool", tool_call_id: "call_time" })
    ]));
    await app.close();
  });

  it("pauses a write tool for approval and resumes after approval", async () => {
    let requestIndex = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      requestIndex += 1;
      return requestIndex === 1
        ? sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_write", function: { name: "workspace_write_file", arguments: "{\"path\":\"/workspace/note.txt\",\"text\":\"hello\"}" } }] }, finish_reason: "tool_calls" }] }])
        : sse([{ choices: [{ delta: { content: "文件已写入" }, finish_reason: "stop" }] }]);
    }));
    const app = await testApp();
    const model = await createApiModel(app);
    const started = (await app.inject({
      method: "POST", url: "/api/conversations/start", payload: agentStartPayload(app, model.id, {
        text: "写文件", workspacePath: join(app.store.dataDir, "workspace")
      })
    })).json();
    const waiting = await waitForStatus(app, started.generation.generationId, "waiting-approval");
    expect(waiting.toolCalls[0]).toMatchObject({ id: "call_write", approvalState: "pending", requiresApproval: true });
    const busy = await app.inject({
      method: "POST", url: `/api/conversations/${started.conversation.id}/messages`, payload: { text: "不能插队" }
    });
    expect(busy.statusCode).toBe(400);
    const approval = await app.inject({
      method: "POST", url: "/api/tool-calls/call_write/approval", payload: { approved: true }
    });
    expect(approval.statusCode).toBe(200);
    expect(approval.json().resumed).toBe(true);
    const generation = await waitForGeneration(app, started.generation.generationId);
    expect(generation.toolCalls[0]).toMatchObject({ approvalState: "completed", output: expect.stringContaining("note.txt") });
    expect(generation.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ content: "文件已写入" })]));
    await app.close();
  });

  it("pauses on maxToolRounds and resumes cleanly via /api/generations/:id/continue", async () => {
    let requestIndex = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      requestIndex += 1;
      if (requestIndex <= 2) {
        return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_time_${requestIndex}`, function: { name: "get_time_info", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]);
      }
      return sse([{ choices: [{ delta: { content: "续跑完成后汇总" }, finish_reason: "stop" }] }]);
    }));
    const app = await testApp();
    const model = await createApiModel(app);
    const defaultAgent = app.store.getAgent(app.store.getSettings().defaultAgentId)!;
    app.store.updateAgent(defaultAgent.id, {
      card: defaultAgent.card,
      execution: { ...defaultAgent.execution, maxToolRounds: 1 },
      userProfile: defaultAgent.userProfile
    });
    const started = (await app.inject({
      method: "POST", url: "/api/conversations/start", payload: agentStartPayload(app, model.id, { text: "连续查询两次时间" })
    })).json();
    const paused = await waitForStatus(app, started.generation.generationId, "waiting-continue");
    expect(paused).toMatchObject({ status: "waiting-continue", stopReason: "max_tool_rounds" });
    expect(paused.toolCalls).toHaveLength(1);

    const resumed = await app.inject({
      method: "POST",
      url: `/api/generations/${started.generation.generationId}/continue`,
      payload: { action: "continue", additionalRounds: 4 }
    });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ ok: true, resumed: true, status: "running", maxToolRounds: 5 });

    const completed = await waitForGeneration(app, started.generation.generationId);
    expect(completed).toMatchObject({ status: "completed", stopReason: "stop" });
    expect(completed.toolCalls).toHaveLength(2);
    expect(completed.blocks).toEqual(expect.arrayContaining([expect.objectContaining({ content: "续跑完成后汇总" })]));
    await app.close();
  });

  it("maps validation, StoreError, ProviderError, and unexpected errors", async () => {
    const app = await testApp();
    const invalid = await app.inject({ method: "POST", url: "/api/connections", payload: { name: "" } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: { code: "validation_error", message: "请求参数无效", details: expect.any(Object) } });

    const missing = await app.inject({ method: "GET", url: "/api/conversations/missing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "conversation_not_found" } });

    const connection = (await app.inject({ method: "POST", url: "/api/connections", payload: {
      name: "Rejected", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "bad", secretHeaders: {}
    } })).json();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "bad credentials" } }), {
      status: 401, headers: { "content-type": "application/json" }
    })));
    const provider = await app.inject({ method: "POST", url: `/api/connections/${connection.id}/test` });
    expect(provider.statusCode).toBe(401);
    expect(provider.json()).toEqual({ error: { code: "provider_auth_error", message: "bad credentials" } });

    vi.spyOn(app.store, "listMemories").mockImplementation(() => { throw new Error("database exploded"); });
    const internal = await app.inject({ method: "GET", url: "/api/memories" });
    expect(internal.statusCode).toBe(500);
    expect(internal.json()).toEqual({ error: { code: "internal_error", message: "服务端发生错误", i18n: { key: "error.internal" } } });
  });

  it("rejects malformed connection credentials at save and reports legacy bad credentials as a configuration error", async () => {
    const app = await testApp();
    const input = { name: "Malformed key", protocol: "openai-responses" as const, baseUrl: "https://example.test/v1", apiKey: "key-使用说明-private", secretHeaders: {} };
    const created = await app.inject({ method: "POST", url: "/api/connections", payload: input });
    expect(created.statusCode).toBe(400);
    expect(created.body).not.toContain(input.apiKey);
    // Old releases accepted this value, so exercise an existing persisted record.
    const connection = app.store.createConnection(input);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const path of ["test", "models/discover"]) {
      const tested = await app.inject({ method: "POST", url: `/api/connections/${connection.id}/${path}` });
      expect(tested.statusCode).toBe(400);
      expect(tested.json().error).toMatchObject({ code: "provider_config_error", i18n: { key: "error.invalid_connection_api_key" } });
      expect(tested.body).not.toContain(input.apiKey);
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const invalidPatch = await app.inject({ method: "PATCH", url: `/api/connections/${connection.id}`, payload: { apiKey: "different-中文" } });
    expect(invalidPatch.statusCode).toBe(400);
    expect(app.store.getConnection(connection.id)?.apiKey).toBe(input.apiKey);
    const repaired = await app.inject({ method: "PATCH", url: `/api/connections/${connection.id}`, payload: { apiKey: "corrected-test-key" } });
    expect(repaired.statusCode).toBe(200);
    fetchMock.mockResolvedValue(Response.json({ data: [{ id: "working-model" }] }));
    const tested = await app.inject({ method: "POST", url: `/api/connections/${connection.id}/test` });
    expect(tested.statusCode).toBe(200);
    expect(tested.json()).toEqual({ ok: true, modelsFound: 1 });
  });

  it("rescans the injected Agent Skills root", async () => {
    const app = await testApp();
    const source = join(app.store.dataDir, "agent-skills", "api-helper");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), [
      "---", "name: api-helper", "description: Discovered through the API", "compatibility: Linux", "---", "Instructions"
    ].join("\n"));

    const response = await app.inject({ method: "POST", url: "/api/skills/discover" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ discovered: 1, updated: 0, unchanged: 0, unloaded: 0, errors: [] });
    expect((await app.inject({ method: "GET", url: "/api/skills" })).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "agents.api-helper", sourceKind: "agents", compatibility: "Linux" })
    ]));
  });

  it("returns 404 for stale assets while preserving the SPA route fallback", async () => {
    const runtimeAssetName = "runtime-added-12345678.js";
    const app = await testApp();
    const runtimeAssetPath = join(app.webRoot, "assets", runtimeAssetName);
    const index = await app.inject({ method: "GET", url: "/" });
    expect(index.headers["cache-control"]).toBe("no-cache");
    const scriptPath = index.body.match(/src="([^"]+\.js)"/)?.[1];
    expect(scriptPath).toBeTruthy();
    const currentAsset = await app.inject({ method: "GET", url: scriptPath! });
    expect(currentAsset.statusCode).toBe(200);
    expect(currentAsset.headers["content-type"]).toContain("application/javascript");
    expect(currentAsset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    writeFileSync(runtimeAssetPath, "export const loadedAfterStartup = true;\n");
    try {
      const runtimeAsset = await app.inject({ method: "GET", url: `/assets/${runtimeAssetName}` });
      expect(runtimeAsset.statusCode).toBe(200);
      expect(runtimeAsset.headers["content-type"]).toContain("application/javascript");
      expect(runtimeAsset.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    } finally {
      rmSync(runtimeAssetPath, { force: true });
    }
    const asset = await app.inject({ method: "GET", url: "/assets/index-stale.js" });
    expect(asset.statusCode).toBe(404);
    expect(asset.headers["content-type"]).toContain("text/plain");
    expect(asset.body).toBe("Asset not found");
    const route = await app.inject({ method: "GET", url: "/c/00000000-0000-4000-8000-000000000000" });
    expect(route.statusCode).toBe(200);
    expect(route.headers["content-type"]).toContain("text/html");
    expect(route.headers["cache-control"]).toBe("no-cache");
  });

  it("covers MCP CRUD, conflicts, invalidation, and test routes without network access", async () => {
    const app = await testApp();
    const manager = mcpManager(app.store);
    const invalidate = vi.spyOn(manager, "invalidate");
    const test = vi.spyOn(manager, "test").mockResolvedValue({ ok: true, tools: 3, serverName: "Fake MCP" });

    const invalid = await app.inject({ method: "POST", url: "/api/mcp/servers", payload: {
      name: "bad name", url: "not a URL", headers: {}, enabled: true
    } });
    expect(invalid.statusCode).toBe(400);

    const firstResponse = await app.inject({ method: "POST", url: "/api/mcp/servers", payload: {
      name: "Alpha", url: "https://alpha.example/mcp", headers: { Authorization: "secret" }, enabled: true
    } });
    expect(firstResponse.statusCode).toBe(201);
    const first = firstResponse.json();
    expect(first).toMatchObject({ name: "Alpha", headerNames: ["Authorization"], enabled: true, lastError: null });
    expect(firstResponse.body).not.toContain("secret");
    const second = (await app.inject({ method: "POST", url: "/api/mcp/servers", payload: {
      name: "Beta", url: "https://beta.example/mcp", headers: {}, enabled: false
    } })).json();

    const duplicateCreate = await app.inject({ method: "POST", url: "/api/mcp/servers", payload: {
      name: "Alpha", url: "https://other.example/mcp", headers: {}, enabled: true
    } });
    expect(duplicateCreate.statusCode).toBe(400);
    expect(duplicateCreate.json()).toMatchObject({ error: { code: "mcp_name_conflict" } });
    const duplicatePatch = await app.inject({ method: "PATCH", url: `/api/mcp/servers/${second.id}`, payload: { name: "Alpha" } });
    expect(duplicatePatch.statusCode).toBe(400);

    const renamed = await app.inject({ method: "PATCH", url: `/api/mcp/servers/${first.id}`, payload: { name: "Alpha2" } });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "Alpha2", headerNames: ["Authorization"], enabled: true });
    const updated = await app.inject({ method: "PATCH", url: `/api/mcp/servers/${first.id}`, payload: { enabled: false } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ name: "Alpha2", headerNames: ["Authorization"], enabled: false });
    expect(app.store.getMcpServer(first.id)).toMatchObject({
      name: "Alpha2", url: "https://alpha.example/mcp", headers: { Authorization: "secret" }, enabled: false
    });
    const cleared = await app.inject({ method: "PATCH", url: `/api/mcp/servers/${first.id}`, payload: { headers: {} } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ headerNames: [], enabled: false });
    expect(invalidate).toHaveBeenCalledWith(first.id);
    expect((await app.inject({ method: "PATCH", url: "/api/mcp/servers/missing", payload: { enabled: true } })).statusCode).toBe(404);

    const tested = await app.inject({ method: "POST", url: `/api/mcp/servers/${first.id}/test` });
    expect(tested.json()).toEqual({ ok: true, tools: 3, serverName: "Fake MCP" });
    expect(test).toHaveBeenCalledWith(first.id);
    expect((await app.inject({ method: "POST", url: "/api/mcp/servers/missing/test" })).statusCode).toBe(404);

    const unicodeCreate = await app.inject({ method: "POST", url: "/api/mcp/servers", payload: {
      name: "Obsidian仓库(Readonly)", url: "http://127.0.0.1:18530/api/mcp", headers: {}, enabled: true
    } });
    expect(unicodeCreate.statusCode).toBe(201);
    const unicodeServer = unicodeCreate.json();
    expect(unicodeServer).toMatchObject({ name: "Obsidian仓库(Readonly)", url: "http://127.0.0.1:18530/api/mcp" });
    expect((await app.inject({ method: "DELETE", url: `/api/mcp/servers/${unicodeServer.id}` })).statusCode).toBe(204);

    expect((await app.inject({ method: "DELETE", url: `/api/mcp/servers/${first.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/mcp/servers/${first.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/mcp/servers" })).json()).toEqual([expect.objectContaining({ id: second.id })]);
  });

  it("lets users create, edit and delete memories that reach the model prompt", async () => {
    const app = await testApp();
    const created = await app.inject({ method: "POST", url: "/api/memories", payload: { content: "  Prefers tea  " } });
    expect(created.statusCode).toBe(201);
    const memory = created.json() as { id: number; content: string };
    expect(memory.content).toBe("Prefers tea");
    expect(toolSystemPrompt(app.store)).toContain(`<memory id="${memory.id}">Prefers tea</memory>`);

    const updated = await app.inject({ method: "PATCH", url: `/api/memories/${memory.id}`, payload: { content: "Prefers coffee" } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id: memory.id, content: "Prefers coffee" });
    expect((await app.inject({ method: "GET", url: "/api/memories" })).json()).toEqual([expect.objectContaining({ id: memory.id, content: "Prefers coffee" })]);

    expect((await app.inject({ method: "POST", url: "/api/memories", payload: { content: "   " } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/memories", payload: { content: "x".repeat(20_001) } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PATCH", url: "/api/memories/abc", payload: { content: "x" } })).statusCode).toBe(400);
    const missing = await app.inject({ method: "PATCH", url: "/api/memories/999999", payload: { content: "x" } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "memory_not_found" } });
    expect((await app.inject({ method: "POST", url: "/api/memories", headers: { "x-llm-chat-request": "" }, payload: { content: "x" } })).statusCode).toBe(403);

    expect((await app.inject({ method: "DELETE", url: `/api/memories/${memory.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/memories/${memory.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/memories" })).json()).toEqual([]);
    expect(toolSystemPrompt(app.store)).not.toContain("Prefers coffee");
  });

  it("folds large buffered blocks into one SSE snapshot and closes terminal streams", async () => {
    const app = await testApp();
    const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "SSE", modelId: model.id, contextPolicy: "full" });
    const generationId = started.generation.generationId;
    app.store.finishGeneration(generationId, "completed", { stopReason: "stop" });
    const unsubscribe = vi.fn();
    const content = "buffered".repeat(450_000);
    vi.spyOn(app.runner, "subscribe").mockImplementation((_id, subscriber) => {
      subscriber({
        type: "block-delta",
        generationId,
        block: { id: `${generationId}:0`, index: 0, stepIndex: 0, type: "text", content, complete: true }
      });
      return unsubscribe;
    });

    const response = await app.inject({ method: "GET", url: `/api/generations/${generationId}/events` });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/event-stream");
    expect(response.body).toContain("event: snapshot");
    expect(response.body).not.toContain("event: block-delta");
    expect(response.body).toContain('"status":"completed"');
    const snapshot = JSON.parse(response.body.split("data: ")[1]!.trim());
    expect(snapshot.generation.blocks).toHaveLength(1);
    expect(snapshot.generation.blocks[0].content).toBe(content);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("covers cancellation and approval endpoint guards and transitions", async () => {
    const app = await testApp();
    const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "approve", modelId: model.id, contextPolicy: "full" });
    const generationId = started.generation.generationId;

    expect((await app.inject({ method: "POST", url: "/api/generations/missing/cancel" })).statusCode).toBe(404);
    const cancel = vi.spyOn(app.runner, "cancel").mockReturnValue(true);
    expect((await app.inject({ method: "POST", url: `/api/generations/${generationId}/cancel` })).json()).toEqual({ ok: true, status: "stopping" });
    expect(cancel).toHaveBeenCalledWith(generationId);

    expect((await app.inject({ method: "POST", url: "/api/tool-calls/missing/approval", payload: { approved: true } })).statusCode).toBe(404);
    app.store.upsertToolCall(generationId, { id: "not-waiting", name: "write", arguments: "{}" }, 0, 0, true);
    expect((await app.inject({ method: "POST", url: "/api/tool-calls/not-waiting/approval", payload: { approved: true } })).json())
      .toMatchObject({ error: { code: "generation_not_waiting" } });

    app.store.setGenerationWaitingApproval(generationId);
    app.store.upsertToolCall(generationId, { id: "pending-two", name: "write", arguments: "{}" }, 1, 0, true);
    const start = vi.spyOn(app.runner, "start").mockImplementation(() => {});
    const first = await app.inject({ method: "POST", url: "/api/tool-calls/not-waiting/approval", payload: { approved: true } });
    expect(first.json()).toMatchObject({ resumed: false, toolCall: { approvalState: "approved" } });
    expect(start).not.toHaveBeenCalled();
    const denied = await app.inject({
      method: "POST", url: "/api/tool-calls/pending-two/approval", payload: { approved: false, reason: "unsafe" }
    });
    expect(denied.json()).toMatchObject({ resumed: true, toolCall: { approvalState: "denied", output: expect.stringContaining("unsafe") } });
    expect(start).toHaveBeenCalledWith(generationId);
    const repeated = await app.inject({ method: "POST", url: "/api/tool-calls/pending-two/approval", payload: { approved: true } });
    expect(repeated.json()).toMatchObject({ error: { code: "tool_call_not_pending" } });
    expect((await app.inject({ method: "POST", url: "/api/tool-calls/not-waiting/approval", payload: {} })).statusCode).toBe(400);
  });

  it("supports Agent CRUD, avatars, and Character Card import/export", async () => {
    const app = await testApp();
    const listed = (await app.inject({ method: "GET", url: "/api/agents" })).json();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "默认助手", protected: true });
    const base = (await app.inject({ method: "GET", url: `/api/agents/${listed[0].id}` })).json();
    const createdResponse = await app.inject({ method: "POST", url: "/api/agents", payload: {
      card: { ...base.card, data: { ...base.card.data, name: "Mira" } },
      execution: base.execution,
      userProfile: { displayName: "Lin" }
    } });
    expect(createdResponse.statusCode).toBe(201);
    const created = createdResponse.json();
    expect(created).toMatchObject({ roleplay: { enabled: false }, roleplayEnabled: false });
    const updated = (await app.inject({ method: "PATCH", url: `/api/agents/${created.id}`, payload: {
      userProfile: { displayName: "Lee" }
    } })).json();
    expect(updated).toMatchObject({ revision: 2, userProfile: { displayName: "Lee" } });
    const searchConfigured = await app.inject({
      method: "PATCH", url: `/api/agents/${created.id}`,
      payload: { execution: { ...updated.execution, search: { provider: "tavily", baseUrl: "" } } }
    });
    expect(searchConfigured.statusCode).toBe(200);
    const searchSecret = await app.inject({
      method: "PATCH", url: `/api/agents/${created.id}/search-secret`,
      payload: { provider: "tavily", apiKey: "tvly-test-secret" }
    });
    expect(searchSecret.json()).toEqual({ provider: "tavily", hasApiKey: true });
    expect(JSON.stringify((await app.inject({ method: "GET", url: `/api/agents/${created.id}` })).json()))
      .not.toContain("tvly-test-secret");
    expect((await app.inject({ method: "GET", url: `/api/tools/catalog?agentId=${created.id}` })).json())
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: "search_web", available: true })]));

    const presetImport = await app.inject({
      method: "POST",
      url: `/api/agents/${created.id}/roleplay/presets/import`,
      payload: {
        fileName: "story.json",
        dataBase64: Buffer.from(JSON.stringify({
          name: "Story preset",
          prompts: [{ identifier: "chatHistory", name: "History", role: "system", content: "" }]
        })).toString("base64")
      }
    });
    expect(presetImport.statusCode).toBe(201);
    expect(presetImport.json().roleplay.presets.at(-1)).toMatchObject({
      name: "Story preset",
      importedFrom: "sillytavern"
    });
    const conversation = (await app.inject({
      method: "POST", url: "/api/conversations", payload: { agentId: created.id }
    })).json();
    const initialRoleplay = (await app.inject({
      method: "GET", url: `/api/conversations/${conversation.id}/roleplay-state`
    })).json();
    const changedRoleplay = await app.inject({
      method: "PATCH",
      url: `/api/conversations/${conversation.id}/roleplay-state`,
      payload: { authorNote: "Use a quiet tone", variables: { chapter: 3 } }
    });
    expect(changedRoleplay.json()).toEqual(expect.objectContaining({
      ...initialRoleplay,
      authorNote: "Use a quiet tone",
      variables: { chapter: 3 }
    }));
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const configured = app.store.getAgent(created.id)!;
    app.store.updateAgent(created.id, { roleplay: { ...configured.roleplay, enabled: true } });
    const scriptRequest = {
      method: "POST" as const, url: `/api/conversations/${conversation.id}/roleplay-scripts/execute`,
      payload: { script: "/setvar chapter 4 | /input \"continue\"", draft: "", clientSubmissionId: randomUUID() }
    };
    const script = await app.inject(scriptRequest);
    expect((await app.inject(scriptRequest)).json()).toEqual(script.json());
    expect(script.statusCode).toBe(200);
    expect(script.json()).toMatchObject({ draft: "continue", state: { variables: { chapter: 4 } }, commands: 2 });
    const audit = await app.inject({ method: "GET", url: `/api/conversations/${conversation.id}/roleplay-scripts/audit` });
    expect(audit.json()).toHaveLength(1);
    expect(audit.json()[0]).toMatchObject({ sourceKind: "inline", success: true, commandCount: 2 });

    const roleplayAsset = await app.inject({
      method: "POST", url: `/api/agents/${created.id}/roleplay/assets`,
      payload: { fileName: "scene.png", mimeType: "image/png", type: "background", dataBase64: png }
    });
    expect(roleplayAsset.statusCode).toBe(201);
    expect(roleplayAsset.json().roleplay.assets[0]).toMatchObject({ type: "background", name: "scene.png" });

    expect((await app.inject({ method: "PUT", url: `/api/agents/${created.id}/avatar`, payload: {
      fileName: "avatar.png", dataBase64: png
    } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/agents/${created.id}/avatar` })).headers["content-type"]).toContain("image/png");
    const exported = await app.inject({ method: "GET", url: `/api/agents/${created.id}/export?format=json` });
    expect(exported.headers["content-disposition"]).toContain("attachment");
    expect(JSON.parse(exported.body).data.extensions.llm_chat).toMatchObject({ version: 1 });
    const charx = await app.inject({ method: "GET", url: `/api/agents/${created.id}/export?format=charx` });
    expect(charx.statusCode).toBe(200);
    expect(charx.headers["content-type"]).toContain("application/vnd.character-card+zip");

    const imported = await app.inject({ method: "POST", url: "/api/agents/import", payload: {
      fileName: "mira.json", dataBase64: Buffer.from(exported.body).toString("base64")
    } });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().name).toBe("Mira (2)");
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${created.id}` })).statusCode).toBe(204);
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${base.id}` })).json()).toMatchObject({ error: { code: "agent_protected" } });
    await app.close();
  });

  it("returns not-found and busy errors across connection, model, conversation, and generation routes", async () => {
    const app = await testApp();
    for (const [method, url, payload] of [
      ["PATCH", "/api/connections/missing", { name: "x" }],
      ["DELETE", "/api/connections/missing", undefined],
      ["POST", "/api/connections/missing/test", undefined],
      ["POST", "/api/connections/missing/models/discover", undefined],
      ["PATCH", "/api/models/missing", { displayName: "x" }],
      ["DELETE", "/api/models/missing", undefined],
      ["GET", "/api/conversations/missing", undefined],
      ["PATCH", "/api/conversations/missing", { title: "x" }],
      ["DELETE", "/api/conversations/missing", undefined],
      ["GET", "/api/conversations/missing/messages", undefined],
      ["POST", "/api/conversations/missing/messages", { text: "x" }],
      ["GET", "/api/generations/missing", undefined],
      ["GET", "/api/generations/missing/events", undefined]
    ] as const) {
      const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    const missingConnection = await app.inject({
      method: "POST",
      url: "/api/models",
      payload: modelPayload("00000000-0000-4000-8000-000000000000")
    });
    expect(missingConnection.json()).toMatchObject({ error: { code: "connection_not_found" } });
    expect((await app.inject({ method: "POST", url: "/api/messages/missing/generations", payload: {} })).json())
      .toMatchObject({ error: { code: "message_not_found" } });
    expect((await app.inject({
      method: "PATCH", url: "/api/messages/missing/active-generation", payload: { generationId: "00000000-0000-4000-8000-000000000000" }
    })).json()).toMatchObject({ error: { code: "generation_not_found" } });

    const model = await createApiModel(app);
    const started = app.store.startConversation({ text: "busy", modelId: model.id, contextPolicy: "full" });
    const conversationId = started.conversation.id;
    expect((await app.inject({ method: "DELETE", url: `/api/conversations/${conversationId}` })).json())
      .toMatchObject({ error: { code: "conversation_busy" } });
    expect((await app.inject({ method: "POST", url: `/api/conversations/${conversationId}/messages`, payload: { text: "blocked" } })).json())
      .toMatchObject({ error: { code: "conversation_busy" } });
  });
});

function agentStartPayload(
  app: Awaited<ReturnType<typeof testApp>>,
  modelId: string,
  options: { text: string; contextPolicy?: "auto" | "trim" | "summarize" | "full"; reasoningEffort?: "none" | "low" | "medium" | "high" | "xhigh" | "max"; workspacePath?: string | null }
) {
  return {
    text: options.text,
    agentId: app.store.getSettings().defaultAgentId,
    greetingIndex: 0,
    workspacePath: options.workspacePath ?? null,
    executionOverrides: {
      modelId,
      ...(options.contextPolicy ? { contextPolicy: options.contextPolicy } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {})
    }
  };
}

async function waitForGeneration(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await app.inject({ method: "GET", url: `/api/generations/${id}` });
    const generation = response.json();
    if (["completed", "stopped", "failed", "interrupted"].includes(generation.status)) return generation;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`generation ${id} did not finish in time`);
}

async function waitForStatus(app: Awaited<ReturnType<typeof testApp>>, id: string, status: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await app.inject({ method: "GET", url: `/api/generations/${id}` });
    const generation = response.json();
    if (generation.status === status) return generation;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`generation ${id} did not reach ${status}`);
}

async function createApiModel(app: Awaited<ReturnType<typeof testApp>>) {
  const connection = (await app.inject({ method: "POST", url: "/api/connections", payload: {
    name: "Tool Mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "key", secretHeaders: {}
  } })).json();
  return (await app.inject({ method: "POST", url: "/api/models", payload: {
    connectionId: connection.id,
    modelKey: "tool-model",
    displayName: "Tool Model",
    contextWindow: 65536,
    maxOutputTokens: 256,
    capabilities: { imageInput: false, tools: true, temperature: true, topP: true, reasoning: false, reasoningSummary: false, adaptiveThinking: false, manualThinking: false },
    defaultSettings: { common: { maxOutputTokens: 256, stopSequences: [] }, protocol: {} },
    enabled: true
  } })).json();
}

function testWebRoot(dir: string): string {
  const root = join(dir, "web");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), '<html><script src="/assets/index-12345678.js"></script></html>');
  writeFileSync(join(root, "assets/index-12345678.js"), "export const app = true;");
  writeFileSync(join(root, "render-frame.html"), "<html></html>");
  writeFileSync(join(root, "app-shell.json"), JSON.stringify({ id: "test", protocol: 1, entries: [] }));
  return root;
}

async function testApp(existing?: { dir: string; password: string }) {
  const dir = existing?.dir ?? mkdtempSync(join(tmpdir(), "llm-chat-api-"));
  if (!existing) dirs.push(dir);
  const webRoot = testWebRoot(dir);
  let password = existing?.password ?? "";
  const app = await buildApp({
    dataFile: join(dir, "test.sqlite"), logger: false, webRoot,
    authAnnounce: (message) => { password = message.match(/\d{8}/)![0]; },
    skillDiscoveryRoot: join(dir, "agent-skills")
  });
  apps.push(app);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: { "x-llm-chat-request": "1" }, payload: { password } });
  expect(login.statusCode).toBe(200);
  const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  return {
    store: app.store, runner: app.runner, webRoot, password, dir, cookie,
    listen: () => app.listen({ port: 0, host: "127.0.0.1" }), close: () => app.close(),
    inject: (options: InjectOptions) => app.inject({ ...options, headers: { cookie, "x-llm-chat-request": "1", ...options.headers } })
  };
}

function modelPayload(connectionId: string): ModelInput {
  return {
    connectionId,
    modelKey: "route-model",
    displayName: "Route Model",
    contextWindow: 4096,
    maxOutputTokens: 256,
    capabilities: { imageInput: false, tools: true, temperature: true, topP: true, reasoning: false, reasoningSummary: false, adaptiveThinking: false, manualThinking: false },
    defaultSettings: { common: { maxOutputTokens: 256, stopSequences: [] }, protocol: {} },
    enabled: true
  };
}

function sse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

it("adapts inherited efforts before saving the snapshot and contacting the provider", async () => {
  const app = await testApp();
  const { model } = seedStoreModel(app.store);
  const updated = app.store.updateModel(model.id, { contextWindow: 128000, capabilities: { ...model.capabilities, reasoning: true } })!;
  app.store.restoreCatalogModel(model.id, { ...updated, detectedReasoningEfforts: ["low", "medium", "high", "xhigh"] }, {
    providerId: "opencode-go", modelId: "grok-4.6", inputModalities: ["text"], outputModalities: ["text"],
    reasoningEfforts: ["low", "medium", "high", "xhigh"], fetchedAt: 1
  });
  const agent = app.store.getAgent(app.store.getSettings().defaultAgentId)!;
  app.store.updateAgent(agent.id, { execution: { ...agent.execution, reasoningEffort: "max" } });
  const conversation = app.store.createConversation({ agentId: agent.id });
  const fetchImpl = vi.fn(async () => sse([{ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }]));
  vi.stubGlobal("fetch", fetchImpl);
  const response = await app.inject({ method: "POST", url: `/api/conversations/${conversation.id}/messages`, payload: { text: "test" } });
  expect(response.statusCode).toBe(202);
  const generation = await waitForGeneration(app, response.json().generationId);
  expect(providerReasoningEffort(generation.settings)).toBe("xhigh");
  expect(app.store.getAgent(agent.id)!.execution.reasoningEffort).toBe("max");
  expect(fetchImpl).toHaveBeenCalled();
  expect(JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).reasoning_effort).toBe("xhigh");
});

it("returns typed not-found responses for stale settings, conversations and task links", async () => {
  const app = await testApp(); const id = randomUUID();
  const requests: Array<[NonNullable<InjectOptions["method"]>, string, Record<string, unknown> | undefined, string]> = [
    ["GET", `/api/agents/${id}`, undefined, "agent_not_found"],
    ["PATCH", `/api/agents/${id}`, {}, "agent_not_found"],
    ["DELETE", `/api/agents/${id}`, undefined, "agent_not_found"],
    ["GET", `/api/agents/${id}/avatar`, undefined, "agent_not_found"],
    ["DELETE", `/api/agents/${id}/avatar`, undefined, "agent_not_found"],
    ["PUT", `/api/agents/${id}/avatar`, { fileName: "avatar.png", dataBase64: "iVBORw0KGgo=" }, "agent_not_found"],
    ["GET", `/api/agents/${id}/export`, undefined, "agent_not_found"],
    ["PATCH", "/api/settings", { lastAgentId: id }, "agent_not_found"],
    ["PATCH", `/api/agents/${id}/search-secret`, { provider: "searxng", apiKey: "key" }, "agent_not_found"],
    ["POST", `/api/agents/${id}/roleplay/assets`, { fileName: "text.txt", dataBase64: "dGV4dA==" }, "agent_not_found"],
    ["DELETE", `/api/agents/${id}/roleplay/assets/${id}`, undefined, "agent_not_found"],
    ["POST", `/api/agents/${id}/roleplay/presets/import`, { fileName: "preset.json", dataBase64: "e30=" }, "agent_not_found"],
    ["PATCH", `/api/connections/${id}`, {}, "connection_not_found"],
    ["DELETE", `/api/connections/${id}`, undefined, "connection_not_found"],
    ["POST", `/api/connections/${id}/test`, {}, "connection_not_found"],
    ["POST", `/api/connections/${id}/models/discover`, {}, "connection_not_found"],
    ["PATCH", `/api/models/${id}`, {}, "model_not_found"],
    ["DELETE", `/api/models/${id}`, undefined, "model_not_found"],
    ["POST", `/api/models/${id}/catalog/restore`, {}, "model_not_found"],
    ["GET", `/api/offline/conversations/${id}`, undefined, "conversation_not_found"],
    ["GET", `/api/conversations/${id}/messages`, undefined, "conversation_not_found"],
    ["GET", `/api/conversations/${id}/context/compact`, undefined, "conversation_not_found"],
    ["GET", `/api/conversations/${id}/roleplay-scripts/audit`, undefined, "conversation_not_found"],
    ["GET", `/api/conversations/${id}/image-generations`, undefined, "conversation_not_found"],
    ["GET", `/api/image-generations/${id}`, undefined, "image_generation_not_found"],
    ["POST", `/api/image-generations/${id}/cancel`, {}, "image_generation_not_found"],
    ["POST", `/api/image-generations/${id}/retry`, {}, "image_generation_not_found"],
    ["GET", `/api/image-sessions/${id}`, undefined, "image_session_not_found"],
    ["PATCH", `/api/image-sessions/${id}`, { title: "Missing" }, "image_session_not_found"],
    ["DELETE", `/api/image-sessions/${id}`, undefined, "image_session_not_found"],
    ["POST", `/api/image-sessions/${id}/assets`, { assetIds: [id] }, "image_session_not_found"],
    ["POST", `/api/image-sessions/${id}/nodes`, { modelId: id, prompt: "image", operation: "generate" }, "image_session_not_found"],
    ["PATCH", `/api/image-sessions/${id}/nodes/${id}`, { selectedJobId: id }, "image_generation_not_found"],
    ["DELETE", `/api/image-sessions/${id}/nodes/${id}`, undefined, "image_node_not_found"],
    ["DELETE", `/api/image-sessions/${id}/nodes/${id}/versions/${id}`, undefined, "image_generation_not_found"],
    ["GET", `/api/generations/${id}`, undefined, "generation_not_found"],
    ["GET", `/api/generations/${id}/events`, undefined, "generation_not_found"],
    ["POST", `/api/generations/${id}/cancel`, {}, "generation_not_found"],
    ["POST", `/api/tool-calls/${id}/approval`, { approved: true }, "tool_call_not_found"],
    ["PATCH", `/api/messages/${id}/active-generation`, { generationId: id }, "generation_not_found"]
  ];
  for (const [method, url, payload, code] of requests) {
    const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
    expect({ status: response.statusCode, error: response.json().error?.code }, `${method} ${url}: ${response.body}`).toEqual({ status: 404, error: code });
  }
});

it("rejects malformed imports and restores roleplay asset references on deletion", async () => {
  const app = await testApp(); const agent = app.store.getAgent(app.store.getSettings().defaultAgentId)!;
  for (const dataBase64 of [Buffer.from("not json").toString("base64"), Buffer.from("null").toString("base64")]) {
    const result = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/roleplay/presets/import`, payload: { fileName: "preset.json", dataBase64 } });
    expect(result.statusCode).toBe(400); expect(result.json().error.code).toBe("roleplay_preset_invalid");
  }
  const badAvatar = await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/avatar`, payload: { fileName: "text.txt", dataBase64: "dGV4dA==" } });
  expect(badAvatar.json().error.code).toBe("agent_avatar_invalid");
  expect((await app.inject({ method: "GET", url: `/api/agents/${agent.id}/avatar` })).json().error.code).toBe("agent_avatar_not_found");
  const upload = await app.inject({ method: "POST", url: `/api/agents/${agent.id}/roleplay/assets`, payload: { fileName: "picture", dataBase64: "iVBORw0KGgo=", type: "icon" } });
  expect(upload.statusCode).toBe(201);
  const asset = upload.json().roleplay.assets[0];
  app.store.updateAgent(agent.id, { roleplay: { ...app.store.getAgent(agent.id)!.roleplay, personas: [{ id: randomUUID(), name: "user", description: "", avatarAssetId: asset.id }] } });
  const removed = await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}/roleplay/assets/${asset.id}` });
  expect(removed.statusCode).toBe(204); expect(app.store.getAgent(agent.id)!.roleplay.personas[0]!.avatarAssetId).toBeNull();
  expect((await app.inject({ method: "DELETE", url: `/api/agents/${agent.id}/roleplay/assets/${asset.id}` })).json().error.code).toBe("roleplay_asset_not_found");
});

it("serves bounded attachment ranges and rejects invalid range requests", async () => {
  const app = await testApp();
  const upload = await app.inject({ method: "POST", url: "/api/files", headers: { "content-type": "application/octet-stream", "x-file-name": "data.txt" }, payload: Buffer.from("0123456789") });
  expect(upload.statusCode).toBe(201); const asset = upload.json();
  for (const [range, body] of [["bytes=2-", "23456789"], ["bytes=-100", "0123456789"], ["bytes=2-100", "23456789"]]) {
    const result = await app.inject({ method: "GET", url: asset.url, headers: { range } });
    expect(result.statusCode).toBe(206); expect(result.body).toBe(body);
    const head = await app.inject({ method: "HEAD", url: asset.url, headers: { range } });
    expect(head.statusCode).toBe(206); expect(head.body).toBe(""); expect(Number(head.headers["content-length"])).toBe(body!.length);
  }
  for (const range of ["bytes=-", "bytes=-0", "bytes=7-2", "bytes=10-", "bytes=0-1,3-4", "items=0-1", "bytes=9007199254740992-"]) {
    const result = await app.inject({ method: "GET", url: asset.url, headers: { range } }); expect(result.statusCode, range).toBe(416); expect(result.headers["content-range"]).toBe("bytes */10");
  }
  expect((await app.inject({ method: "GET", url: `/api/images/${asset.id}` })).statusCode).toBe(404);
  const redirect = await app.inject({ method: "GET", url: `/api/files/${asset.id}?v=old` }); expect(redirect.statusCode).toBe(307); expect(redirect.headers.location).toBe(asset.url);
});
