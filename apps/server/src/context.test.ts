import { updateDefaultAgentExecution } from "./test-helpers";
import { adapterFor, prepareMessages, type ProviderAdapter, type ProviderEvent } from "@llm-chat/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContext, compactConversationContext, ContextError, estimateTokens, isContextOverflowError } from "./context";
import { providerRequestContext } from "./provider-context";
import type { Store } from "./database";
import { cleanupStores, createStore as createTestStore, seedModel } from "./test-helpers";

vi.mock("@llm-chat/providers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@llm-chat/providers")>(),
  adapterFor: vi.fn()
}));

afterEach(() => {
  vi.mocked(adapterFor).mockReset();
  cleanupStores();
});

function createStore(): Store {
  const store = createTestStore();
  updateDefaultAgentExecution(store, { baseSystemPrompt: "" });
  return store;
}

function completeTurn(store: Store, conversationId: string, user: string, assistant: string) {
  const created = store.createMessageGeneration(conversationId, user);
  store.setGenerationRunning(created.generationId);
  store.updateGenerationBlock(created.generationId, 1, "text", assistant, true);
  store.finishGeneration(created.generationId, "completed", { stopReason: "stop" });
  return created;
}

function summaryAdapter(events: ProviderEvent[]): ProviderAdapter {
  return {
    protocol: "openai-chat",
    listModels: async () => [],
    async *stream() {
      for (const event of events) yield event;
    }
  };
}

