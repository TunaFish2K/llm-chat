import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, api, endpoints, onAuthRequired } from "./api";
import { offlineStore } from "./offline-history";
import { channelToken, SERVER_CHANNELS_KEY } from "./server-channel";

function mockResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("api client", () => {
  it("uses the transactional batch endpoint on a current backend", async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(200, [{ id: "one", enabled: true }]));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.setModelsEnabled({ modelIds: ["one"], enabled: true })).resolves.toEqual([{ id: "one", enabled: true }]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/models/batch-enable");
  });

  it("falls back to deduplicated serial writes when the old backend has no batch route", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(404, { error: { code: "not_found" } }))
      .mockResolvedValueOnce(mockResponse(200, { id: "one", enabled: false }))
      .mockResolvedValueOnce(mockResponse(200, { id: "two", enabled: false }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.setModelsEnabled({ modelIds: ["one", "one", "two"], enabled: false })).resolves.toEqual([
      { id: "one", enabled: false }, { id: "two", enabled: false }
    ]);
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init.method])).toEqual([
      ["/api/models/batch-enable", "POST"], ["/api/models/one", "PATCH"], ["/api/models/two", "PATCH"]
    ]);
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ enabled: false });
  });

  it.each([[401, "authentication_required"], [404, "model_not_found"], [500, "internal_error"]])(
    "does not retry a batch error %s/%s as individual writes", async (status, code) => {
      const fetchMock = vi.fn().mockResolvedValue(mockResponse(status as number, { error: { code } }));
      vi.stubGlobal("fetch", fetchMock);
      await expect(endpoints.setModelsEnabled({ modelIds: ["one"], enabled: true })).rejects.toMatchObject({ status, code });
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  );

  it("stops legacy writes on failure and reports it instead of claiming batch success", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(404, { error: { code: "not_found" } }))
      .mockResolvedValueOnce(mockResponse(200, { id: "one", enabled: false }))
      .mockResolvedValueOnce(mockResponse(404, { error: { code: "model_not_found" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.setModelsEnabled({ modelIds: ["one", "two", "three"], enabled: false })).rejects.toMatchObject({ code: "model_not_found" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("disables only newly discovered enabled models on an old backend", async () => {
    const result = { discovered: 3, created: [{ id: "new", enabled: true }, { id: "disabled", enabled: false }],
      updated: [{ id: "existing", enabled: true }], skipped: 0, unmatched: 0, warnings: [] };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(mockResponse(200, result))
      .mockResolvedValueOnce(mockResponse(404, { error: { code: "not_found" } }))
      .mockResolvedValueOnce(mockResponse(200, { id: "new", enabled: false }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.discoverModels("provider")).resolves.toMatchObject({
      created: [{ id: "new", enabled: false }, { id: "disabled", enabled: false }], updated: result.updated
    });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ modelIds: ["new"], enabled: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("makes no extra writes when discovery already defaults to disabled", async () => {
    const result = { discovered: 1, created: [{ id: "new", enabled: false }], updated: [], skipped: 0, unmatched: 0, warnings: [] };
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(200, result));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.discoverModels("provider")).resolves.toEqual(result);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("attempts reads and writes even when both connection telemetry sources say offline", async () => {
    offlineStore.set({ offline: true });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const network = vi.fn().mockImplementation(async () => mockResponse(200, { ok: true }));
    vi.stubGlobal("fetch", network);
    for (const operation of [api.get, api.post, api.put, api.patch, api.delete]) {
      offlineStore.set({ offline: true });
      await expect(operation("/api/independent-command")).resolves.toEqual({ ok: true });
    }
    expect(network).toHaveBeenCalledTimes(5);
  });
  it("parses JSON responses for GET requests", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(mockResponse(200, { ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(api.get("/api/health")).resolves.toEqual({ ok: true });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe("GET");
    expect(init.headers).not.toHaveProperty("x-llm-chat-request");
  });

  it("sends the mutation marker header on writes", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(mockResponse(200, { ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    await api.post("/api/conversations", { agentId: "x" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/conversations");
    expect(init.headers).toMatchObject({ "x-llm-chat-request": "1", "content-type": "application/json" });
    expect(init.body).toBe(JSON.stringify({ agentId: "x" }));
  });

  it("maps server error payloads to ApiRequestError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockResponse(404, { error: { code: "conversation_not_found", message: "会话不存在" } }))
    );
    const error = await api.get("/api/conversations/nope").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).code).toBe("conversation_not_found");
    expect((error as ApiRequestError).status).toBe(404);
  });

  it("emits auth-required only for authentication_required 401s", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        mockResponse(401, { error: { code: "authentication_required", message: "请输入访问密码" } })
      )
    );
    const listener = vi.fn();
    const off = onAuthRequired(listener);
    await expect(api.get("/api/settings")).rejects.toMatchObject({ code: "authentication_required" });
    expect(listener).toHaveBeenCalledOnce();
    off();
  });

  it("keeps wrong-password 401s local without triggering global auth loss", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(mockResponse(401, { error: { code: "password_invalid", message: "密码错误" } }))
    );
    const listener = vi.fn();
    const off = onAuthRequired(listener);
    const error = await api.post("/api/auth/login", { password: "wrong" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).code).toBe("password_invalid");
    expect((error as ApiRequestError).message).toBe("密码错误");
    expect(listener).not.toHaveBeenCalled();
    off();
  });

  it("treats network failures as ApiRequestError with status 0", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    const error = await api.get("/api/settings").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).status).toBe(0);
    expect((error as ApiRequestError).code).toBe("network_error");
  });

  it("handles empty, malformed, and non-Error responses", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })));
    await expect(api.delete("/api/item")).resolves.toBeUndefined();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("not-json", { status: 200 })));
    await expect(api.get("/api/item")).rejects.toMatchObject({ code: "invalid_response" });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(mockResponse(500, undefined)));
    await expect(api.get("/api/item")).rejects.toMatchObject({ code: "request_failed", status: 500 });

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue("offline"));
    await expect(api.get("/api/item")).rejects.toMatchObject({ code: "network_error", message: expect.stringContaining("无法连接到服务器") });
    vi.stubGlobal("navigator", { ...navigator, onLine: false });
    await expect(api.get("/api/item")).rejects.toMatchObject({ code: "network_offline", message: "设备已离线，请检查网络连接" });
    vi.unstubAllGlobals();
  });

  it("uploads a raw file with encoded metadata and maps upload errors", async () => {
    const asset = {
      id: "00000000-0000-4000-8000-000000000001",
      fileName: "报告.txt",
      mimeType: "text/plain",
      kind: "file",
      byteSize: 4,
      sha256: "a".repeat(64),
      url: `/api/files/00000000-0000-4000-8000-000000000001?v=${"a".repeat(64)}`,
      createdAt: 1
    };
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(201, asset));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["test"], "报告.txt", { type: "text/plain" });
    await expect(endpoints.uploadFile(file)).resolves.toEqual(asset);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/files");
    expect(init).toMatchObject({ method: "POST", body: file });
    expect(init.headers).toMatchObject({
      "content-type": "application/octet-stream",
      "x-llm-chat-request": "1",
      "x-file-name": encodeURIComponent("报告.txt"),
      "x-file-type": "text/plain"
    });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(mockResponse(413, {
      error: { code: "file_too_large", message: "文件过大" }
    })));
    await expect(endpoints.uploadFile(file)).rejects.toMatchObject({
      status: 413, code: "file_too_large", message: "文件过大"
    });
  });

  it("persists an Agent model selection without editing the Agent configuration", async () => {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(200, { id: "agent", lastSelectedModelId: "model" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(endpoints.selectAgentModel("agent", "model")).resolves.toMatchObject({ lastSelectedModelId: "model" });
    expect(fetchMock).toHaveBeenCalledWith("/api/agents/agent/model-selection", expect.objectContaining({
      method: "PATCH", body: JSON.stringify({ modelId: "model" }),
      headers: expect.objectContaining({ "x-llm-chat-request": "1" })
    }));
  });

  it("keeps every endpoint wrapper wired to the request client", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, { created: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const value = {} as never;
    const calls = [
      () => endpoints.login("password"),
      () => endpoints.logout(),
      () => endpoints.changePassword("password"),
      () => endpoints.bootstrap(),
      () => endpoints.bootstrap("conversation/id"),
      () => endpoints.settings(),
      () => endpoints.updateSettings(value),
      () => endpoints.agents(),
      () => endpoints.agent("agent"),
      () => endpoints.createAgent(value),
      () => endpoints.updateAgent("agent", value),
      () => endpoints.deleteAgent("agent"),
      () => endpoints.importAgent("card.json", "e30="),
      () => endpoints.setAgentAvatar("agent", "avatar.png", "eA=="),
      () => endpoints.deleteAgentAvatar("agent"),
      () => endpoints.importRoleplayPreset("agent", "preset.json", "e30="),
      () => endpoints.toolSettings(),
      () => endpoints.serviceSettings(),
      () => endpoints.searchConversations("text & title"),
      () => endpoints.updateServiceSettings(value),
      () => endpoints.queueState("conversation"),
      () => endpoints.resumeQueue("conversation"),
      () => endpoints.updateToolSettings(value),
      () => endpoints.toolCatalog(),
      () => endpoints.plugins(),
      () => endpoints.installPlugin("/plugin"),
      () => endpoints.configurePlugin("plugin", {}, {}),
      () => endpoints.reloadPlugin("plugin"),
      () => endpoints.unloadPlugin("plugin"),
      () => endpoints.removePlugin("plugin"),
      () => endpoints.skills(),
      () => endpoints.discoverSkills(),
      () => endpoints.installSkill("/skill"),
      () => endpoints.reloadSkill("skill"),
      () => endpoints.removeSkill("skill"),
      () => endpoints.memories(),
      () => endpoints.mcpServers(),
      () => endpoints.createMcpServer(value),
      () => endpoints.updateMcpServer("mcp", value),
      () => endpoints.deleteMcpServer("mcp"),
      () => endpoints.testMcpServer("mcp"),
      () => endpoints.connections(),
      () => endpoints.createConnection(value),
      () => endpoints.updateConnection("connection", value),
      () => endpoints.deleteConnection("connection"),
      () => endpoints.connectionBalance("connection"),
      () => endpoints.connectionBalance("connection", true),
      () => endpoints.testConnection("connection"),
      () => endpoints.discoverModels("connection"),
      () => endpoints.models(),
      () => endpoints.models("connection/id"),
      () => endpoints.createModel(value),
      () => endpoints.updateModel("model", value),
      () => endpoints.deleteModel("model"),
      () => endpoints.conversations(),
      () => endpoints.createConversation({ agentId: "agent" }),
      () => endpoints.startConversation({ agentId: "agent", text: "hello" }),
      () => endpoints.conversation("conversation"),
      () => endpoints.updateConversation("conversation", {}),
      () => endpoints.conversationRoleplayState("conversation"),
      () => endpoints.updateConversationRoleplayState("conversation", {}),
      () => endpoints.deleteConversation("conversation"),
      () => endpoints.forkConversation("conversation", { mode: "continue", throughMessageId: null }),
      () => endpoints.contextSummary("conversation"),
      () => endpoints.compactContext("conversation"),
      () => endpoints.messages("conversation"),
      () => endpoints.imageGenerations("conversation"),
      () => endpoints.startImageGeneration("conversation", value),
      () => endpoints.imageGeneration("conversation", "job"),
      () => endpoints.cancelImageGeneration("conversation", "job"),
      () => endpoints.retryImageGeneration("conversation", "job"),
      () => endpoints.imageModels(),
      () => endpoints.imageSessions(),
      () => endpoints.imageSession("session"),
      () => endpoints.createImageSession({ title: "Concept", draft: { prompt: "coast" } }),
      () => endpoints.updateImageSession("session", { title: "Updated" }),
      () => endpoints.deleteImageSession("session"),
      () => endpoints.attachImageSessionAssets("session", ["asset"]),
      () => endpoints.createImageSessionNode("session", value),
      () => endpoints.rerunImageSessionNode("session", "node", "job"),
      () => endpoints.selectImageSessionVersion("session", "node", "job"),
      () => endpoints.deleteImageSessionNode("session", "node"),
      () => endpoints.deleteImageSessionVersion("session", "node", "job"),
      () => endpoints.cancelImageSessionGeneration("job"),
      () => endpoints.retryImageSessionGeneration("job"),
      () => endpoints.uploadImage("image.png", "aW1hZ2U="),
      () => endpoints.sendMessage("conversation", "hello"),
      () => endpoints.queuedMessages("conversation"),
      () => endpoints.enqueueMessage("conversation", "next", ["asset"]),
      () => endpoints.deleteQueuedMessage("conversation", "queued"),
      () => endpoints.deleteQueuedMessage("conversation"),
      () => endpoints.retryGeneration("conversation", "message"),
      () => endpoints.selectGeneration("conversation", "message", "generation"),
      () => endpoints.cancelGeneration("conversation", "generation"),
      () => endpoints.generation("conversation", "generation"),
      () => endpoints.resolveToolCall("conversation", "tool", true),
      () => endpoints.resolveToolCall("conversation", "tool", false, "reason"),
      () => endpoints.backgroundTasks(),
      () => endpoints.backgroundTasks("conversation"),
      () => endpoints.backgroundTasks(undefined, "all"),
      () => endpoints.backgroundTask("task"),
      () => endpoints.backgroundTaskOutput("task", 42),
      () => endpoints.stopBackgroundTask("task", "done"),
      () => endpoints.resizeBackgroundTask("task", 120, 40),
      () => endpoints.listDirectories(),
      () => endpoints.listDirectories(""),
      () => endpoints.listDirectories("/workspace path"),
      () => endpoints.createDirectory("/workspace/new"),
      () => endpoints.validatePath("/workspace")
    ];
    await Promise.all(calls.map((call) => call()));
    expect(fetchMock).toHaveBeenCalledTimes(calls.length);
    const urls = fetchMock.mock.calls.map((args) => (args as unknown as [string])[0]);
    expect(urls).toContain("/api/bootstrap?conversationId=conversation%2Fid");
    expect(urls).toContain("/api/background-tasks?scope=all");
    expect(urls).toContain("/api/filesystem/directories?path=%2Fworkspace%20path");
    expect(urls).toContain("/api/filesystem/directories?path=");
    expect(urls.filter((url) => url === "/api/conversations/conversation/context/compact")).toHaveLength(2);
  });
});

