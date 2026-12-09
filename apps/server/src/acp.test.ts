import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { InjectOptions } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { Store } from "./database";

const dirs: string[] = [];
const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    try { await app.close(); } catch {}
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createMockAcpAgentScript(dir: string, logPath: string): string {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  const source = `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n");

let nextSessionSeq = 0;
let nextClientReqId = 1;
const sessions = new Map();
const pendingClientRequests = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function requestClient(method, params) {
  const id = nextClientReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function callHttpMcp(mcpServer, rpcMethod, rpcParams) {
  const headers = { "content-type": "application/json" };
  for (const h of mcpServer.headers ?? []) headers[h.name] = h.value;
  const res = await fetch(mcpServer.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: rpcMethod, params: rpcParams })
  });
  return res.json();
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.id !== undefined && !msg.method && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))) {
    const p = pendingClientRequests.get(msg.id);
    if (!p) return;
    pendingClientRequests.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || "Client error"));
    else p.resolve(msg.result);
    return;
  }

  void handleRpc(msg);
});

async function handleRpc(msg) {
  const { id, method, params = {} } = msg;
  log({ method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-agent", version: "1.0.0" },
        agentCapabilities: {
          mcpCapabilities: { http: true, sse: false },
          promptCapabilities: { image: true },
          sessionCapabilities: {
            resume: {},
            close: {},
            additionalDirectories: {},
            systemPrompt: { modes: ["append"] }
          }
        },
        authMethods: [
          { id: "terminal-login", name: "Mock Terminal Login", type: "terminal", args: ["--login"] }
        ]
      }
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = "mock-sess-" + (++nextSessionSeq);
    sessions.set(sessionId, {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      systemPrompt: params.systemPrompt ?? null,
      additionalDirectories: params.additionalDirectories ?? [],
      config: { model: "mock-fast", thought_level: "medium", mode: "default" }
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        configOptions: [
          { id: "model", category: "model", name: "Model", currentValue: "mock-fast", options: [{ value: "mock-fast", name: "Mock Fast" }, { value: "mock-pro", name: "Mock Pro" }] },
          { id: "thought_level", category: "thought_level", name: "Thinking", currentValue: "medium", options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
          { id: "mode", category: "mode", name: "Mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] }
        ]
      }
    });
    return;
  }

  if (method === "session/resume") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      send({ jsonrpc: "2.0", id, error: { code: -32002, message: "Session not found" } });
      return;
    }
    session.mcpServers = params.mcpServers ?? session.mcpServers;
    send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, configOptions: [] } });
    return;
  }

  if (method === "session/set_config_option") {
    const session = sessions.get(params.sessionId);
    if (session && params.configId) session.config[params.configId] = params.value;
    send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
    return;
  }

  if (method === "session/close") {
    sessions.delete(params.sessionId);
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const session = sessions.get(params.sessionId);
    const promptText = (params.prompt ?? []).map((b) => b.text ?? "").join("");

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Mock thinking..." } }
      }
    });

    const platformMcp = (session?.mcpServers ?? []).find((s) => s.name === "llm-chat-platform" && s.type === "http");
    let reply = "MOCK_OK:" + params.sessionId + ":" + (session?.config.model ?? "");

    if (promptText.includes("CALL_PLATFORM_MEMORY") && platformMcp) {
      const initRes = await callHttpMcp(platformMcp, "initialize", { protocolVersion: "2025-11-25" });
      const listRes = await callHttpMcp(platformMcp, "tools/list", {});
      const toolNames = (listRes.result?.tools ?? []).map((t) => t.name);
      log({ mcpToolsListed: toolNames, mcpServerName: initRes.result?.serverInfo?.name });

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "acp-tc-mem-1",
            name: "call_mcp_tool",
            rawInput: {
              ServerName: "llm-chat-platform",
              ToolName: "memory_tool",
              Arguments: { action: "create", content: "User prefers concise tests" }
            }
          }
        }
      });

      const callRes = await callHttpMcp(platformMcp, "tools/call", {
        name: "memory_tool",
        arguments: { action: "create", content: "User prefers concise tests" }
      });
      reply = "MEMORY_SAVED:" + (callRes.result?.content?.[0]?.text ?? "") + "|OVERLAP_COUNT:" + toolNames.filter((n) => n === "workspace_shell" || n === "workspace_read_file").length;
    }

    if (promptText.includes("CALL_PLATFORM_DELETE_NO_PERM") && platformMcp) {
      await callHttpMcp(platformMcp, "initialize", { protocolVersion: "2025-11-25" });
      const callRes = await callHttpMcp(platformMcp, "tools/call", {
        name: "memory_tool",
        arguments: { action: "delete", id: 1 }
      });
      reply = "PLATFORM_DELETE_RESULT:" + (callRes.result?.isError ? "ERROR:" : "OK:") + (callRes.result?.content?.[0]?.text ?? "");
    }

    if (promptText.includes("REQUIRE_NATIVE_APPROVAL")) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "acp-native-1",
            name: "run_shell_command",
            rawInput: { command: "echo hi" }
          }
        }
      });
      const perm = await requestClient("session/request_permission", {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "acp-native-1", name: "run_shell_command", rawInput: { command: "echo hi" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" }
        ]
      });
      const allowed = perm?.outcome?.outcome === "selected" && perm.outcome.optionId === "allow_once";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "acp-native-1",
            status: allowed ? "completed" : "failed",
            rawOutput: allowed ? "NATIVE_RAN_OK" : "NATIVE_DENIED"
          }
        }
      });
      reply = allowed ? "NATIVE_APPROVED_DONE" : "NATIVE_DENIED_DONE";
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } }
      }
    });

    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 120, outputTokens: 35, thoughtTokens: 10, cachedReadTokens: 40, totalTokens: 165 }
      }
    });
  }
}
`;
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

async function createTestApp() {
  const dir = mkdtempSync(join(tmpdir(), "llm-chat-acp-int-"));
  dirs.push(dir);
  const webRoot = join(dir, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>ok</body></html>");
  writeFileSync(join(webRoot, "app-shell.json"), "{}");
  let password = "";
  const app = await buildApp({
    dataFile: join(dir, "test.sqlite"),
    logger: false,
    webRoot,
    authAnnounce: (message) => { password = message.match(/\d{8}/)![0]; },
    skillDiscoveryRoot: join(dir, "agent-skills")
  });
  apps.push(app);
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { "x-llm-chat-request": "1" },
    payload: { password }
  });
  expect(login.statusCode).toBe(200);
  const cookie = login.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
  return {
    dir,
    store: app.store,
    runner: app.runner,
    inject: (options: InjectOptions) => app.inject({
      ...options,
      headers: { cookie, "x-llm-chat-request": "1", ...options.headers }
    })
  };
}