describe("context builder", () => {
  it("uses character-class estimates and fixed message overhead", () => {
    expect(estimateTokens("", [])).toBe(12);
    expect(estimateTokens("中文测试", [])).toBeGreaterThan(estimateTokens("test", []));
    expect(estimateTokens("", [{ role: "user", text: "中文测试" }])).toBeGreaterThan(4);
    expect(estimateTokens("", [{ role: "user", text: "a long english sentence" }])).toBeGreaterThan(6);
    expect(estimateTokens("system", [{ role: "user", text: "x" }, { role: "assistant", text: "y" }]))
      .toBeGreaterThan(estimateTokens("", [{ role: "user", text: "xy" }]));
  });

  it("returns full context without requiring a context window", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const model = store.updateModel(seeded.model.id, { contextWindow: null })!;
    const conversation = store.createConversation({ systemPrompt: "system", contextPolicy: "full" });
    completeTurn(store, conversation.id, "question", "answer");
    const latest = store.createMessageGeneration(conversation.id, "latest");
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built).toMatchObject({
      messages: [{ role: "user", text: "question" }, { role: "assistant", text: "answer" }, { role: "user", text: "latest" }],
      metadata: { policy: "full", omittedMessages: 0, summaryUsed: false }
    });
    expect(built.systemPrompt).toContain("名称：默认助手");
    expect(built.metadata.estimatedInputTokens).toBe(estimateTokens(built.systemPrompt, built.messages));
    store.close();
  });

  it("exposes ordinary attachments as escaped sandbox metadata without sending their bytes", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const asset = store.createFileAsset({
      sha256: "a".repeat(64),
      fileName: "notes & instructions.txt",
      mimeType: "text/plain",
      kind: "file",
      byteSize: 17,
      storageKey: "not-read-by-context"
    });
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "full" });
    const latest = store.createMessageGeneration(conversation.id, "请检查附件", [asset.id]);
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, seeded.model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    const text = built.messages.at(-1)?.text ?? "";
    expect(text).toContain('<attached_files trust="untrusted" workspace="attachments">');
    expect(text).toContain('name="notes &amp; instructions.txt"');
    expect(text).toContain(`path="incoming/${latest.userMessageId}/${asset.id}-notes &amp; instructions.txt"`);
    expect(text).not.toContain("not-read-by-context");
    expect(text).not.toContain("workspace_publish_image");
    expect(built.messages.at(-1)?.images).toBeUndefined();
    store.close();
  });

  it("points image file attachments at workspace_publish_image", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const asset = store.createFileAsset({
      sha256: "b".repeat(64),
      fileName: "proof.jpg",
      mimeType: "image/jpeg",
      kind: "file",
      byteSize: 17,
      storageKey: "not-read-by-context"
    });
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "full" });
    const latest = store.createMessageGeneration(conversation.id, "解释一下", [asset.id]);
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, seeded.model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    const text = built.messages.at(-1)?.text ?? "";
    expect(text).toContain(`path="incoming/${latest.userMessageId}/${asset.id}-proof.jpg"`);
    expect(text).toMatch(/<\/attached_files>\n\[图片附件只提供路径；.*workspace_publish_image/);
    store.close();
  });

  it("returns unchanged trim context when it fits", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "trim" });
    const latest = store.createMessageGeneration(conversation.id, "latest");
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, seeded.model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built.metadata).toMatchObject({ policy: "trim", omittedMessages: 0, summaryUsed: false });
    expect(built.messages).toEqual([{ role: "user", text: "latest" }]);
    store.close();
  });

  it("applies Agent-owned prompt regex without changing stored message text", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const agent = store.getAgent(store.getSettings().defaultAgentId)!;
    store.updateAgent(agent.id, {
      roleplay: {
        ...agent.roleplay,
        enabled: true,
        regexScripts: [{
          id: "redact", name: "Redact", enabled: true, pattern: "token-[0-9]+", replacement: "token-[hidden]",
          flags: "gu", scopes: ["user_prompt"], runOnEdit: false, importWarning: null
        }]
      }
    });
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "full" });
    const latest = store.createMessageGeneration(conversation.id, "use token-1234");
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, seeded.model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built.messages.at(-1)?.text).toBe("use token-[hidden]");
    expect(store.listMessages(conversation.id)[0]?.text).toBe("use token-1234");
    store.close();
  });

  it("trims complete old turns, including tool results, while preserving the latest user message", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const model = store.updateModel(seeded.model.id, { contextWindow: 512 })!;
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "trim" });
    const first = completeTurn(store, conversation.id, "old question".repeat(45), "old answer".repeat(45));
    store.upsertToolCall(first.generationId, { id: "call", name: "lookup", arguments: "{}" }, 0, 0, false);
    store.updateToolCall("call", { approvalState: "completed", output: "tool output" });
    completeTurn(store, conversation.id, "middle question".repeat(45), "middle answer".repeat(45));
    const latest = store.createMessageGeneration(conversation.id, "latest question");
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built.metadata.omittedMessages).toBeGreaterThan(0);
    expect(built.messages.at(-1)?.text).toBe("latest question");
    expect(built.messages[0]?.role).toBe("user");
    expect(built.messages.some((message) => message.role === "tool")).toBe(false);
    store.close();
  });

  it("reports missing windows and invalid budgets, and delegates oversized single turns to upstream", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "trim" });
    const latest = store.createMessageGeneration(conversation.id, "x".repeat(2_000));
    const record = store.getGenerationRecord(latest.generationId)!;
    const connection = store.getConnection(seeded.connection.id)!;
    const missing = store.updateModel(seeded.model.id, { contextWindow: null })!;
    await expect(buildContext(store, record, missing, connection, new AbortController().signal))
      .rejects.toMatchObject({ code: "context_window_required" });
    const invalid = store.updateModel(seeded.model.id, { contextWindow: 300 })!;
    await expect(buildContext(store, record, invalid, connection, new AbortController().signal))
      .rejects.toMatchObject({ code: "context_budget_invalid" });
    const inputLimited = store.updateModel(seeded.model.id, { contextWindow: 8_192, maxInputTokens: 200 })!;
    await expect(buildContext(store, record, inputLimited, connection, new AbortController().signal))
      .rejects.toMatchObject({ code: "context_budget_invalid" });
    const small = store.updateModel(seeded.model.id, { contextWindow: 512, maxInputTokens: null })!;
    const trimmed = await buildContext(store, record, small, connection, new AbortController().signal);
    expect(trimmed.messages).toEqual([{ role: "user", text: "x".repeat(2_000) }]);
    expect(trimmed.metadata.estimatedInputTokens).toBeGreaterThan(256);

    const fullConversation = store.createConversation({ systemPrompt: "", contextPolicy: "full" });
    const fullTurn = store.createMessageGeneration(fullConversation.id, "x".repeat(2_000));
    const fullBuilt = await buildContext(
      store, store.getGenerationRecord(fullTurn.generationId)!, small, connection, new AbortController().signal
    );
    expect(fullBuilt.metadata.policy).toBe("full");
    expect(fullBuilt.metadata.estimatedInputTokens).toBeGreaterThan(256);
    store.close();
  });

  it("summarizes old turns, saves usage, and returns summary metadata", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const model = store.updateModel(seeded.model.id, { contextWindow: 512 })!;
    const conversation = store.createConversation({ systemPrompt: "original", contextPolicy: "summarize" });
    completeTurn(store, conversation.id, "old q".repeat(90), "old a".repeat(90));
    completeTurn(store, conversation.id, "middle q".repeat(70), "middle a".repeat(70));
    const latest = store.createMessageGeneration(conversation.id, "latest");
    vi.mocked(adapterFor).mockReturnValue(summaryAdapter([
      { type: "block", index: 1, blockType: "text", content: " compact summary ", complete: true },
      { type: "usage", usage: { inputTokens: 12, outputTokens: 3 } },
      { type: "complete", stopReason: "stop" }
    ]));
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built.systemPrompt).toContain("[较早对话摘要]\ncompact summary");
    expect(built.messages.at(-1)?.text).toBe("latest");
    expect(built.metadata).toMatchObject({ policy: "summarize", summaryUsed: true });
    expect(built.metadata.omittedMessages).toBeGreaterThan(0);
    expect(store.getLatestSummary(conversation.id)).toMatchObject({ text: "compact summary" });
    const usage = store.sqlite.prepare("SELECT usage_json FROM context_summaries WHERE conversation_id = ?").get(conversation.id) as { usage_json: string };
    expect(JSON.parse(usage.usage_json)).toEqual({ inputTokens: 12, outputTokens: 3 });
    expect(adapterFor).toHaveBeenCalledWith("openai-chat");
    store.close();
  });

  it("uses automatic summary with trim fallback and supports manual compaction checkpoints", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const model = store.updateModel(seeded.model.id, { contextWindow: 512, protocol: "openai-responses" })!;
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "auto" });
    completeTurn(store, conversation.id, "first question".repeat(25), "first answer".repeat(25));
    completeTurn(store, conversation.id, "second question", "second answer");
    completeTurn(store, conversation.id, "third question", "third answer");
    vi.mocked(adapterFor).mockReturnValue(summaryAdapter([
      { type: "block", index: 1, blockType: "text", content: "manual checkpoint", complete: true },
      { type: "usage", usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } },
      { type: "complete", stopReason: "stop" }
    ]));

    const checkpoint = await compactConversationContext(store, conversation.id, new AbortController().signal);
    expect(checkpoint).toMatchObject({ text: "manual checkpoint", usage: { totalTokens: 10 } });
    expect(adapterFor).toHaveBeenCalledWith("openai-responses");
    expect(await compactConversationContext(store, conversation.id, new AbortController().signal)).toEqual(checkpoint);

    const latest = store.createMessageGeneration(conversation.id, "latest question");
    vi.mocked(adapterFor).mockReturnValue({
      protocol: "openai-chat", listModels: async () => [],
      async *stream() { throw new Error("summary unavailable"); }
    });
    const built = await buildContext(
      store, store.getGenerationRecord(latest.generationId)!, model,
      store.getConnection(seeded.connection.id)!, new AbortController().signal
    );
    expect(built.metadata).toMatchObject({ policy: "auto" });
    expect(["summary", "trim", "raw"]).toContain(built.metadata.strategy);
    store.close();
  });

  it("does not persist a partial manual checkpoint when compaction fails", async () => {
    const store = createStore();
    seedModel(store);
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "auto" });
    completeTurn(store, conversation.id, "first", "one");
    completeTurn(store, conversation.id, "second", "two");
    completeTurn(store, conversation.id, "third", "three");
    vi.mocked(adapterFor).mockReturnValue({
      protocol: "openai-chat", listModels: async () => [],
      async *stream() { throw new Error("manual summary failed"); }
    });
    await expect(compactConversationContext(store, conversation.id, new AbortController().signal))
      .rejects.toThrow("manual summary failed");
    expect(store.getLatestSummary(conversation.id)).toBeUndefined();
    store.close();
  });

  it("rejects empty and failed summaries without persisting metadata", async () => {
    const setup = () => {
      const store = createStore();
      const seeded = seedModel(store);
      const model = store.updateModel(seeded.model.id, { contextWindow: 512 })!;
      const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "summarize" });
      completeTurn(store, conversation.id, "old".repeat(120), "answer".repeat(70));
      completeTurn(store, conversation.id, "second".repeat(120), "answer".repeat(70));
      const latest = store.createMessageGeneration(conversation.id, "latest");
      return { store, seeded, model, conversation, latest };
    };
    const empty = setup();
    vi.mocked(adapterFor).mockReturnValue(summaryAdapter([{ type: "complete", stopReason: "stop" }]));
    await expect(buildContext(
      empty.store, empty.store.getGenerationRecord(empty.latest.generationId)!, empty.model,
      empty.store.getConnection(empty.seeded.connection.id)!, new AbortController().signal
    )).rejects.toMatchObject({ code: "summary_empty" });
    expect(empty.store.getLatestSummary(empty.conversation.id)).toBeUndefined();
    empty.store.close();

    const failed = setup();
    vi.mocked(adapterFor).mockReturnValue({
      protocol: "openai-chat", listModels: async () => [],
      async *stream() { throw new Error("summary failed"); }
    });
    await expect(buildContext(
      failed.store, failed.store.getGenerationRecord(failed.latest.generationId)!, failed.model,
      failed.store.getConnection(failed.seeded.connection.id)!, new AbortController().signal
    )).rejects.toThrow("summary failed");
    expect(failed.store.getLatestSummary(failed.conversation.id)).toBeUndefined();
    failed.store.close();
  });

  it("propagates aborts from summary generation", async () => {
    const store = createStore();
    const seeded = seedModel(store);
    const model = store.updateModel(seeded.model.id, { contextWindow: 512 })!;
    const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "summarize" });
    completeTurn(store, conversation.id, "old".repeat(50), "answer".repeat(30));
      completeTurn(store, conversation.id, "second".repeat(60), "answer".repeat(30));
    const latest = store.createMessageGeneration(conversation.id, "latest");
    vi.mocked(adapterFor).mockReturnValue({
      protocol: "openai-chat", listModels: async () => [],
      async *stream(request) {
        if (request.signal.aborted) throw new DOMException("aborted", "AbortError");
        yield { type: "complete", stopReason: "stop" } as const;
      }
    });
    const controller = new AbortController();
    controller.abort();
    await expect(buildContext(
      store, store.getGenerationRecord(latest.generationId)!, model,
      store.getConnection(seeded.connection.id)!, controller.signal
    )).rejects.toMatchObject({ name: "AbortError" });
    store.close();
  });

  it("uses stable ContextError codes", () => {
    const error = new ContextError("code", "message");
    expect(error).toMatchObject({ code: "code", message: "message" });
  });
});