it("loads container environments and scopes stop/reset operations to their conversation", async () => {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(mockResponse(200, [])));
  vi.stubGlobal("fetch", fetchMock);
  await endpoints.containerEngines();
  await endpoints.conversationEnvironments("chat");
  await endpoints.stopEnvironment("chat", "env");
  await endpoints.stopEnvironment("chat", "env", true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/api/container-engines", "/api/conversations/chat/environments",
    "/api/conversations/chat/environments/env/stop", "/api/conversations/chat/environments/env/stop"
  ]);
  expect(JSON.parse(fetchMock.mock.calls[2]![1].body)).toEqual({ reset: false });
  expect(JSON.parse(fetchMock.mock.calls[3]![1].body)).toEqual({ reset: true });
});

it("sends resource download settings and cache actions with the request header", async () => {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(mockResponse(200, { ok: true })));
  vi.stubGlobal("fetch", fetchMock);
  await endpoints.containerResources();
  await endpoints.setContainerResourceNode("tuna");
  await endpoints.downloadContainerResources(["plugin:software:extra"]);
  await endpoints.cancelContainerResourceJob("job");
  await endpoints.clearContainerResourceCache();
  const writes = fetchMock.mock.calls.filter(([, init]) => init.method !== "GET");
  expect(writes.every(([, init]) => init.headers["x-llm-chat-request"] === "1")).toBe(true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    "/api/container-resources", "/api/container-resources/settings", "/api/container-resources/download",
    "/api/container-resources/jobs/job/cancel", "/api/container-resources/cache"
  ]);
  expect(JSON.parse(writes[0]![1].body)).toEqual({ node: "tuna" });
  expect(JSON.parse(writes[1]![1].body)).toEqual({ ids: ["plugin:software:extra"] });
});

