import { act, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRoleplayConfigSchema, characterCardV2Schema, conversationRoleplayStateSchema, type FileAssetDto, type MessageDto } from "@llm-chat/contracts";
import { appStore } from "../lib/app-state";
import { navigate, useRoute } from "../lib/router";
import { readSubmission, recordSubmissionAcceptance } from "../lib/submission";
import { readComposerDraft, writeComposerDraft } from "../lib/composer-drafts";
import { endpoints } from "../lib/api";
import { ChatView } from "./ChatView";
import { imageRetryMessages, makeImageJob } from "../../test/image-tool-fixtures";
import { offlineStore } from "../lib/offline-history";
import { uploadManager } from "../lib/file-upload-manager";
import * as modelPicker from "../components/chat/ModelPicker";
import * as formatting from "../lib/format";
import {
  makeAgent,
  makeConnection,
  makeConversation,
  makeGeneration,
  makeMessage,
  makeModel,
  makeSettings
} from "../../test/fixtures";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const submissionAsset: FileAssetDto = { id: "asset", fileName: "draft.txt", mimeType: "text/plain", kind: "file", byteSize: 1,
  sha256: "hash", url: "/api/files/asset", createdAt: 1 };

function seedStore(messages: MessageDto[] = [], options: { draft?: string; models?: ReturnType<typeof makeModel>[]; conversation?: ReturnType<typeof makeConversation> } = {}) {
  appStore.set({
    auth: "ready",
    bootError: null,
    settings: makeSettings(),
    agents: [makeAgent()],
    connections: [makeConnection()],
    models: options.models ?? [makeModel()],
    conversations: [options.conversation ?? makeConversation({ draft: options.draft ?? "" })],
    messages: { "conv-1": messages },
    toasts: [],
    eventsConnectionState: "connected",
    runningTasksByConversation: {}
  });
}

function messageFetch(messages: MessageDto[]) {
  return vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/queue")) return Promise.resolve(json({ items: [], paused: false }));
    if (url.endsWith("/queued-messages")) return Promise.resolve(json([]));
    if (url === "/api/conversations/conv-1/messages" && (!init || init.method === "GET")) return Promise.resolve(json(messages));
    return Promise.resolve(json({ error: { code: "unexpected", message: `unexpected ${url}` } }, 500));
  });
}

// Concurrent coverage on the two-core CI host can delay React's deferred commits.
// Browser interaction budgets are measured separately against the production build.
beforeAll(() => configure({ asyncUtilTimeout: 5_000 }));
afterAll(() => configure({ asyncUtilTimeout: 1_000 }));

beforeEach(() => {
  // jsdom has no layout; give transcript feature tests a measured viewport.
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("chat-scroll") ? 5_000 : this.classList.contains("message-virtual-row") ? 200 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {});
  window.history.pushState(null, "", "/c/conv-1");
  vi.spyOn(endpoints, "queueState").mockResolvedValue({ items: [], paused: false });
  vi.spyOn(endpoints, "agents").mockImplementation(async () => appStore.get().agents);
});