it("explains manual compaction prerequisites without invoking a provider", async () => {
  const store = createStore();
  const { model } = seedModel(store);
  const controller = new AbortController();
  await expect(compactConversationContext(store, "missing", controller.signal)).rejects.toMatchObject({ code: "conversation_not_found" });
  const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "full" });
  await expect(compactConversationContext(store, conversation.id, controller.signal)).rejects.toMatchObject({ code: "context_compaction_disabled" });
  store.updateConversation(conversation.id, { contextPolicy: "auto" });
  store.updateModel(model.id, { contextWindow: null });
  await expect(compactConversationContext(store, conversation.id, controller.signal)).rejects.toMatchObject({ code: "context_window_required" });
  store.updateModel(model.id, { contextWindow: 300 });
  await expect(compactConversationContext(store, conversation.id, controller.signal)).rejects.toMatchObject({ code: "context_budget_invalid" });
  store.updateModel(model.id, { contextWindow: 8192 });
  completeTurn(store, conversation.id, "one", "answer");
  await expect(compactConversationContext(store, conversation.id, controller.signal)).rejects.toMatchObject({ code: "context_compaction_not_needed" });
  completeTurn(store, conversation.id, "two", "answer");
  completeTurn(store, conversation.id, "three", "answer");
  controller.abort(new Error("cancel compaction"));
  await expect(compactConversationContext(store, conversation.id, controller.signal)).rejects.toThrow("cancel compaction");
  expect(adapterFor).not.toHaveBeenCalled();
  expect(store.getLatestSummary(conversation.id)).toBeUndefined();
});