it("sends explicit empty JSON objects for bodyless POST endpoints while keeping DELETE bodyless", async () => {
  const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(mockResponse(200, { ok: true, created: [] })));
  vi.stubGlobal("fetch", fetchMock);
  const postCalls = [
    () => endpoints.cancelGeneration("conversation", "generation"),
    () => endpoints.discoverModels("connection"),
    () => endpoints.logoutIdentityProvider(),
    () => endpoints.cancelContainerResourceJob("job"),
    () => endpoints.logout(),
    () => endpoints.reloadPlugin("plugin"),
    () => endpoints.unloadPlugin("plugin"),
    () => endpoints.discoverSkills(),
    () => endpoints.reloadSkill("skill"),
    () => endpoints.testMcpServer("mcp"),
    () => endpoints.testConnection("connection")
  ];
  for (const call of postCalls) await call();
  expect(fetchMock).toHaveBeenCalledTimes(postCalls.length);
  for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
    expect(init.method, url).toBe("POST");
    expect(init.body, url).toBe("{}");
    expect(init.headers, url).toMatchObject({ "content-type": "application/json", "x-llm-chat-request": "1" });
  }

  fetchMock.mockClear();
  await endpoints.deleteQueuedMessage("conversation", "item");
  await endpoints.deleteMemory(4);
  for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
    expect(init.method, url).toBe("DELETE");
    expect(init.body, url).toBeNull();
    expect(init.headers as Record<string, string>, url).not.toHaveProperty("content-type");
  }
});