describe("ChatView", () => {
  it("does not let incomplete or refreshed branch metadata navigate the reader", async () => {
    const forkedFrom = { conversationId: "missing-parent", messageId: null, messageOrdinal: null, mode: "continue" as const, greetingIndex: null, sourceGreetingIndex: null };
    const old = makeConversation({ id: "old", activeBranchId: "new", forkedFrom });
    const next = makeConversation({ id: "new", activeBranchId: "old", forkedFrom });
    seedStore(); appStore.set({ conversations: [old, next], messages: { old: [], new: [] } });
    window.history.replaceState(null, "", "/c/old");
    vi.stubGlobal("fetch", messageFetch([]));
    function RoutedChat() {
      const route = useRoute();
      return <ChatView key={route.name === "chat" ? route.conversationId : "new"} conversationId={route.name === "chat" ? route.conversationId : null} />;
    }
    render(<RoutedChat />);
    for (let index = 0; index < 10; index++) act(() => appStore.set({ conversations: [{ ...old }, { ...next }] }));
    await act(async () => { await Promise.resolve(); });
    expect(location.pathname).toBe("/c/old");
  });

  it("keeps a newer new-chat submission and draft when an older send completes after navigation", async () => {
    seedStore(); window.history.replaceState(null, "", "/");
    vi.stubGlobal("fetch", messageFetch([]));
    vi.spyOn(endpoints, "conversations").mockImplementation(async () => appStore.get().conversations);
    vi.spyOn(endpoints, "messages").mockResolvedValue([]);
    const first = makeConversation({ id: "first-accepted" }), second = makeConversation({ id: "second-accepted" });
    let acceptFirst!: (value: Awaited<ReturnType<typeof endpoints.startConversation>>) => void;
    let acceptSecond!: (value: Awaited<ReturnType<typeof endpoints.startConversation>>) => void;
    vi.spyOn(endpoints, "startConversation")
      .mockImplementationOnce(() => new Promise(resolve => { acceptFirst = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { acceptSecond = resolve; }));
    function RoutedChat() {
      const route = useRoute();
      const id = route.name === "chat" ? route.conversationId : null;
      return <ChatView key={id ?? "new"} conversationId={id} />;
    }
    const user = userEvent.setup(); render(<RoutedChat />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "first send" } });
    await user.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    act(() => { navigate("/c/conv-1"); });
    act(() => { navigate("/"); });
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "second send" } });
    await user.click(screen.getByRole("button", { name: /^发送$/ }));
    const newer = readSubmission(null)!.id;
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "keep this newer draft" } });
    const generation = (id: string) => ({ userMessageId: `${id}-user`, assistantMessageId: `${id}-assistant`, generationId: `${id}-generation` });
    await act(async () => { acceptFirst({ conversation: first, generation: generation(first.id) }); });
    expect(location.pathname).toBe("/");
    expect(readSubmission(null)?.id).toBe(newer);
    expect(screen.getByLabelText("输入消息")).toHaveValue("keep this newer draft");
    await act(async () => { acceptSecond({ conversation: second, generation: generation(second.id) }); });
    expect(location.pathname).toBe(`/c/${second.id}`);
    expect(screen.getByLabelText("输入消息")).toHaveValue("keep this newer draft");
  });
  it.each(["messages", "conversations"] as const)("opens an accepted first send even when reading %s fails", async (failedRead) => {
    seedStore();
    window.history.replaceState(null, "", "/");
    const conversation = makeConversation({ id: `accepted-${failedRead}` });
    const message = makeMessage({ id: "accepted-user", role: "user", text: "已经发送" });
    const start = vi.spyOn(endpoints, "startConversation").mockResolvedValue({
      conversation, generation: { userMessageId: message.id, assistantMessageId: "accepted-assistant", generationId: `accepted-generation-${failedRead}` }
    });
    const messages = vi.spyOn(endpoints, "messages").mockImplementation(async () => {
      if (failedRead === "messages") throw new Error("读取消息失败");
      return [message];
    });
    vi.spyOn(endpoints, "conversations").mockImplementation(async () => {
      if (failedRead === "conversations") throw new Error("读取列表失败");
      return [conversation];
    });
    function RoutedChat() {
      const route = useRoute();
      return <ChatView conversationId={route.name === "chat" ? route.conversationId : null} mobile />;
    }
    const user = userEvent.setup();
    render(<RoutedChat />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "已经发送" } });
    await user.click(screen.getByRole("button", { name: /^发送$/ }));
    await waitFor(() => expect(location.pathname).toBe(`/c/${conversation.id}`));
    expect(appStore.get().conversations).toContainEqual(conversation);
    expect(document.querySelector(".welcome")).toBeNull();
    expect(readComposerDraft(null)?.text).toBe("");
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    if (failedRead === "messages") {
      await screen.findByText("读取消息失败");
      messages.mockResolvedValue([message]);
      await user.click(screen.getByRole("button", { name: /重试/ }));
    }
    await screen.findByText("已经发送");
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("does not rerender the composer or unchanged historical messages on text updates", async () => {
    const picker = vi.spyOn(modelPicker, "ModelPicker");
    const formatTime = vi.spyOn(formatting, "formatTime");
    const history = makeMessage({ id: "history", ordinal: 1, text: "已有回答", createdAt: 100 });
    const live = makeMessage({ id: "live", ordinal: 2, createdAt: 200, generations: [makeGeneration({ status: "running", blocks: [
      { id: "text", stepIndex: 0, index: 0, type: "text", content: "开始", complete: false }
    ] })] });
    seedStore([history, live]);
    vi.stubGlobal("fetch", messageFetch([history, live]));
    render(<ChatView conversationId="conv-1" />);
    await waitFor(() => expect(screen.getByText("开始")).toBeVisible());
    // Let the initial message read and the queue read settle before measuring updates.
    await act(async () => { await Promise.resolve(); });
    picker.mockClear(); formatTime.mockClear();
    for (let index = 0; index < 10; index++) act(() => {
      appStore.set((state) => ({ messages: { ...state.messages, "conv-1": state.messages["conv-1"]!.map((message) => message.id !== "live" ? message : {
        ...message, generations: message.generations.map((generation) => ({ ...generation, blocks: [{ ...generation.blocks[0]!, content: `更新 ${index}` }] }))
      }) } }));
    });
    expect(screen.getByText("更新 9")).toBeVisible();
    expect(picker).not.toHaveBeenCalled();
    expect(formatTime.mock.calls.some(([timestamp]) => timestamp === 100)).toBe(false);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "继续输入" } });
    expect(screen.getByLabelText("输入消息")).toHaveValue("继续输入");
  });

  it("projects image retries into the answer and hides inactive-version jobs during offline version selection", async () => {
    const messages = imageRetryMessages();
    const reply = messages[1]!;
    reply.generations.push(makeGeneration({ id: "gen-2", version: 2, blocks: [{ id: "alternate", stepIndex: 0, index: 0, type: "text", content: "另一版回答", complete: true }] }));
    messages.push(makeMessage({ id: "standalone", ordinal: 6, imageGenerationJob: makeImageJob({ toolCallId: null, error: { code: "failed", message: "独立任务失败" } }) }));
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));
    const { container } = render(<ChatView conversationId="conv-1" />);
    await waitFor(() => expect(container.querySelectorAll(".msg")).toHaveLength(3));
    const errors = screen.getAllByRole("alert");
    expect(errors).toHaveLength(3);
    expect(errors[0]!.compareDocumentPosition(screen.getByText("第一次重试")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(errors[1]!.compareDocumentPosition(screen.getByText("第二次重试")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("img", { name: "beach.png" }).compareDocumentPosition(screen.getByText("海滩已画好")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => offlineStore.set({ offline: true }));
    fireEvent.click(screen.getByRole("button", { name: "下一版本" }));
    expect(screen.getByText("另一版回答")).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("独立任务失败");
    expect(screen.queryByRole("img", { name: "beach.png" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "上一版本" }));
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(screen.getByRole("img", { name: "beach.png" })).toBeVisible();
    expect(appStore.get().messages["conv-1"]).toHaveLength(messages.length);
  });

  it("uses the remembered model when a new draft resets to follow its Agent", async () => {
    seedStore([], { models: [makeModel(), makeModel({ id: "model-2", displayName: "Second" })] });
    const agent = makeAgent();
    appStore.set({ agents: [{ ...agent, modelId: null, execution: { ...agent.execution, modelId: null }, lastSelectedModelId: "model-1" }] });
    writeComposerDraft(null, { text: "draft", attachments: [], agentId: agent.id, overrides: { modelId: "model-2" }, workspace: null, greetingIndex: 0 });
    vi.stubGlobal("fetch", messageFetch([]));
    const select = vi.spyOn(endpoints, "selectAgentModel");
    const user = userEvent.setup(); render(<ChatView conversationId={null} />);
    await user.click(screen.getByRole("button", { name: "选择模型" }));
    await user.click(screen.getByText("跟随 Agent", { exact: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", makeModel().displayName));
    expect(select).not.toHaveBeenCalled();
  });

  it("keeps controls available while a chosen model saves and waits internally before sending", async () => {
    seedStore([], { models: [makeModel(), makeModel({ id: "model-2", displayName: "Second" })] });
    const updated = makeConversation({ modelId: "model-2", executionOverrides: { modelId: "model-2" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/conversations") return json([updated]);
      if (url.endsWith("/messages")) return json([]);
      return json({});
    }));
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(endpoints, "updateConversation").mockImplementation(async (_, patch) => {
      if (patch.modelId) await pending;
      return updated;
    });
    const send = vi.spyOn(endpoints, "sendMessage").mockResolvedValue({ userMessageId: "u", assistantMessageId: "a", generationId: "g" });
    const user = userEvent.setup(); render(<ChatView conversationId="conv-1" />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "next turn" } });
    await user.click(screen.getByRole("button", { name: "选择模型" }));
    await user.click(screen.getByRole("option", { name: /Second/ }));
    expect(screen.getByRole("button", { name: /^发送$/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "选择模型" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "选择模型" })).toBeEnabled();
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    finish();
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", "Second");
  });

  it("attempts a send despite offline state, and preserves typing during the request", async () => {
    seedStore([]); vi.stubGlobal("fetch", messageFetch([]));
    let resolve!: (value: { assistantMessageId: string; generationId: string }) => void;
    const sending = vi.spyOn(endpoints, "sendMessage").mockImplementation(() => new Promise(done => { resolve = done; }));
    // A stuck draft write must not block a message request.
    let finishDraft!: (value: ReturnType<typeof makeConversation>) => void;
    const draftWrite = new Promise<ReturnType<typeof makeConversation>>(resolve => { finishDraft = resolve; });
    vi.spyOn(endpoints, "updateConversation").mockReturnValue(draftWrite);
    render(<ChatView conversationId="conv-1" />);
    act(() => offlineStore.set({ offline: true }));
    const input = screen.getByLabelText("输入消息");
    fireEvent.change(input, { target: { value: "first" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(input).toHaveValue("");
    expect(readComposerDraft("conv-1")?.text).toBe("");
    await waitFor(() => expect(sending).toHaveBeenCalledTimes(1));
    expect(input).not.toBeDisabled();
    fireEvent.change(input, { target: { value: "next draft" } });
    await act(async () => resolve({ assistantMessageId: "answer", generationId: "generation" }));
    expect(input).toHaveValue("next draft");
    expect(readComposerDraft("conv-1")?.text).toBe("next draft");
    await act(async () => finishDraft(makeConversation()));
  });

  it.each(["http", "event", "reconcile"] as const)("preserves identical new text and reattached assets after %s confirmation", async (confirmation) => {
    seedStore(); appStore.set({ sourceId: "server" }); vi.stubGlobal("fetch", messageFetch([]));
    writeComposerDraft("conv-1", { text: "same message", attachments: [submissionAsset], agentId: "agent-1", overrides: {}, workspace: null, greetingIndex: 0 });
    let finish!: (value: Awaited<ReturnType<typeof endpoints.sendMessage>>) => void;
    const send = vi.spyOn(endpoints, "sendMessage").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    if (confirmation === "reconcile") send.mockRejectedValue(new Error("response lost"));
    vi.spyOn(endpoints, "submission").mockRejectedValue(new Error("not yet accepted"));
    const view = render(<ChatView conversationId="conv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    expect(screen.queryByLabelText("待发送附件")).not.toBeInTheDocument();
    expect(readComposerDraft("conv-1")).toMatchObject({ text: "", attachments: [] });
    const attempt = readSubmission("conv-1")!;
    expect(attempt).toMatchObject({ originalText: "same message", assetIds: [submissionAsset.id], attachments: [submissionAsset] });
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    if (confirmation === "reconcile") {
      await screen.findByRole("alert", { name: "response lost" });
      view.unmount(); render(<ChatView conversationId="conv-1" />);
      expect(screen.getByLabelText("输入消息")).toHaveValue("");
    }
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "same message" } });
    act(() => uploadManager.setAttachments("conversation:conv-1", [submissionAsset]));
    const result = { userMessageId: "user", assistantMessageId: "answer", generationId: "generation" };
    await act(async () => {
      if (confirmation === "http") finish(result);
      else recordSubmissionAcceptance({ clientSubmissionId: attempt.id, sourceId: "server", kind: "send", conversation: makeConversation(), messages: [], result });
    });
    await waitFor(() => expect(readSubmission("conv-1")).toBeNull());
    expect(screen.getByLabelText("输入消息")).toHaveValue("same message");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent(submissionAsset.fileName);
    expect(readComposerDraft("conv-1")).toMatchObject({ text: "same message", attachments: [submissionAsset] });
  });

  it.each(["http", "event"] as const)("moves new text and reattached assets to the first conversation after %s confirmation", async (confirmation) => {
    seedStore(); appStore.set({ sourceId: "server" }); window.history.replaceState(null, "", "/");
    vi.stubGlobal("fetch", messageFetch([]));
    vi.spyOn(endpoints, "conversations").mockImplementation(async () => appStore.get().conversations);
    vi.spyOn(endpoints, "messages").mockResolvedValue([]);
    writeComposerDraft(null, { uploadScopeId: "draft:test", text: "same message", attachments: [submissionAsset], agentId: "agent-1", overrides: {}, workspace: null, greetingIndex: 0 });
    let finish!: (value: Awaited<ReturnType<typeof endpoints.startConversation>>) => void;
    const start = vi.spyOn(endpoints, "startConversation").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    function RoutedChat() {
      const route = useRoute();
      const id = route.name === "chat" ? route.conversationId : null;
      return <ChatView key={id ?? "new"} conversationId={id} />;
    }
    render(<RoutedChat />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    expect(screen.queryByLabelText("待发送附件")).not.toBeInTheDocument();
    expect(readComposerDraft(null)).toMatchObject({ text: "", attachments: [] });
    const attempt = readSubmission(null)!;
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "same message" } });
    act(() => uploadManager.setAttachments("draft:test", [submissionAsset]));
    const conversation = makeConversation({ id: "first-accepted" });
    const result = { conversation, generation: { userMessageId: "user", assistantMessageId: "answer", generationId: "generation" } };
    await act(async () => {
      if (confirmation === "http") finish(result);
      else recordSubmissionAcceptance({ clientSubmissionId: attempt.id, sourceId: "server", kind: "start", conversation, messages: [], result });
    });
    await waitFor(() => expect(location.pathname).toBe("/c/first-accepted"));
    expect(screen.getByLabelText("输入消息")).toHaveValue("same message");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent(submissionAsset.fileName);
    expect(readComposerDraft(conversation.id)).toMatchObject({ text: "same message", attachments: [submissionAsset] });
    act(() => navigate("/"));
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    expect(screen.queryByLabelText("待发送附件")).not.toBeInTheDocument();
  });

  it("restores failed text and attachments for editing while retry still sends the original request", async () => {
    seedStore(); vi.stubGlobal("fetch", messageFetch([]));
    writeComposerDraft("conv-1", { text: "original message", attachments: [submissionAsset], agentId: "agent-1", overrides: {}, workspace: null, greetingIndex: 0 });
    const send = vi.spyOn(endpoints, "sendMessage").mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValue({ userMessageId: "user", assistantMessageId: "answer", generationId: "generation" });
    render(<ChatView conversationId="conv-1" />);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("alert", { name: "response lost" });
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    expect(screen.queryByLabelText("待发送附件")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑并分叉" }));
    expect(screen.getByLabelText("输入消息")).toHaveValue("original message");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent(submissionAsset.fileName);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "edited draft" } });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(readSubmission("conv-1")).toBeNull());
    expect(send.mock.calls[1]!.slice(0, 4)).toEqual(send.mock.calls[0]!.slice(0, 4));
    expect(screen.getByLabelText("输入消息")).toHaveValue("edited draft");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent(submissionAsset.fileName);
  });

  it.each([
    { mode: "send", scriptDraft: "", remaining: "unrelated draft" },
    { mode: "script", scriptDraft: "quick reply", remaining: "" },
    { mode: "script", scriptDraft: "script draft", remaining: "script draft" }
  ] as const)("keeps only unsent draft text for a $mode quick reply with '$scriptDraft'", async ({ mode, scriptDraft, remaining }) => {
    seedStore(); vi.stubGlobal("fetch", messageFetch([]));
    const agent = { ...makeAgent({ roleplayEnabled: true }),
      card: characterCardV2Schema.parse({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "测试助手" } }),
      roleplay: agentRoleplayConfigSchema.parse({ enabled: true, quickReplySets: [{ id: "replies", name: "Replies", enabled: true,
        replies: [{ id: "reply", label: "快捷发送", mode, content: "quick reply", pinned: true }] }] }) };
    appStore.set({ agents: [agent] });
    vi.spyOn(endpoints, "agent").mockResolvedValue(agent);
    const state = conversationRoleplayStateSchema.parse({ enabledQuickReplySetIds: ["replies"] });
    vi.spyOn(endpoints, "conversationRoleplayState").mockResolvedValue(state);
    vi.spyOn(endpoints, "executeRoleplayScript").mockResolvedValue({ draft: scriptDraft, sendText: "quick reply", state, commands: 0, output: [] });
    let finish!: (value: Awaited<ReturnType<typeof endpoints.sendMessage>>) => void;
    const send = vi.spyOn(endpoints, "sendMessage").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    render(<ChatView conversationId="conv-1" />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "unrelated draft" } });
    fireEvent.click(await screen.findByRole("button", { name: "快捷发送" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("输入消息")).toHaveValue(remaining);
    expect(send.mock.calls[0]![1]).toBe("quick reply");
    await act(async () => finish({ userMessageId: "user", assistantMessageId: "answer", generationId: "generation" }));
    expect(screen.getByLabelText("输入消息")).toHaveValue(remaining);
  });

  it("keeps text and attachments when send validation fails", () => {
    seedStore(); vi.stubGlobal("fetch", messageFetch([]));
    const image = { ...submissionAsset, kind: "image" as const, mimeType: "image/png" };
    writeComposerDraft("conv-1", { text: "needs vision", attachments: [image], agentId: "agent-1", overrides: {}, workspace: null, greetingIndex: 0 });
    const send = vi.spyOn(endpoints, "sendMessage");
    render(<ChatView conversationId="conv-1" />);
    const input = screen.getByLabelText("输入消息");
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyUp(input, { key: "Enter" });
    expect(input).toHaveValue("needs vision");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent(image.fileName);
    expect(readComposerDraft("conv-1")).toMatchObject({ text: "needs vision", attachments: [image] });
    expect(readSubmission("conv-1")).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("reuses a failed submission after remount and does not retry without a click", async () => {
    seedStore([]); vi.stubGlobal("fetch", messageFetch([]));
    const send = vi.spyOn(endpoints, "sendMessage").mockRejectedValue(new Error("response lost"));
    const first = render(<ChatView conversationId="conv-1" />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "retry once" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await screen.findByRole("alert", { name: "response lost" });
    const receipt = send.mock.calls[0]![3];
    first.unmount(); render(<ChatView conversationId="conv-1" />);
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "retry once" } });
    send.mockResolvedValueOnce({ userMessageId: "user", assistantMessageId: "answer", generationId: "generation" });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(readSubmission("conv-1")).toBeNull());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![3]).toBe(receipt);
    expect(send.mock.calls[1]![1]).toBe("retry once");
    expect(screen.getByLabelText("输入消息")).toHaveValue("retry once");
  });

  it("keeps a failed first send in the message list after remount with an empty composer", async () => {
    seedStore(); vi.stubGlobal("fetch", messageFetch([]));
    vi.spyOn(endpoints, "startConversation").mockRejectedValue(new Error("发送失败测试"));
    const user = userEvent.setup();
    const first = render(<ChatView conversationId={null} />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "失败后保留" } });
    await user.click(screen.getByRole("button", { name: /^发送$/ }));
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    await screen.findByRole("alert", { name: "发送失败测试" });
    first.unmount();
    render(<ChatView conversationId={null} />);
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
    expect(screen.getByText("失败后保留")).toBeVisible();
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
  });

  it("stops retries immediately and cancels a generation confirmed after stopping a pending send", async () => {
    seedStore(); appStore.set({ sourceId: "server" }); vi.stubGlobal("fetch", messageFetch([]));
    const send = vi.spyOn(endpoints, "sendMessage").mockImplementation((_id, _text, _assets, _submission, signal) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    }));
    const stop = vi.spyOn(endpoints, "cancelGeneration").mockResolvedValue({ ok: true, status: "stopping" });
    render(<ChatView conversationId="conv-1" />);
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "stop this submission" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    const id = readSubmission("conv-1")!.id;
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await waitFor(() => expect(readSubmission("conv-1")).toMatchObject({ cancelRequested: true, status: "unknown" }));
    act(() => { recordSubmissionAcceptance({ clientSubmissionId: id, sourceId: "server", kind: "send", conversation: makeConversation(), messages: [],
      result: { userMessageId: "user", assistantMessageId: "assistant", generationId: "late-generation" } }); });
    await waitFor(() => expect(stop).toHaveBeenCalledExactlyOnceWith("conv-1", "late-generation"));
    expect(readSubmission("conv-1")).toBeNull(); expect(send).toHaveBeenCalledOnce();
  });

  it("restores text and attachments after unmounting, keeping branches isolated", () => {
    seedStore(); vi.stubGlobal("fetch", messageFetch([]));
    writeComposerDraft("conv-1", { text: "恢复草稿", attachments: [{ id: "asset", fileName: "draft.txt", mimeType: "text/plain", kind: "file", byteSize: 1, sha256: "hash", url: "/api/files/asset", createdAt: 1 }], agentId: "agent-1", overrides: {}, workspace: null, greetingIndex: 0 });
    const first = render(<ChatView conversationId="conv-1" />);
    expect(screen.getByLabelText("输入消息")).toHaveValue("恢复草稿");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent("draft.txt");
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "最新草稿" } });
    first.unmount();
    const other = render(<ChatView conversationId={null} />);
    expect(screen.getByLabelText("输入消息")).toHaveValue(""); other.unmount();
    render(<ChatView conversationId="conv-1" />);
    expect(screen.getByLabelText("输入消息")).toHaveValue("最新草稿");
    expect(screen.getByLabelText("待发送附件")).toHaveTextContent("draft.txt");
  });

  it("updates a blank chat when cached model metadata is refreshed", () => {
    seedStore([], { models: [] });
    const agent = makeAgent({ modelId: null, lastSelectedModelId: null });
    agent.execution.modelId = null;
    appStore.set({ agents: [agent] });
    vi.stubGlobal("fetch", messageFetch([]));
    render(<ChatView conversationId={null} />);
    const picker = screen.getByRole("button", { name: "选择模型" });
    expect(picker).toHaveAttribute("title", "跟随 Agent");
    act(() => appStore.set({ agents: [{ ...agent, lastSelectedModelId: "model-1" }], models: [makeModel()] }));
    expect(picker).toHaveAttribute("title", makeModel().displayName);
    act(() => appStore.set({ agents: [{ ...agent, lastSelectedModelId: "model-2" }], models: [makeModel({ id: "model-2", displayName: "Second" })] }));
    expect(picker).toHaveAttribute("title", "Second");
  });

  it.each(["draft", "explicit"])("preserves a %s model selection when cached metadata is refreshed", (selection) => {
    seedStore([], { models: [makeModel(), makeModel({ id: "model-2", displayName: "Second" })] });
    const agent = makeAgent({ modelId: null, lastSelectedModelId: "model-1" });
    agent.execution.modelId = null;
    appStore.set({ agents: [agent] });
    if (selection === "explicit") writeComposerDraft(null, {
      text: "", attachments: [], agentId: agent.id, overrides: { modelId: null }, workspace: null, greetingIndex: 0
    });
    vi.stubGlobal("fetch", messageFetch([]));
    render(<ChatView conversationId={null} />);
    if (selection === "draft") fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "Keep my choice" } });
    act(() => appStore.set({ agents: [{ ...agent, lastSelectedModelId: "model-2" }] }));
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", selection === "draft" ? makeModel().displayName : "跟随 Agent");
  });

  it("does not pin an untouched blank chat to an old remembered model", () => {
    seedStore([], { models: [makeModel(), makeModel({ id: "model-2", displayName: "Second" })] });
    const agent = makeAgent();
    appStore.set({ agents: [{ ...agent, modelId: null, execution: { ...agent.execution, modelId: null }, lastSelectedModelId: "model-1" }] });
    vi.stubGlobal("fetch", messageFetch([]));
    const first = render(<ChatView conversationId={null} />);
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", makeModel().displayName);
    first.unmount();
    expect(readComposerDraft(null)?.overrides).not.toHaveProperty("modelId");
    appStore.set({ agents: [{ ...agent, modelId: null, execution: { ...agent.execution, modelId: null }, lastSelectedModelId: "model-2" }] });
    const second = render(<ChatView conversationId={null} />);
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", "Second");
    fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "draft pins this choice" } });
    second.unmount();
    appStore.set({ agents: [{ ...agent, modelId: null, execution: { ...agent.execution, modelId: null }, lastSelectedModelId: "model-1" }] });
    render(<ChatView conversationId={null} />);
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveAttribute("title", "Second");
    expect(screen.getByLabelText("输入消息")).toHaveValue("draft pins this choice");
  });

  it("confirms a different Agent for existing messages and leaves the current selection untouched", async () => {
    const messages = [makeMessage({ role: "user", text: "保留历史" })];
    seedStore(messages);
    appStore.set({ agents: [makeAgent(), makeAgent({ id: "second", name: "第二助手" })] });
    const updated = makeConversation({ agentId: "second", executionOverrides: {} });
    const patch = vi.fn();
    const fallback = messageFetch(messages);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1" && init?.method === "PATCH") {
        patch(JSON.parse(init.body as string));
        return Promise.resolve(json(updated));
      }
      if (url === "/api/conversations") return Promise.resolve(json([updated]));
      return fallback(url, init);
    }));
    const user = userEvent.setup();
    render(<ChatView conversationId="conv-1" />);
    const trigger = screen.getByRole("button", { name: "选择 Agent" });
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "测试助手" }));
    expect(screen.queryByRole("dialog", { name: "切换 Agent" })).not.toBeInTheDocument();
    expect(patch).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "第二助手" }));
    expect(screen.getByRole("dialog", { name: "切换 Agent" })).toHaveTextContent("覆盖将全部清除");
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(trigger).toHaveAttribute("title", "测试助手");
    expect(patch).not.toHaveBeenCalled();
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: "第二助手" }));
    await user.click(screen.getByRole("button", { name: "切换" }));
    await waitFor(() => expect(trigger).toHaveAttribute("title", "第二助手"));
    expect(patch).toHaveBeenCalledExactlyOnceWith({ agentId: "second" });
    expect(screen.getByText("保留历史")).toBeInTheDocument();
  });

  it("renders legacy user messages that omit attachments", async () => {
    const { attachments: _attachments, ...legacyMessage } = makeMessage({ role: "user", text: "旧消息仍可显示" });
    const messages = [legacyMessage as MessageDto];
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));

    render(<ChatView conversationId="conv-1" />);

    expect(await screen.findByText("旧消息仍可显示")).toBeInTheDocument();
    await waitFor(() => expect(appStore.get().messages["conv-1"]?.[0]?.attachments).toEqual([]));
  });

  it("shows the current conversation task count in the top bar", async () => {
    seedStore([]);
    appStore.set({ runningTasksByConversation: { "conv-1": 2, "conv-2": 7 } });
    vi.stubGlobal("fetch", messageFetch([]));
    const onViewChange = vi.fn();

    render(<ChatView conversationId="conv-1" onViewChange={onViewChange} />);

    const tasksButton = screen.getByRole("button", { name: "打开后台任务，2 个运行中" });
    fireEvent.click(tasksButton);
    expect(onViewChange).toHaveBeenCalledWith("tasks");
    expect(screen.queryByRole("tab", { name: /对话/ })).not.toBeInTheDocument();
  });

  it("closes an active trajectory overlay from the same top-bar control", async () => {
    seedStore([]);
    vi.stubGlobal("fetch", messageFetch([]));
    const onViewChange = vi.fn();

    render(<ChatView conversationId="conv-1" view="trajectory" onViewChange={onViewChange} />);

    expect(await screen.findByRole("region", { name: "运行轨迹" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭运行轨迹" }));
    expect(onViewChange).toHaveBeenCalledWith("chat");
  });

  it("renders reasoning, answer, model snapshot and token usage", async () => {
    const messages = [
      makeMessage({ id: "m-user", role: "user", text: "你好", createdAt: 1 }),
      makeMessage({
        id: "m-assistant",
        role: "assistant",
        activeGenerationId: "gen-1",
        generatedModel: {
          modelId: "model-1",
          displayName: "GPT 测试",
          modelKey: "gpt-test",
          connectionName: "测试连接",
          protocol: "openai-chat"
        },
        generations: [makeGeneration({
          blocks: [
            { id: "b1", index: 0, stepIndex: 0, type: "reasoning", content: "思考中…", complete: true },
            { id: "b2", index: 1, stepIndex: 0, type: "text", content: "你好，主人！", complete: true }
          ],
          usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 }
        })]
      })
    ];
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));

    render(<ChatView conversationId="conv-1" />);

    expect(await screen.findByText("你好，主人！")).toBeInTheDocument();
    expect(screen.getByText(/测试连接 \/ GPT 测试/)).toBeInTheDocument();
    expect(screen.getByText("↑ 12")).toBeInTheDocument();
    expect(screen.getByText("↓ 34")).toBeInTheDocument();
    expect(screen.getByText("推理过程")).toBeInTheDocument();
    expect(screen.queryByText("思考中…")).not.toBeInTheDocument();
  });

  it("renders refusal blocks as alerts", async () => {
    const messages = [makeMessage({
      activeGenerationId: "gen-1",
      generations: [makeGeneration({ blocks: [{ id: "b1", index: 0, stepIndex: 0, type: "refusal", content: "无法回答该问题", complete: true }] })]
    })];
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));
    render(<ChatView conversationId="conv-1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("模型拒绝回答");
    expect(screen.getByRole("alert")).toHaveTextContent("无法回答该问题");
  });

  it("stops the running generation with Escape in the composer, after cancelling a pending hold-send", async () => {
    const generation = makeGeneration({ id: "gen-live", status: "running", blocks: [] });
    const messages = [makeMessage({ id: "m-live", activeGenerationId: generation.id, generations: [generation] })];
    seedStore(messages); vi.stubGlobal("fetch", messageFetch(messages));
    const stop = vi.spyOn(endpoints, "cancelGeneration").mockResolvedValue({ ok: true, status: "stopping" });
    const enqueue = vi.spyOn(endpoints, "enqueueMessage");
    render(<ChatView conversationId="conv-1" />);
    const input = screen.getByLabelText("输入消息");
    expect(await screen.findByRole("button", { name: "停止生成" })).toHaveAttribute("aria-keyshortcuts", "Escape");
    fireEvent.change(input, { target: { value: "not yet" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.keyUp(input, { key: "Enter" });
    expect(enqueue).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(stop).toHaveBeenCalledExactlyOnceWith("conv-1", "gen-live"));
    expect(screen.getByRole("button", { name: "正在取消" })).toBeDisabled();
  });

  it("shows first-token feedback and preserves reading position during streaming", async () => {
    const generation = makeGeneration({ id: "gen-live", status: "running", blocks: [] });
    const messages = [makeMessage({ id: "m-live", activeGenerationId: generation.id, generations: [generation] })];
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));
    const { container } = render(<ChatView conversationId="conv-1" />);

    expect(await screen.findByText("正在生成")).toBeInTheDocument();
    const scroll = container.querySelector<HTMLElement>(".chat-scroll")!;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_200 },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, value: 800, writable: true }
    });
    const scrollTo = vi.fn();
    Object.defineProperty(scroll, "scrollTo", { configurable: true, value: scrollTo });
    fireEvent.scroll(scroll);
    scroll.scrollTop = 799;
    fireEvent.scroll(scroll);
    expect(await screen.findByRole("button", { name: "回到最新消息" })).toBeVisible();

    const updated = [{
      ...messages[0]!,
      generations: [{
        ...generation,
        blocks: [{ id: "answer", index: 0, stepIndex: 0, type: "text" as const, content: "新的流式内容", complete: false }]
      }]
    }];
    appStore.set({ messages: { "conv-1": updated } });
    expect(await screen.findByText("新的流式内容")).toBeInTheDocument();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(799);

    fireEvent.click(screen.getByRole("button", { name: "回到最新消息" }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 1_200, behavior: "smooth" });
    expect(screen.queryByRole("button", { name: "回到最新消息" })).not.toBeInTheDocument();
  });

  it("interleaves collapsed tool calls with generation steps", async () => {
    const generation = makeGeneration({
      blocks: [
        { id: "before", index: 1, stepIndex: 0, type: "reasoning", content: "先思考", complete: true },
        { id: "after", index: 1001, stepIndex: 1, type: "text", content: "工具后的回答", complete: true }
      ],
      toolCalls: [{
        id: "call-middle", index: 0, stepIndex: 0, name: "workspace_shell", arguments: '{"command":"fastfetch"}',
        approvalState: "completed", requiresApproval: false, output: "machine output", error: null,
        startedAt: 2, completedAt: 3, artifacts: []
      }]
    });
    const messages = [makeMessage({ activeGenerationId: generation.id, generations: [generation] })];
    seedStore(messages);
    vi.stubGlobal("fetch", messageFetch(messages));
    render(<ChatView conversationId="conv-1" />);

    await screen.findByText("工具后的回答");
    expect(screen.queryByText("workspace_shell")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("推理过程"));
    const tool = await screen.findByText("workspace_shell");
    const details = tool.closest("details")!;
    const answer = screen.getByText("工具后的回答").closest(".markdown")!;
    expect(details.open).toBe(false);
    expect(details.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("resolves approvals in the composer and restores the saved draft", async () => {
    const user = userEvent.setup();
    const pending = makeMessage({
      id: "m-assistant",
      activeGenerationId: "gen-1",
      generations: [makeGeneration({
        status: "waiting-approval",
        toolCalls: [{
          id: "call-1",
          index: 0,
          stepIndex: 0,
          name: "shell",
          arguments: '{"command":"ls"}',
          approvalState: "pending",
          requiresApproval: true,
          output: null,
          error: null,
          startedAt: null,
          completedAt: null,
          artifacts: []
        }]
      })]
    });
    const resolved = [{ ...pending, generations: [{ ...pending.generations[0]!, status: "running" as const, toolCalls: [{ ...pending.generations[0]!.toolCalls[0]!, approvalState: "approved" as const }] }] }];
    seedStore([pending], { draft: "不要丢掉这段草稿" });
    let approved = false;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/tool-calls/call-1/approval" && init?.method === "POST") {
        approved = true;
        return Promise.resolve(json({ toolCall: {}, generationId: "gen-1", resumed: true }));
      }
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(approved ? resolved : [pending]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "允许" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/tool-calls/call-1/approval",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ approved: true }) })
    ));
    expect(await screen.findByLabelText("输入消息")).toHaveValue("不要丢掉这段草稿");
  });

  it("displays paused continue controls on waiting-continue and dispatches continue actions", async () => {
    const user = userEvent.setup();
    const paused = makeMessage({
      id: "m-paused",
      activeGenerationId: "gen-paused",
      generations: [makeGeneration({
        id: "gen-paused",
        status: "waiting-continue",
        stopReason: "max_tool_rounds",
        toolCalls: [{
          id: "call-1",
          index: 1000,
          stepIndex: 1,
          name: "workspace_read_file",
          arguments: '{"path":"a.ts"}',
          approvalState: "completed",
          requiresApproval: false,
          output: "ok",
          error: null,
          startedAt: 1,
          completedAt: 2,
          artifacts: []
        }]
      })]
    });
    const resumed = [{ ...paused, generations: [{ ...paused.generations[0]!, status: "running" as const, stopReason: null }] }];
    seedStore([paused]);
    let continued = false;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/generations/gen-paused/continue" && init?.method === "POST") {
        continued = true;
        return Promise.resolve(json({ ok: true, generationId: "gen-paused", status: "running", resumed: true, maxToolRounds: 34 }));
      }
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(continued ? resumed : [paused]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    expect(await screen.findByText("执行已暂停")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "继续 +32 轮" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/generations/gen-paused/continue",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "continue", additionalRounds: 32 }) })
    ));
  });

  it("switches generation versions through the API", async () => {
    const user = userEvent.setup();
    const gen1 = makeGeneration({ id: "gen-1", version: 1 });
    const gen2 = makeGeneration({ id: "gen-2", version: 2, blocks: [{ id: "b9", index: 0, stepIndex: 0, type: "text", content: "第二版回答", complete: true }] });
    const messages = [makeMessage({ id: "m-assistant", activeGenerationId: "gen-1", generations: [gen1, gen2] })];
    seedStore(messages);
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/messages/m-assistant/active-generation" && init?.method === "PATCH") return Promise.resolve(json({ ok: true }));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "下一版本" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/messages/m-assistant/active-generation",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ generationId: "gen-2" }) })
    ));
  });

  it("sends a message in an existing conversation", async () => {
    const user = userEvent.setup();
    seedStore([]);
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/messages" && init?.method === "POST") return Promise.resolve(json({ userMessageId: "u", assistantMessageId: "a", generationId: "g" }, 202));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json([]));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation()]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.type(screen.getByLabelText("输入消息"), "测试消息");
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/messages",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"text":"测试消息"') })
    ));
  });

  it.each(["button", "enter", "queue", "steer"] as const)("jumps immediately on %s submission and follows the rendered message", async (mode) => {
    const queued = mode === "queue" || mode === "steer";
    let messages = [makeMessage({ id: "history", generations: [makeGeneration({ status: queued ? "running" : "completed" })] })];
    seedStore(messages);
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") return pending;
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation()]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);
    await act(async () => { await Promise.resolve(); });
    const scroll = screen.getByLabelText("消息列表");
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1_200 },
      clientHeight: { configurable: true, value: 400 },
      scrollTop: { configurable: true, value: 800, writable: true }
    });
    fireEvent.scroll(scroll);
    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeVisible();
    const input = screen.getByLabelText("输入消息");
    // Empty submissions leave the reader where they are.
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyUp(input, { key: "Enter" });
    expect(scroll.scrollTop).toBe(200);
    fireEvent.change(input, { target: { value: "新的消息" } });
    if (mode === "steer") {
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(readSubmission("conv-1")?.mode).toBe("steer"));
      fireEvent.keyUp(input, { key: "Enter" });
    } else if (mode === "enter") {
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.keyUp(input, { key: "Enter" });
    } else {
      fireEvent.click(screen.getByRole("button", { name: mode === "queue" ? "加入队列" : "发送" }));
    }
    // Assert while the message request is still pending.
    expect(input).toHaveValue("");
    expect(readComposerDraft("conv-1")?.text).toBe("");
    expect(scroll.scrollTop).toBe(800);
    expect(screen.queryByRole("button", { name: "回到最新消息" })).not.toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      queued ? "/api/conversations/conv-1/queued-messages" : "/api/conversations/conv-1/messages",
      expect.objectContaining({ method: "POST" })
    ));
    await act(async () => {
      finish(json({ userMessageId: "u", assistantMessageId: "a", generationId: "g" }, 202));
    });
    await waitFor(() => expect(input).toHaveValue(""));
    // A later message event and a smaller composer change the bottom together.
    Object.defineProperty(scroll, "scrollHeight", { value: 1_800 });
    Object.defineProperty(scroll, "clientHeight", { value: 500 });
    messages = [...messages, makeMessage({ id: "u", ordinal: 2, role: "user", text: "新的消息" })];
    act(() => appStore.set({ messages: { "conv-1": messages } }));
    fireEvent.scroll(scroll);
    await waitFor(() => expect(scroll.scrollTop).toBe(1_300));
    expect(screen.queryByRole("button", { name: "回到最新消息" })).not.toBeInTheDocument();
  });

  it("uploads and sends a pure image message when the model accepts images", async () => {
    const user = userEvent.setup();
    const model = makeModel({ capabilities: { ...makeModel().capabilities, imageInput: true } });
    seedStore([], { models: [model] });
    const asset = {
      id: "00000000-0000-4000-8000-000000000009",
      fileName: "pixel.png",
      mimeType: "image/png" as const,
      byteSize: 8,
      sha256: "b".repeat(64),
      url: `/api/images/00000000-0000-4000-8000-000000000009?v=${"b".repeat(64)}`,
      createdAt: 1
    };
    // jsdom has no workers; answer the hashing worker directly.
    vi.stubGlobal("Worker", class {
      onmessage: ((event: { data: { sha256: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      postMessage() { queueMicrotask(() => this.onmessage?.({ data: { sha256: "b".repeat(64) } })); }
      terminate() {}
    });
    let upload: Record<string, unknown> | undefined;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      // Images use the resumable upload and are marked as images for the model context.
      if (url === "/api/file-uploads" && init?.method === "POST") {
        upload = { ...JSON.parse(String(init.body)), offset: 0, state: "uploading", expiresAt: Date.now() + 60_000, asset: null, error: null };
        expect(upload).toMatchObject({ kind: "image", fileName: "pixel.png" });
        return Promise.resolve(json(upload, 201));
      }
      if (upload && url.startsWith(`/api/file-uploads/${String(upload.id)}`)) {
        if (init?.method === "PATCH") upload = { ...upload, offset: 8 };
        if (url.endsWith("/complete")) upload = { ...upload, state: "completed", asset: { ...asset, id: upload.id, kind: "image" } };
        return Promise.resolve(json(upload));
      }
      if (url === "/api/conversations/conv-1/messages" && init?.method === "POST") {
        return Promise.resolve(json({ userMessageId: "u", assistantMessageId: "a", generationId: "g" }, 202));
      }
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json([]));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation()]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { container } = render(<ChatView conversationId="conv-1" />);
    const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "pixel.png", { type: "image/png" });

    await user.upload(container.querySelector('input[type="file"][accept^="image/"]')!, file);
    expect(await screen.findByRole("img", { name: "pixel.png" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/messages",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining(JSON.stringify([upload!.id]))
      })
    ));
  });

  it("edits a user message by creating a branch and immediately generating", async () => {
    const user = userEvent.setup();
    const attachments = Array.from({ length: 5 }, (_, index) => ({
      id: `file-${index}`,
      fileName: `document-${index}.txt`,
      mimeType: "text/plain",
      kind: "file" as const,
      byteSize: 10,
      sha256: `${index}`.repeat(64),
      url: `/api/files/file-${index}?v=${`${index}`.repeat(64)}`,
      createdAt: 1
    }));
    const messages = [
      makeMessage({ id: "user-1", ordinal: 1, role: "user", text: "原问题", attachments, createdAt: 1 }),
      makeMessage({ id: "assistant-1", ordinal: 2, role: "assistant", activeGenerationId: "gen-1", generations: [makeGeneration()] })
    ];
    const branch = makeConversation({ id: "conv-branch", forkedFrom: {
      conversationId: "conv-1", messageId: "user-1", messageOrdinal: 1, mode: "edit",
      greetingIndex: null, sourceGreetingIndex: null
    } });
    seedStore(messages);
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/forks" && init?.method === "POST") return Promise.resolve(json({
        conversation: branch,
        generation: { userMessageId: "user-edited", assistantMessageId: "assistant-new", generationId: "gen-new" }
      }, 202));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation(), branch]));
      if (url === "/api/conversations/conv-branch/messages") return Promise.resolve(json([]));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "编辑并分叉" }));
    const input = screen.getByLabelText("修改后的消息");
    await user.clear(input);
    await user.type(input, "修改后的问题");
    await user.click(screen.getByRole("button", { name: "创建分支并生成" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/forks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          mode: "edit",
          messageId: "user-1",
          text: "修改后的问题",
          assetIds: attachments.map((asset) => asset.id)
        })
      })
    ));
    await waitFor(() => expect(window.location.pathname).toBe("/c/conv-branch"));
  });

  it("continues from an assistant message in a new branch", async () => {
    const user = userEvent.setup();
    const messages = [
      makeMessage({ id: "user-1", ordinal: 1, role: "user", text: "问题", createdAt: 1 }),
      makeMessage({ id: "assistant-1", ordinal: 2, role: "assistant", activeGenerationId: "gen-1", generations: [makeGeneration()] })
    ];
    const branch = makeConversation({ id: "conv-branch", forkedFrom: {
      conversationId: "conv-1", messageId: "assistant-1", messageOrdinal: 2, mode: "continue",
      greetingIndex: null, sourceGreetingIndex: null
    } });
    seedStore(messages);
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/forks" && init?.method === "POST") return Promise.resolve(json({ conversation: branch, generation: null }, 201));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation(), branch]));
      if (url === "/api/conversations/conv-branch/messages") return Promise.resolve(json(messages));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "从此处继续" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/forks",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ mode: "continue", throughMessageId: "assistant-1" }) })
    ));
  });

  it("switches persisted branches from the source message", async () => {
    const user = userEvent.setup();
    const root = makeConversation({ id: "conv-1", title: "根会话" });
    const first = makeConversation({ id: "branch-1", createdAt: 2, forkedFrom: {
      conversationId: root.id, messageId: "assistant-1", messageOrdinal: 2, mode: "continue",
      greetingIndex: null, sourceGreetingIndex: null
    } });
    const second = makeConversation({ id: "branch-2", createdAt: 3, forkedFrom: {
      conversationId: root.id, messageId: "assistant-1", messageOrdinal: 2, mode: "continue",
      greetingIndex: null, sourceGreetingIndex: null
    } });
    const messages = [
      makeMessage({ id: "user-1", ordinal: 1, role: "user", text: "问题", createdAt: 1 }),
      makeMessage({
        id: "assistant-1",
        ordinal: 2,
        role: "assistant",
        activeGenerationId: "gen-1",
        generations: [makeGeneration()]
      })
    ];
    seedStore(messages, { conversation: root });
    appStore.set({ conversations: [root, second, first] });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/active-branch" && init?.method === "PATCH") {
        return Promise.resolve(json({ activeBranchId: "branch-1" }));
      }
      if (url === "/api/conversations") return Promise.resolve(json([root, second, first]));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      return Promise.resolve(json({ error: { code: "unexpected", message: `unexpected ${url}` } }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    expect(await screen.findByLabelText("对话分支切换")).toHaveTextContent("1 / 3");
    expect(screen.queryByRole("button", { name: /分叉自/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "下一分支" }));
    await waitFor(() => expect(window.location.pathname).toBe("/c/branch-1"));
  });

  it("switches a persisted greeting by creating a root branch", async () => {
    const user = userEvent.setup();
    const greeting = makeMessage({
      id: "greeting-1",
      text: "第一条开场白",
      greeting: {
        variants: ["第一条开场白", "第二条开场白"],
        activeIndex: 0,
        agent: { agentId: "agent-1", name: "测试助手", revision: 1 }
      }
    });
    const branch = makeConversation({
      id: "conv-greeting",
      forkedFrom: {
        conversationId: "conv-1", messageId: greeting.id, messageOrdinal: 1, mode: "greeting",
        greetingIndex: 1, sourceGreetingIndex: 0
      }
    });
    seedStore([greeting]);
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/forks" && init?.method === "POST") {
        return Promise.resolve(json({ conversation: branch, generation: null }, 201));
      }
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation(), branch]));
      if (url === "/api/conversations/conv-greeting/messages") return Promise.resolve(json([]));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json([greeting]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "下一条开场白" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/forks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ mode: "greeting", messageId: "greeting-1", greetingIndex: 1 })
      })
    ));
    await waitFor(() => expect(window.location.pathname).toBe("/c/conv-greeting"));
  });

  it("reuses an existing greeting branch instead of creating a duplicate", async () => {
    const user = userEvent.setup();
    const greeting = makeMessage({
      id: "greeting-1",
      ordinal: 1,
      text: "第一条开场白",
      greeting: {
        variants: ["第一条开场白", "第二条开场白"],
        activeIndex: 0,
        agent: { agentId: "agent-1", name: "测试助手", revision: 1 }
      }
    });
    const root = makeConversation({ id: "conv-1" });
    const branch = makeConversation({
      id: "conv-greeting",
      forkedFrom: {
        conversationId: root.id,
        messageId: greeting.id,
        messageOrdinal: 1,
        mode: "greeting",
        greetingIndex: 1,
        sourceGreetingIndex: 0
      }
    });
    seedStore([greeting], { conversation: root });
    appStore.set({ conversations: [root, branch] });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/active-branch" && init?.method === "PATCH") {
        return Promise.resolve(json({ activeBranchId: branch.id }));
      }
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json([greeting]));
      if (url === "/api/conversations") return Promise.resolve(json([root, branch]));
      return Promise.resolve(json({ error: { code: "unexpected", message: `unexpected ${url}` } }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "下一条开场白" }));
    await waitFor(() => expect(window.location.pathname).toBe("/c/conv-greeting"));
    expect(fetchMock.mock.calls.some(([url, init]) =>
      url === "/api/conversations/conv-1/forks" && (init as RequestInit | undefined)?.method === "POST"
    )).toBe(false);
  });

  it("manually creates a context summary checkpoint", async () => {
    const user = userEvent.setup();
    const messages = [1, 2, 3].flatMap((ordinal) => [
      makeMessage({ id: `user-${ordinal}`, role: "user", text: `问题 ${ordinal}`, createdAt: ordinal * 2 - 1 }),
      makeMessage({ id: `assistant-${ordinal}`, role: "assistant", activeGenerationId: `gen-${ordinal}`, generations: [makeGeneration({ id: `gen-${ordinal}` })], createdAt: ordinal * 2 })
    ]);
    seedStore(messages, { conversation: makeConversation({ contextPolicy: "auto" }) });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1/context/compact" && init?.method === "POST") return Promise.resolve(json({
        id: "summary-1", conversationId: "conv-1", throughOrdinal: 2, text: "摘要", connectionId: "connection-1",
        modelKey: "gpt-test", usage: { totalTokens: 12 }, createdAt: 10
      }));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json(messages));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(await screen.findByRole("button", { name: "会话操作" }, { timeout: 5_000 }));
    await user.click(await screen.findByRole("button", { name: "立即压缩上下文" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1/context/compact",
      expect.objectContaining({ method: "POST", body: "{}" })
    ));
  });

  it("writes model selection to the current conversation override", async () => {
    const user = userEvent.setup();
    const models = [makeModel(), makeModel({ id: "model-2", modelKey: "claude-test", displayName: "Claude 测试" })];
    seedStore([], { models });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/conv-1" && init?.method === "PATCH") return Promise.resolve(json(makeConversation({ modelId: "model-2", executionOverrides: { modelId: "model-2" } })));
      if (url === "/api/conversations") return Promise.resolve(json([makeConversation({ modelId: "model-2", executionOverrides: { modelId: "model-2" } })]));
      if (url === "/api/conversations/conv-1/messages") return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId="conv-1" />);

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    await user.click(await screen.findByRole("option", { name: /Claude 测试/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/conversations/conv-1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ modelId: "model-2" }) })
    ));
  });

  it("carries local model and reasoning choices into the first send", async () => {
    const user = userEvent.setup();
    const models = [makeModel(), makeModel({ id: "model-2", modelKey: "claude-test", reasoningEffortsOverride: ["high"], displayName: "Claude 测试" })];
    seedStore([], { models });
    const createdConversation = makeConversation({ id: "conv-new", modelId: "model-2", executionOverrides: { modelId: "model-2", reasoningSelection: { mode: "effort", value: "high" } } });
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/conversations/start" && init?.method === "POST") return Promise.resolve(json({ conversation: createdConversation, generation: { userMessageId: "u", assistantMessageId: "a", generationId: "g" } }, 202));
      if (url === "/api/conversations") return Promise.resolve(json([createdConversation]));
      if (url === "/api/conversations/conv-new/messages") return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ChatView conversationId={null} />);

    await user.click(screen.getByRole("button", { name: "选择模型" }));
    await user.click(await screen.findByRole("option", { name: /Claude 测试/ }));
    await user.click(screen.getByRole("button", { name: /^推理档位：/ }));
    await user.click(screen.getByRole("button", { name: "high" }));
    await user.keyboard("{Escape}");
    await user.type(screen.getByLabelText("输入消息"), "第一条消息");
    await user.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url, init]) => url === "/api/conversations/start" && init?.method === "POST");
      expect(call).toBeDefined();
      expect(JSON.parse(call![1]!.body as string)).toMatchObject({
        text: "第一条消息", agentId: "agent-1", greetingIndex: 0,
        executionOverrides: { modelId: "model-2", reasoningSelection: { mode: "effort", value: "high" } }, workspacePath: null,
        clientSubmissionId: expect.any(String)
      });
    });
  });

  it("uses the selected Agent identity on a new conversation", () => {
    seedStore([]);
    render(<ChatView conversationId={null} />);
    expect(document.querySelector(".greeting-preview .msg-identity strong")).toHaveTextContent("测试助手");
    expect(screen.getByText("你好！")).toBeInTheDocument();
  });

  it("renders a minimalist welcome state without model pill or prompt starters", () => {
    seedStore([]);
    appStore.set({ agents: [makeAgent({ firstMessage: "", alternateGreetings: [] })] });
    const { container } = render(<ChatView conversationId={null} />);
    expect(container.querySelector(".welcome")).not.toBeNull();
    expect(container.querySelector(".welcome h1")).toHaveTextContent("测试助手");
    expect(container.querySelector(".welcome-model-pill")).toBeNull();
    expect(container.querySelector(".welcome-starters")).toBeNull();
  });
});