it("compacts successive chunks, accumulates partial usage and invalidates edited source checkpoints", async () => {
  const store = createStore();
  const { model } = seedModel(store);
  store.updateModel(model.id, { contextWindow: 4096, capabilities: { ...model.capabilities, temperature: false } });
  const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "auto" });
  const first = completeTurn(store, conversation.id, "first ".repeat(400), "answer ".repeat(400));
  completeTurn(store, conversation.id, "second ".repeat(400), "answer ".repeat(400));
  completeTurn(store, conversation.id, "third", "answer");
  completeTurn(store, conversation.id, "fourth", "answer");
  const requests: Parameters<ProviderAdapter["stream"]>[0][] = [];
  vi.mocked(adapterFor).mockReturnValue({ protocol: "openai-chat", listModels: async () => [], async *stream(request) {
    requests.push(request);
    yield { type: "block", index: 0, blockType: "reasoning", content: "ignored", complete: true };
    yield { type: "block", index: 1, blockType: "text", content: `summary ${requests.length}`, complete: true };
    yield { type: "usage", usage: requests.length === 1 ? { inputTokens: 20, cachedInputTokens: 5 } : { outputTokens: 7, inputTokens: 10 } };
  } });
  const checkpoint = await compactConversationContext(store, conversation.id, new AbortController().signal);
  expect(requests).toHaveLength(2);
  expect(checkpoint.usage).toEqual({ inputTokens: 30, outputTokens: 7, cachedInputTokens: 5 });
  expect(requests[1]!.messages[0]!.text).toContain("现有摘要：\nsummary 1");
  expect(requests[0]!.settings.common).not.toHaveProperty("temperature");
  store.sqlite.prepare("UPDATE messages SET text = ? WHERE id = ?").run("corrected first question", first.userMessageId!);
  const replacement = await compactConversationContext(store, conversation.id, new AbortController().signal);
  expect(replacement.id).not.toBe(checkpoint.id);
  expect(requests[2]!.messages[0]!.text).toContain("corrected first question");
  expect(requests[2]!.messages[0]!.text).not.toContain("现有摘要");
  completeTurn(store, conversation.id, "fifth", "answer");
  const incremental = await compactConversationContext(store, conversation.id, new AbortController().signal);
  expect(incremental.throughOrdinal).toBeGreaterThan(replacement.throughOrdinal);
  expect(requests.at(-1)!.messages[0]!.text).toContain(`现有摘要：\n${replacement.text}`);
});