it("disables automatic retries for long-running endpoints", async () => {
  const calls = [
    () => endpoints.compactContext("conversation"),
    () => endpoints.installPlugin("/plugin"),
    () => endpoints.reloadPlugin("plugin"),
    () => endpoints.discoverModels("connection"),
    () => endpoints.testConnection("connection"),
    () => endpoints.testMcpServer("mcp")
  ];
  for (const call of calls) {
    const fetchMock = vi.fn().mockResolvedValue(mockResponse(503, { error: { code: "upstream_busy", message: "busy" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(call()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledOnce();
  }
});

it("stores, rotates, and clears the channel bearer token on login, password change, and logout", async () => {
  const channel = "http://other.example:4000";
  localStorage.setItem(SERVER_CHANNELS_KEY, JSON.stringify({ channels: [channel], active: channel, boundServerId: "srv" }));
  window.dispatchEvent(new StorageEvent("storage", { key: SERVER_CHANNELS_KEY }));
  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith("/api/identity")) return mockResponse(200, { id: "srv" });
    if (url.endsWith("/api/auth/login")) return mockResponse(200, { ok: true, token: "tok-a" });
    if (url.endsWith("/api/auth/password")) return mockResponse(200, { ok: true, sessionsRevoked: 1, token: "tok-b" });
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetchMock);
  await endpoints.login("pw");
  expect(channelToken(channel)).toBe("tok-a");
  await endpoints.changePassword("pw2");
  expect(channelToken(channel)).toBe("tok-b");
  await endpoints.logout();
  expect(channelToken(channel)).toBeNull();
});