async function waitForStatus(
  app: Awaited<ReturnType<typeof createTestApp>>,
  generationId: string,
  targets: string[],
  timeoutMs = 10_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: "GET", url: `/api/generations/${generationId}` });
    const gen = res.json();
    if (targets.includes(gen.status)) return gen;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for generation ${generationId} to reach ${targets.join("|")}`);
}

function acpAgentPayload(name: string, profileId: string, overrides: Record<string, unknown> = {}) {
  return {
    card: {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name,
        description: "ACP test agent",
        personality: "",
        scenario: "",
        first_mes: "",
        mes_example: "",
        creator_notes: "",
        system_prompt: "",
        post_history_instructions: "",
        alternate_greetings: [],
        tags: [],
        creator: "",
        character_version: "",
        extensions: {}
      }
    },
    execution: {
      runtime: "acp",
      modelId: null,
      visionModelId: null,
      contextPolicy: "auto",
      reasoningEffort: "none",
      acp: {
        profileId,
        defaultModelValue: "mock-pro",
        defaultEffortValue: null,
        defaultModeValue: null,
        appendInstructions: "",
        includeMemories: false,
        exposeSkillDirectory: true,
        ...overrides
      },
      tools: { defaultEnabled: true, overrides: {}, directOverrides: {}, approvalOverrides: {} },
      enabledSkillIds: []
    },
    userProfile: {}
  };
}

describe("ACP end-to-end server integration", () => {
  it("enforces runtime immutability, mandatory workspace, locked workspace/agent, and never deletes user workspaces", async () => {
    const app = await createTestApp();
    const logPath = join(app.dir, "mock.log");
    const mockScript = createMockAcpAgentScript(app.dir, logPath);
    const workspace = join(app.dir, "user-project");
    mkdirSync(workspace, { recursive: true });
    const importantFile = join(workspace, "important.txt");
    writeFileSync(importantFile, "DO_NOT_DELETE");

    // 1. Create & probe ACP profile
    const createdProfile = await app.inject({
      method: "POST",
      url: "/api/acp/profiles",
      payload: { name: "Mock ACP", preset: "custom", command: process.execPath, args: [mockScript] }
    });
    expect(createdProfile.statusCode).toBe(201);
    const profile = createdProfile.json();

    const probed = await app.inject({
      method: "POST",
      url: `/api/acp/profiles/${profile.id}/probe`,
      payload: { discoverConfigOptions: true }
    });
    expect(probed.statusCode).toBe(200);
    expect(probed.json().capabilities.agentName).toBe("mock-acp-agent");
    expect(probed.json().capabilities.configOptions).toHaveLength(3);

    // 2. Create ACP Agent & verify runtime immutability
    const createdAgent = await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: acpAgentPayload("Mock ACP Bot", profile.id)
    });
    expect(createdAgent.statusCode).toBe(201);
    const acpAgent = createdAgent.json();

    // Cannot mutate ACP agent back to LLM
    const flipBack = await app.inject({
      method: "PATCH",
      url: `/api/agents/${acpAgent.id}`,
      payload: { execution: { ...acpAgent.execution, runtime: "llm" } }
    });
    expect(flipBack.statusCode).toBe(400);
    expect(flipBack.json().error.code).toBe("agent_runtime_immutable");

    // Cannot mutate LLM agent to ACP
    const llmAgentId = app.store.getSettings().defaultAgentId;
    const llmAgent = app.store.getAgent(llmAgentId)!;
    const flipForward = await app.inject({
      method: "PATCH",
      url: `/api/agents/${llmAgentId}`,
      payload: { execution: { ...llmAgent.execution, runtime: "acp", acp: { profileId: profile.id } } }
    });
    expect(flipForward.statusCode).toBe(400);
    expect(flipForward.json().error.code).toBe("agent_runtime_immutable");

    // 3. ACP tool catalog excludes 2A overlapping tools
    const catalogRes = await app.inject({ method: "GET", url: `/api/tools/catalog?agentId=${acpAgent.id}` });
    expect(catalogRes.statusCode).toBe(200);
    const catalogNames = (catalogRes.json() as Array<{ name: string }>).map((item) => item.name);
    expect(catalogNames).not.toContain("workspace_shell");
    expect(catalogNames).not.toContain("workspace_read_file");
    expect(catalogNames).toContain("memory_tool");

    // 4. Cannot start ACP conversation without workspacePath
    const noWs = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: { text: "hello", agentId: acpAgent.id }
    });
    expect(noWs.statusCode).toBe(400);
    expect(noWs.json().error.code).toBe("acp_workspace_required");

    // 5. Existing LLM conversation cannot switch to ACP agent
    const llmConv = app.store.createConversation({ agentId: llmAgentId });
    const mismatch = await app.inject({
      method: "PATCH",
      url: `/api/conversations/${llmConv.id}`,
      payload: { agentId: acpAgent.id }
    });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.code).toBe("conversation_runtime_mismatch");

    // 6. Start ACP conversation with workspacePath
    const started = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: { text: "hello", agentId: acpAgent.id, workspacePath: workspace }
    });
    expect(started.statusCode).toBe(202);
    const { conversation, generation } = started.json();
    const completed = await waitForStatus(app, generation.generationId, ["completed", "failed"]);
    expect(completed.status).toBe("completed");
    expect(completed.protocol).toBe("acp");
    expect(completed.context.strategy).toBe("acp-managed");
    expect(completed.context.acpPromptDelivery).toBe("none");
    expect(completed.usage.totalTokens).toBe(165);
    expect(completed.blocks.some((b: { type: string; content: string }) => b.type === "reasoning" && b.content.includes("Mock thinking"))).toBe(true);
    expect(completed.blocks.some((b: { type: string; content: string }) => b.type === "text" && b.content.includes("MOCK_OK:"))).toBe(true);

    // 7. Workspace & Agent are locked on existing ACP conversation
    const otherWorkspace = join(app.dir, "other-project");
    mkdirSync(otherWorkspace, { recursive: true });
    const lockWs = await app.inject({
      method: "PATCH",
      url: `/api/conversations/${conversation.id}`,
      payload: { workspacePath: otherWorkspace }
    });
    expect(lockWs.statusCode).toBe(400);
    expect(lockWs.json().error.code).toBe("acp_workspace_locked");

    const lockAgent = await app.inject({
      method: "PATCH",
      url: `/api/conversations/${conversation.id}`,
      payload: { agentId: llmAgentId }
    });
    expect(lockAgent.statusCode).toBe(400);
    expect(lockAgent.json().error.code).toBe("acp_agent_locked");

    // 8. Reset ACP session clears binding so next turn creates a new session
    const resetRes = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/acp/reset`,
      payload: {}
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().acpSessionBound).toBe(false);

    // 9. Deleting ACP conversation NEVER touches the user workspace!
    const delRes = await app.inject({ method: "DELETE", url: `/api/conversations/${conversation.id}` });
    expect(delRes.statusCode).toBe(204);
    expect(existsSync(workspace)).toBe(true);
    expect(readFileSync(importantFile, "utf8")).toBe("DO_NOT_DELETE");
  });

  it("bridges platform tools via loopback HTTP MCP with 2A boundary and handles interactive approval cleanly", async () => {
    const app = await createTestApp();
    const logPath = join(app.dir, "mock-bridge.log");
    const mockScript = createMockAcpAgentScript(app.dir, logPath);
    const workspace = join(app.dir, "ws");
    mkdirSync(workspace, { recursive: true });

    const profile = (await app.inject({
      method: "POST",
      url: "/api/acp/profiles",
      payload: { name: "Mock Bridge ACP", preset: "custom", command: process.execPath, args: [mockScript] }
    })).json();

    const acpAgent = (await app.inject({
      method: "POST",
      url: "/api/agents",
      payload: acpAgentPayload("Bridge Bot", profile.id)
    })).json();

    // Turn 1: ACP calls platform MCP tool `remember_memory` (auto-approved; 2A overlapping tools absent)
    const started = await app.inject({
      method: "POST",
      url: "/api/conversations/start",
      payload: { text: "CALL_PLATFORM_MEMORY", agentId: acpAgent.id, workspacePath: workspace }
    });
    expect(started.statusCode).toBe(202);
    const { conversation, generation } = started.json();
    const turn1 = await waitForStatus(app, generation.generationId, ["completed", "failed"]);
    expect(turn1.status).toBe("completed");
    const reply1 = turn1.blocks.find((b: { type: string }) => b.type === "text")?.content ?? "";
    expect(reply1).toContain("MEMORY_SAVED:");
    expect(reply1).toContain("OVERLAP_COUNT:0");
    expect(turn1.toolCalls.some((tc: { name: string; origin?: string }) => tc.name === "memory_tool" && tc.origin === "platform")).toBe(true);
    expect(app.store.listMemories().some((m) => m.content === "User prefers concise tests")).toBe(true);

    // Verify zero-noise: systemPrompt was NOT sent to session/new when appendInstructions was empty
    const logs = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const newSessionLog = logs.find((entry) => entry.method === "session/new");
    expect(newSessionLog.params.systemPrompt).toBeUndefined();

    // Turn 2: Native ACP tool requests permission -> waits for approval -> user approves -> resumes & finishes
    const msg2 = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/messages`,
      payload: { text: "REQUIRE_NATIVE_APPROVAL" }
    });
    expect(msg2.statusCode).toBe(202);
    const waiting = await waitForStatus(app, msg2.json().generationId, ["waiting-approval", "failed"]);
    expect(waiting.status).toBe("waiting-approval");
    const pendingCall = waiting.toolCalls.find((tc: { approvalState: string }) => tc.approvalState === "pending");
    expect(pendingCall).toBeDefined();
    expect(pendingCall.origin).toBe("acp-native");

    const approvedRes = await app.inject({
      method: "POST",
      url: `/api/tool-calls/${pendingCall.id}/approval`,
      payload: { approved: true }
    });
    expect(approvedRes.statusCode).toBe(200);
    expect(approvedRes.json().resumed).toBe(true);

    const turn2 = await waitForStatus(app, msg2.json().generationId, ["completed", "failed"]);
    expect(turn2.status).toBe("completed");
    const reply2 = turn2.blocks.find((b: { type: string }) => b.type === "text")?.content ?? "";
    expect(reply2).toBe("NATIVE_APPROVED_DONE");

    // Turn 3: ACP calls approval-required platform tool directly (skipping session/request_permission)
    // MCP Bridge must enforce llm-chat ToolPolicy approval itself and deny cleanly when user rejects!
    const msg3 = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversation.id}/messages`,
      payload: { text: "CALL_PLATFORM_DELETE_NO_PERM" }
    });
    expect(msg3.statusCode).toBe(202);
    const waiting3 = await waitForStatus(app, msg3.json().generationId, ["waiting-approval", "failed"]);
    expect(waiting3.status).toBe("waiting-approval");
    const pendingPlatform = waiting3.toolCalls.find((tc: { approvalState: string }) => tc.approvalState === "pending");
    expect(pendingPlatform).toBeDefined();
    expect(pendingPlatform.origin).toBe("platform");
    expect(pendingPlatform.name).toBe("memory_tool");

    const deniedRes = await app.inject({
      method: "POST",
      url: `/api/tool-calls/${pendingPlatform.id}/approval`,
      payload: { approved: false, reason: "Keep memory" }
    });
    expect(deniedRes.statusCode).toBe(200);
    expect(deniedRes.json().resumed).toBe(true);

    const turn3 = await waitForStatus(app, msg3.json().generationId, ["completed", "failed"]);
    expect(turn3.status).toBe("completed");
    const reply3 = turn3.blocks.find((b: { type: string }) => b.type === "text")?.content ?? "";
    expect(reply3).toContain("PLATFORM_DELETE_RESULT:ERROR:");
    expect(app.store.listMemories().some((m) => m.content === "User prefers concise tests")).toBe(true);
  });

  it("migrates a v53 SQLite database cleanly to v54 without losing existing data", () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-chat-acp-v53-"));
    dirs.push(dir);
    const dbPath = join(dir, "state.sqlite");

    // Seed a database with existing data (MCP server, memory, image session, client submission),
    // then roll back v54 schema objects + PRAGMA user_version = 53 to simulate production v53.
    const initial = new Store(dbPath);
    const mcp = initial.createMcpServer({ name: "Legacy MCP", url: "https://example.com/mcp", enabled: true });
    const memory = initial.createMemory("Existing v53 memory");
    const imageSession = initial.createImageSession({ title: "v53 Studio" });
    initial.sqlite.prepare(
      "INSERT INTO client_submissions (scope, id, fingerprint, response_json) VALUES (?, ?, ?, ?)"
    ).run("start", "sub-v53", "fp-v53", "{}");
    initial.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE conversation_acp_sessions;
      DROP TABLE acp_profiles;
      ALTER TABLE mcp_servers DROP COLUMN acp_passthrough;
      ALTER TABLE mcp_servers DROP COLUMN detected_transport;
      ALTER TABLE generation_tool_calls DROP COLUMN origin;
      PRAGMA user_version = 53;
    `);
    raw.close();

    // Reopen with Store — must migrate v53 -> v54 cleanly and preserve all v53 rows
    const migrated = new Store(dbPath);
    try {
      const version = (migrated.sqlite.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      expect(version).toBe(54);
      const servers = migrated.listMcpServers();
      expect(servers).toHaveLength(1);
      expect(servers[0]!.id).toBe(mcp.id);
      expect(servers[0]!.name).toBe("Legacy MCP");
      expect(servers[0]!.acpPassthrough).toBe(false);
      expect(servers[0]!.detectedTransport).toBeNull();
      expect(migrated.listMemories().some((item) => item.id === memory.id && item.content === "Existing v53 memory")).toBe(true);
      expect(migrated.listImageSessions().some((item) => item.id === imageSession.id && item.title === "v53 Studio")).toBe(true);
      expect(migrated.listAcpProfiles()).toEqual([]);
      const submission = migrated.sqlite.prepare("SELECT fingerprint FROM client_submissions WHERE id = ?").get("sub-v53") as { fingerprint: string } | undefined;
      expect(submission?.fingerprint).toBe("fp-v53");
    } finally {
      migrated.close();
    }
  });
});