it("prunes bulky older tool outputs within a single active multi-step turn while keeping recent steps verbatim", async () => {
  const store = createStore();
  const seeded = seedModel(store);
  const model = store.updateModel(seeded.model.id, { contextWindow: 2500 })!;
  const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "trim" });
  const turn = store.createMessageGeneration(conversation.id, "inspect the repo");
  for (let step = 0; step < 8; step += 1) {
    const id = `call-${step}`;
    store.upsertToolCall(turn.generationId, { id, name: "workspace_read_file", arguments: `{"path":"file-${step}.ts"}` }, step * 1000, step, false);
    store.updateToolCall(id, {
      approvalState: "completed",
      output: step < 2 ? `HEAD-${step}-` + "a".repeat(6000) + `-TAIL-${step}` : `recent-output-${step}`
    });
  }
  const built = await buildContext(
    store, store.getGenerationRecord(turn.generationId)!, model,
    store.getConnection(seeded.connection.id)!, new AbortController().signal
  );
  const toolContents = built.messages
    .filter((message) => message.role === "tool")
    .flatMap((message) => (message.toolResults ?? []).map((result) => result.content));
  expect(toolContents[0]).toContain("HEAD-0-");
  expect(toolContents[0]).toContain("pruned");
  expect(toolContents[0]).toContain("-TAIL-0");
  expect(toolContents.at(-1)).toBe("recent-output-7");
  expect(built.metadata.estimatedInputTokens).toBeLessThan(2500);
  store.close();
});

it("persists mid-run step compaction checkpoints with cache-stable prefixes and next-turn continuity", async () => {
  const store = createStore();
  const seeded = seedModel(store);
  const model = store.updateModel(seeded.model.id, { contextWindow: 2400 })!;
  const connection = store.getConnection(seeded.connection.id)!;
  const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "auto" });
  const turn = store.createMessageGeneration(conversation.id, "refactor auth and run tests");
  for (let step = 0; step < 6; step += 1) {
    const id = `mid-call-${step}`;
    store.upsertToolCall(turn.generationId, { id, name: "workspace_read_file", arguments: `{"path":"src/mod-${step}.ts"}` }, step * 1000, step, false);
    store.updateToolCall(id, {
      approvalState: "completed",
      output: `step-${step}-` + "x".repeat(2600)
    });
  }
  const summaryCalls: unknown[] = [];
  vi.mocked(adapterFor).mockReturnValue({
    protocol: "openai-chat",
    listModels: async () => [],
    async *stream(req) {
      summaryCalls.push(req);
      yield { type: "block", index: 0, blockType: "text", content: "1. 目标：重构认证\n2. 已读取 mod-0..mod-3", complete: true };
      yield { type: "usage", usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } };
      yield { type: "complete", stopReason: "stop" };
    }
  });

  const firstBuilt = await buildContext(store, store.getGenerationRecord(turn.generationId)!, model, connection, new AbortController().signal);
  expect(summaryCalls.length).toBeGreaterThanOrEqual(1);
  expect(firstBuilt.metadata.summaryUsed).toBe(true);
  expect(firstBuilt.metadata.compactedSteps).toBeGreaterThanOrEqual(2);
  expect(firstBuilt.metadata.compactionCount).toBe(1);
  expect(store.getLatestGenerationCompaction(turn.generationId)).toBeDefined();
  // PrepareMessages guarantees strict tool_use/tool_result pairing after mid-run compaction.
  expect(() => prepareMessages({
    connection, modelKey: model.modelKey, systemPrompt: firstBuilt.systemPrompt,
    messages: firstBuilt.messages, settings: store.getGenerationRecord(turn.generationId)!.settings,
    capabilities: model.capabilities, requestContext: providerRequestContext(store.getGenerationRecord(turn.generationId)!, "test"), signal: new AbortController().signal
  })).not.toThrow();

  // Adding a small next step reuses the exact persisted checkpoint prefix without re-summarizing (Prompt Cache hit!).
  const prevSummaryCalls = summaryCalls.length;
  store.upsertToolCall(turn.generationId, { id: "mid-call-6", name: "workspace_list", arguments: "{}" }, 6000, 6, false);
  store.updateToolCall("mid-call-6", { approvalState: "completed", output: "src/index.ts" });
  const secondBuilt = await buildContext(store, store.getGenerationRecord(turn.generationId)!, model, connection, new AbortController().signal);
  expect(summaryCalls.length).toBe(prevSummaryCalls);
  expect(secondBuilt.messages.slice(0, 3)).toEqual(firstBuilt.messages.slice(0, 3));
  expect(secondBuilt.metadata.compactedSteps).toBe(firstBuilt.metadata.compactedSteps);

  // Completing the generation and starting a follow-up user turn keeps the compacted working memory instead of re-expanding raw steps.
  store.updateGenerationBlock(turn.generationId, 7000, "text", "Done refactoring.", true);
  store.finishGeneration(turn.generationId, "completed", { stopReason: "stop" });
  const nextTurn = store.createMessageGeneration(conversation.id, "now add edge-case tests");
  const followUpBuilt = await buildContext(store, store.getGenerationRecord(nextTurn.generationId)!, model, connection, new AbortController().signal);
  expect(summaryCalls.length).toBe(prevSummaryCalls);
  expect(followUpBuilt.messages.some((m) => m.role === "assistant" && m.text.includes("当前任务较早步骤摘要"))).toBe(true);
  store.close();
});

it("slims bulky older toolCalls arguments and atomically drops oldest step pairs while preserving valid tool pairing", async () => {
  const store = createStore();
  const seeded = seedModel(store);
  const model = store.updateModel(seeded.model.id, { contextWindow: 1800 })!;
  const connection = store.getConnection(seeded.connection.id)!;
  const conversation = store.createConversation({ systemPrompt: "", contextPolicy: "trim" });
  const turn = store.createMessageGeneration(conversation.id, "write large modules");
  for (let step = 0; step < 6; step += 1) {
    const id = `write-${step}`;
    store.upsertToolCall(
      turn.generationId,
      { id, name: "workspace_write_file", arguments: JSON.stringify({ path: `f-${step}.ts`, content: `CODE-${step}-` + "z".repeat(4000) }) },
      step * 1000,
      step,
      false
    );
    store.updateToolCall(id, { approvalState: "completed", output: `wrote f-${step}.ts (${step})` });
  }
  const built = await buildContext(store, store.getGenerationRecord(turn.generationId)!, model, connection, new AbortController().signal);
  expect(built.metadata.estimatedInputTokens).toBeLessThanOrEqual(1800);
  // Every surviving toolCall must remain a valid JSON object paired with its toolResult.
  expect(() => prepareMessages({
    connection, modelKey: model.modelKey, systemPrompt: built.systemPrompt,
    messages: built.messages, settings: store.getGenerationRecord(turn.generationId)!.settings,
    capabilities: model.capabilities, requestContext: providerRequestContext(store.getGenerationRecord(turn.generationId)!, "test"), signal: new AbortController().signal
  })).not.toThrow();
  expect(built.messages.some((m) => m.role === "tool" && m.toolResults?.some((r) => r.content.includes("wrote f-5.ts")))).toBe(true);
  store.close();
});

it("detects provider context-overflow errors across Anthropic, OpenAI, Gemini, and HTTP 413", () => {
  expect(isContextOverflowError(new Error("prompt is too long: 215000 tokens > 200000 maximum"))).toBe(true);
  expect(isContextOverflowError(Object.assign(new Error("too long"), { code: "context_length_exceeded" }))).toBe(true);
  expect(isContextOverflowError(new Error("This model's maximum context length is 128000 tokens"))).toBe(true);
  expect(isContextOverflowError(new Error("The input token count exceeds the maximum number of tokens allowed"))).toBe(true);
  expect(isContextOverflowError(Object.assign(new Error("Payload Too Large"), { status: 413 }))).toBe(true);
  expect(isContextOverflowError(new Error("rate limit exceeded"))).toBe(false);
});
