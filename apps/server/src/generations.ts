import { errorI18n, type LocalizedMessage } from "@llm-chat/i18n";
import { withMessage } from "@llm-chat/i18n";
import { formatTool } from "./tool-presentation";
import type { GenerationEvent, GenerationStatus, ProviderProtocol, UsageDto } from "@llm-chat/contracts";
import { validateToolInput } from "./tool-validation";
import {
  adapterFor,
  assertStreamComplete,
  describeNetworkError,
  prepareMessages,
  ProviderError,
  type GenerateRequest,
  type ProviderConnection,
  type ProviderEvent
} from "@llm-chat/providers";
import { buildContext, ContextError, isContextOverflowError, type ContextRequestOptions, type BuiltContext } from "./context";
import type { Store } from "./database";
import type { GenerationRecord } from "./generation-types";
import { StoreError } from "./errors";
import { createSearchToolsTool, isToolDirect, SEARCH_TOOLS_NAME } from "./tool-registry";
import { buildServerTools, MAX_TOOL_OUTPUT, persistLargeToolOutput, toolSystemPrompt, truncateShellToolOutput, type ServerTool } from "./tools";

const CONCURRENCY_SAFE_READONLY_TOOLS = new Set<string>([
  "workspace_read_file",
  "workspace_list",
  "workspace_glob",
  "workspace_grep",
  "workspace_shell_readonly",
  "fetch_url",
  "search_web",
  "get_time_info",
  "recent_chats",
  "conversation_search"
]);
const MAX_PARALLEL_READONLY_TOOLS = 6;
const MAX_OVERFLOW_RETRIES = 2;
const DOOM_LOOP_NUDGE_STREAK = 3;
const DOOM_LOOP_PAUSE_STREAK = 5;
const STALLED_FAILURE_PAUSE_STREAK = 12;
const POLLING_TOOLS = new Set(["background_status", "background_read", "background_wait", "background_list"]);
const MAX_CONSECUTIVE_FAILED_STEPS = 6;
import type { PreparedImage, PreparedImages } from "./vision";
import { providerRequestContext } from "./provider-context";
import type { ImageService } from "./images";
import { AcpClientError } from "./acp-client-manager";
import type { AcpRunCallbacks } from "./acp-generation-executor";
import { ShellError } from "./shell";

type Subscriber = (event: GenerationEvent) => void;

interface LiveJob {
  detached?: boolean;
  cancelTimer?: ReturnType<typeof setTimeout>;
  controller: AbortController;
  subscribers: Set<Subscriber>;
  conversationId: string;
  latestBlocks: Map<number, Extract<GenerationEvent, { type: "block-delta" }>>;
  pendingApprovals: Map<string, (decision: { approved: boolean; reason?: string }) => void>;
}

export interface GenerationRunnerDependencies {
  onStateChange?: (generationId: string) => void;
  onSettled?: (conversationId: string) => void;
  buildContext: (
    store: Store,
    record: Parameters<typeof buildContext>[1],
    model: Parameters<typeof buildContext>[2],
    connection: ProviderConnection,
    signal: AbortSignal,
    preparedImages?: PreparedImages,
    options?: ContextRequestOptions
  ) => Promise<BuiltContext>;
  prepareImages: (
    store: Store,
    record: GenerationRecord,
    model: Parameters<typeof buildContext>[2],
    signal: AbortSignal,
    onAnalysis: (analysis: import("@llm-chat/contracts").VisionAnalysisDto) => void,
    reuse?: Map<string, PreparedImage>
  ) => Promise<PreparedImages>;
  buildTools: (store: Store, record: GenerationRecord) => Promise<ServerTool[]>;
  memoryPrompt: (store: Store) => string;
  runtimePrompt: (store: Store, record: GenerationRecord) => string;
  stream: (protocol: ProviderProtocol, request: GenerateRequest) => AsyncIterable<ProviderEvent>;
  persistToolOutput: (store: Store, callId: string, output: string, conversationId?: string) => Promise<string>;
  runAcpGeneration?: (record: GenerationRecord, callbacks: AcpRunCallbacks) => Promise<void>;
  imageService?: ImageService;
}

const defaultDependencies: GenerationRunnerDependencies = {
  buildContext,
  prepareImages: async () => new Map(),
  buildTools: (store, record) => buildServerTools(store, false, {
    workspacePath: record.agentSnapshot.workspacePath,
    ...(record.agentSnapshot.execution.environment ? { environment: record.agentSnapshot.execution.environment } : {})
  }),
  memoryPrompt: toolSystemPrompt,
  runtimePrompt: () => "",
  stream: (protocol, request) => adapterFor(protocol).stream(request),
  persistToolOutput: persistLargeToolOutput
};

export class GenerationRunner {
  private readonly jobs = new Map<string, LiveJob>();
  private readonly jobPromises = new Set<Promise<void>>();
  private readonly dependencies: GenerationRunnerDependencies;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly store: Store, dependencies: Partial<GenerationRunnerDependencies> = {}) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  get activeCount(): number { return this.jobs.size; }

  isConversationActive(conversationId: string): boolean {
    return [...this.jobs.values()].some((job) => job.conversationId === conversationId);
  }

  start(generationId: string): void {
    if (this.closing) throw new Error("Generation runner is closing");
    if (this.jobs.has(generationId)) return;
    const record = this.store.getGenerationRecord(generationId);
    if (!record) throw new Error("Generation not found");
    if (record.status !== "queued" && record.status !== "waiting-approval" && record.status !== "waiting-continue") return;
    const job: LiveJob = {
      controller: new AbortController(),
      subscribers: new Set(),
      conversationId: record.conversationId,
      latestBlocks: new Map(),
      pendingApprovals: new Map()
    };
    this.jobs.set(generationId, job);
    let jobPromise: Promise<void>;
    jobPromise = this.run(generationId, job).finally(() => {
      // Terminal state has already been persisted and emitted by run();
      // late SSE subscribers recover from the database snapshot instead,
      // so the job can be removed immediately (busy checks must not see
      // finished generations as active).
      if (job.cancelTimer) clearTimeout(job.cancelTimer);
      this.jobs.delete(generationId);
      this.jobPromises.delete(jobPromise);
      if (!this.closing && !job.detached) this.dependencies.onSettled?.(job.conversationId);
    });
    this.jobPromises.add(jobPromise);
    void jobPromise.catch(() => {});
  }

  subscribe(generationId: string, subscriber: Subscriber): () => void {
    const job = this.jobs.get(generationId);
    if (!job) return () => {};
    job.subscribers.add(subscriber);
    for (const event of [...job.latestBlocks.values()].sort((a, b) => a.block.index - b.block.index)) {
      subscriber(event);
    }
    return () => job.subscribers.delete(subscriber);
  }

  resolvePendingApproval(generationId: string, toolCallId: string, approved: boolean, reason?: string): boolean {
    const job = this.jobs.get(generationId);
    if (!job) return false;
    const resolver = job.pendingApprovals.get(toolCallId);
    if (!resolver) return false;
    job.pendingApprovals.delete(toolCallId);
    resolver({ approved, ...(reason !== undefined ? { reason } : {}) });
    return true;
  }

  cancel(generationId: string): boolean {
    const job = this.jobs.get(generationId);
    if (job) {
      if (job.controller.signal.aborted) return true;
      job.controller.abort();
      for (const resolver of job.pendingApprovals.values()) {
        resolver({ approved: false, reason: "Generation cancelled" });
      }
      job.pendingApprovals.clear();
      job.cancelTimer = setTimeout(() => {
        job.detached = true;
        this.store.finishGeneration(generationId, "stopped", { stopReason: "cancelled" });
        this.emitStatus(generationId, "stopped", "cancelled");
        this.jobs.delete(generationId);
        if (!this.closing) this.dependencies.onSettled?.(job.conversationId);
      }, 2000);
      return true;
    }
    const record = this.store.getGenerationRecord(generationId);
    if (record?.status !== "waiting-approval" && record?.status !== "waiting-continue" && record?.status !== "queued") return false;
    for (const call of this.store.listToolCalls(generationId).filter((item) => item.approvalState === "pending")) {
      this.store.updateToolCall(call.id, {
        approvalState: "denied",
        output: JSON.stringify({ error: "Generation cancelled before tool execution" }),
        completedAt: Date.now()
      });
    }
    this.store.finishGeneration(generationId, "stopped", { stopReason: "cancelled" });
    this.emitStatus(generationId, "stopped", "cancelled");
    if (!this.closing) this.dependencies.onSettled?.(record.conversationId);
    return true;
  }

  finishWaitingContinue(generationId: string): boolean {
    const generation = this.store.getGeneration(generationId);
    const record = this.store.getGenerationRecord(generationId);
    if (!generation || !record || generation.status !== "waiting-continue") return false;
    const reason = generation.stopReason ?? "max_tool_rounds";
    this.store.finishGeneration(generationId, "completed", { stopReason: reason });
    this.emitStatus(generationId, "completed", reason);
    if (!this.closing) this.dependencies.onSettled?.(record.conversationId);
    return true;
  }

  stopAll(): void {
    for (const id of this.jobs.keys()) this.cancel(id);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.stopAll();
    this.closePromise = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2100);
      void Promise.allSettled([...this.jobPromises]).then(() => { clearTimeout(timer); resolve(); });
    });
    return this.closePromise;
  }

  private emit(generationId: string, event: GenerationEvent): void {
    for (const subscriber of this.jobs.get(generationId)?.subscribers ?? []) subscriber(event);
  }

  private async run(generationId: string, job: LiveJob): Promise<void> {
    const record = this.store.getGenerationRecord(generationId);
    if (!record) return;
    if (record.protocol === "acp") {
      if (!this.dependencies.runAcpGeneration) {
        this.fail(generationId, "acp_unavailable", "ACP 执行器未配置");
        return;
      }
      try {
        await this.dependencies.runAcpGeneration(record, {
          signal: job.controller.signal,
          isDetached: () => Boolean(job.detached),
          emit: (event) => this.emit(generationId, event),
          setLatestBlock: (index, event) => { job.latestBlocks.set(index, event); },
          emitStatus: (status, stopReason) => this.emitStatus(generationId, status, stopReason),
          waitForApprovalDecision: (toolCallId, signal) => new Promise((resolveDecision) => {
            if (signal.aborted) {
              resolveDecision({ approved: false, reason: "Generation cancelled" });
              return;
            }
            const onAbort = () => {
              job.pendingApprovals.delete(toolCallId);
              resolveDecision({ approved: false, reason: "Generation cancelled" });
            };
            signal.addEventListener("abort", onAbort, { once: true });
            job.pendingApprovals.set(toolCallId, (decision) => {
              signal.removeEventListener("abort", onAbort);
              resolveDecision(decision);
            });
          })
        });
      } catch (error) {
        if (job.detached) return;
        if (job.controller.signal.aborted) {
          this.store.finishGeneration(generationId, "stopped", { stopReason: "cancelled" });
          this.emitStatus(generationId, "stopped", "cancelled");
          return;
        }
        const normalized = normalizeError(error);
        this.fail(generationId, normalized.code, normalized.message, normalized.i18n);
      }
      return;
    }
    const protocol: ProviderProtocol = record.protocol;
    const model = this.store.getModel(record.modelId);
    const secretConnection = this.store.getConnection(record.connectionId);
    if (!model || !secretConnection) {
      this.fail(generationId, "configuration_missing", "模型或连接已被删除", { key: "error.configuration_missing" });
      return;
    }
    const connection: ProviderConnection = {
      id: secretConnection.id,
      providerId: secretConnection.providerId,
      protocol,
      baseUrl: secretConnection.baseUrl,
      apiKey: secretConnection.apiKey,
      secretHeaders: secretConnection.secretHeaders
    };
    const resuming = record.status === "waiting-approval";
    this.store.setGenerationRunning(generationId);
    this.emitStatus(generationId, "running");
    const pendingBlocks = new Map<number, {
      type: "text" | "reasoning" | "refusal" | "unsupported";
      content: string;
      complete: boolean;
      providerPayload?: unknown;
    }>();
    let flushTimer: NodeJS.Timeout | undefined;
    let generatedImageIndex = 0;
    // What subscribers already hold per block, so live events carry only new text.
    const streamed = new Map<number, { type: string; content: string }>();
    const flush = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = undefined;
      if (job.detached) { pendingBlocks.clear(); return; }
      for (const [index, block] of pendingBlocks) {
        this.store.updateGenerationBlock(
          generationId,
          index,
          block.type,
          block.content,
          block.complete,
          block.providerPayload
        );
      }
      pendingBlocks.clear();
    };
    const scheduleFlush = () => {
      flushTimer ??= setTimeout(flush, 250);
    };

    try {
      const toolPolicy = record.agentSnapshot.execution.tools;
      const authorizedTools = model.capabilities.tools
        ? (await this.dependencies.buildTools(this.store, record)).filter((tool) =>
            tool.available && tool.definition.name !== SEARCH_TOOLS_NAME
            && (toolPolicy.overrides[tool.definition.name] ?? toolPolicy.defaultEnabled))
        : [];
      job.controller.signal.throwIfAborted();
      const authorizedToolMap = new Map(authorizedTools.map((tool) => [tool.definition.name, tool]));
      const lazyTools = authorizedTools.filter((tool) => !isToolDirect(tool.definition.name, toolPolicy));
      const exposedToolNames = new Set(authorizedTools
        .filter((tool) => isToolDirect(tool.definition.name, toolPolicy))
        .map((tool) => tool.definition.name));
      const exposeAuthorized = (names: string[]) => {
        for (const name of names) if (authorizedToolMap.has(name)) exposedToolNames.add(name);
      };
      const searchTool = lazyTools.length ? createSearchToolsTool(lazyTools) : undefined;
      const exposedToolMap = (): Map<string, ServerTool> => new Map([
        ...[...exposedToolNames].map((name) => [name, authorizedToolMap.get(name)!] as const),
        ...(searchTool ? [[SEARCH_TOOLS_NAME, searchTool] as const] : [])
      ]);
      const memoryPrompt = this.dependencies.memoryPrompt(this.store);
      let usage = cleanUsage(this.store.getGeneration(generationId)?.usage ?? {});
      const existingCalls = this.store.listToolCalls(generationId);
      await restoreExposedTools(existingCalls, authorizedToolMap, exposeAuthorized);
      job.controller.signal.throwIfAborted();
      let stepIndex = nextStepIndex(existingCalls);
      const preparedImageCache = new Map<string, PreparedImage>();

      if (resuming) {
        const existing = this.store.listToolCalls(generationId);
        if (existing.some((call) => call.approvalState === "pending")) {
          this.waitForApproval(generationId);
          return;
        }
        const executable = existing.filter((call) =>
          call.output === null && call.error === null
          && (call.approvalState === "auto" || call.approvalState === "approved" || call.approvalState === "denied")
        );
        await this.executeTools(record, executable, exposedToolMap(), exposeAuthorized, job.controller.signal);
        job.controller.signal.throwIfAborted();
      }

      const maxToolRounds = record.agentSnapshot.execution.maxToolRounds;
      let consecutiveFailedSteps = 0;
      let lastOutcomeSignature: string | null = null;
      let repeatedOutcomeCount = 0;
      const runModelStep = async (
        currentStepIndex: number,
        stepTools: ReturnType<typeof exposedToolMap>,
        extraSystemPrompt?: string
      ) => {
        const tools = [...stepTools.values()].map((tool) => tool.definition);
        const preparedImages = await this.dependencies.prepareImages(this.store, record, model, job.controller.signal,
          (analysis) => this.emit(generationId, { type: "vision-analysis", generationId, analysis }), preparedImageCache);
        job.controller.signal.throwIfAborted();

        let budgetOverride: number | undefined;
        let forceMidRunCompaction = false;
        let lastEstimatedTokens = 0;

        for (let overflowAttempt = 0; ; overflowAttempt += 1) {
          const context = await this.dependencies.buildContext(this.store, record, model, connection, job.controller.signal,
            preparedImages, {
              tools,
              additionalSystemPrompt: [memoryPrompt, this.dependencies.runtimePrompt(this.store, record), extraSystemPrompt].filter(Boolean).join("\n\n"),
              ...(budgetOverride !== undefined ? { budgetOverride } : {}),
              ...(forceMidRunCompaction ? { forceMidRunCompaction: true } : {})
            });
          job.controller.signal.throwIfAborted();
          lastEstimatedTokens = context.metadata.estimatedInputTokens;
          this.store.setGenerationContext(generationId, context.metadata);
          this.emit(generationId, { type: "context", generationId, context: context.metadata });
          let completed = false;
          let hasOutput = false;
          let emittedAny = false;
          const calls: Array<{ id: string; name: string; arguments: string }> = [];
          let providerContext: unknown;
          let stopReason = "stop";
          let stepUsage: UsageDto = {};
          const request: GenerateRequest = {
            connection,
            modelKey: record.modelKey,
            systemPrompt: context.systemPrompt,
            postHistoryInstructions: context.postHistoryInstructions ?? "",
            messages: context.messages,
            tools,
            settings: record.settings,
            capabilities: model.capabilities,
            requestContext: providerRequestContext(record, `step-${currentStepIndex}`),
            signal: job.controller.signal
          };
          request.messages = prepareMessages(request);
          try {
            for await (const event of this.dependencies.stream(protocol, request)) {
              job.controller.signal.throwIfAborted();
              if (event.type === "block") {
                emittedAny = true;
                if ((event.blockType === "text" || event.blockType === "refusal") && event.content.trim()) hasOutput = true;
                const blockIndex = currentStepIndex * 1000 + event.index;
                pendingBlocks.set(blockIndex, {
                  type: event.blockType,
                  content: event.content,
                  complete: event.complete,
                  ...(event.providerPayload !== undefined ? { providerPayload: event.providerPayload } : {})
                });
                const delta: Extract<GenerationEvent, { type: "block-delta" }> = {
                  type: "block-delta",
                  generationId,
                  block: {
                    id: `${generationId}:${blockIndex}`,
                    index: blockIndex,
                    stepIndex: currentStepIndex,
                    type: event.blockType,
                    content: event.content,
                    complete: event.complete
                  }
                };
                job.latestBlocks.set(blockIndex, delta);
                const previous = streamed.get(blockIndex);
                streamed.set(blockIndex, { type: event.blockType, content: event.content });
                if (previous && !event.complete && previous.type === event.blockType && extends_(previous.content, event.content)) {
                  this.emit(generationId, {
                    type: "block-append",
                    generationId,
                    block: { ...delta.block, content: event.content.slice(previous.content.length) },
                    offset: previous.content.length
                  });
                } else {
                  this.emit(generationId, delta);
                }
                scheduleFlush();
              } else if (event.type === "tool-call") {
                emittedAny = true;
                calls.push(event.call);
              } else if (event.type === "image") {
                emittedAny = true;
                if (event.dataBase64) hasOutput = true;
                if (!this.dependencies.imageService) throw withMessage(new Error("图片服务不可用"), "error.image_service_unavailable");
                const asset = await this.dependencies.imageService.importGeneratedBytes(
                  `${record.modelKey}-response-${++generatedImageIndex}`,
                  Buffer.from(event.dataBase64, "base64")
                );
                job.controller.signal.throwIfAborted();
                this.store.attachImagesToMessage(record.assistantMessageId, [asset.id]);
              } else if (event.type === "provider-context") {
                providerContext = event.payload;
              } else if (event.type === "usage") {
                stepUsage = cleanUsage(event.usage);
                this.store.updateGenerationUsage(generationId, addUsage(usage, stepUsage));
                this.emit(generationId, { type: "usage", generationId, usage: addUsage(usage, stepUsage) });
              } else if (event.type === "complete") {
                completed = true;
                stopReason = event.stopReason;
              }
            }
          } catch (error) {
            // L3: Reactive context-overflow recovery — emergency compact & retry before surfacing failure.
            if (
              !job.controller.signal.aborted
              && !emittedAny
              && isContextOverflowError(error)
              && overflowAttempt < MAX_OVERFLOW_RETRIES
            ) {
              const baseTokens = Math.max(1024, lastEstimatedTokens);
              budgetOverride = Math.max(512, Math.floor(baseTokens * (overflowAttempt === 0 ? 0.7 : 0.45)));
              forceMidRunCompaction = true;
              continue;
            }
            throw error;
          }
          job.controller.signal.throwIfAborted();
          flush();
          assertStreamComplete(completed, hasOutput || calls.length > 0);
          usage = addUsage(usage, stepUsage);
          this.store.updateGenerationUsage(generationId, usage);
          if (providerContext !== undefined) {
            this.store.setProviderContext(generationId, providerContext);
            this.store.setGenerationStepContext(generationId, currentStepIndex, providerContext);
          }
          return { calls, stopReason };
        }
      };

      for (; maxToolRounds === null || stepIndex < maxToolRounds; stepIndex += 1) {
        job.controller.signal.throwIfAborted();
        if (stepIndex > 0 && this.store.hasPendingSteer(record.conversationId)) {
          this.store.finishGeneration(generationId, "completed", { stopReason: "steered" });
          this.emitStatus(generationId, "completed", "steered");
          return;
        }
        const stepToolMap = exposedToolMap();
        const loopNudge = repeatedOutcomeCount >= DOOM_LOOP_NUDGE_STREAK
          ? `<loop_guard>You have repeated the exact same tool call(s) with identical results ${repeatedOutcomeCount} times in a row. Stop repeating the same action: diagnose why nothing changed, try a genuinely different approach, or explain the blocker to the user.</loop_guard>`
          : undefined;
        const { calls, stopReason } = await runModelStep(stepIndex, stepToolMap, loopNudge);
        if (!calls.length) {
          job.controller.signal.throwIfAborted();
          this.store.finishGeneration(generationId, "completed", { stopReason });
          this.emitStatus(generationId, "completed", stopReason);
          return;
        }

        const persisted = [];
        const preFailed = new Map<string, string>();
        for (const [index, call] of calls.entries()) {
          const definition = stepToolMap.get(call.name);
          let args: Record<string, unknown> | null = null;
          let argumentError: string | null = null;
          let storedCall = call;
          try {
            args = parseToolArguments(call.arguments);
            if (definition) validateToolArguments(definition, args);
          } catch (error) {
            argumentError = error instanceof Error ? error.message : String(error);
            if (!args) {
              storedCall = { ...call, arguments: JSON.stringify({ _invalid_arguments: call.arguments.slice(0, 1000) }) };
            }
          }
          const override = argumentError || !definition || definition.containerAutoApproval || call.name === SEARCH_TOOLS_NAME
            ? "never"
            : toolPolicy.approvalOverrides[call.name] ?? "default";
          const requiresApproval = argumentError
            ? false
            : override === "always" || (override === "default" && await (definition?.requiresApproval(args ?? {}) ?? false));
          job.controller.signal.throwIfAborted();
          let saved = this.store.upsertToolCall(generationId, storedCall, stepIndex * 1000 + index, stepIndex, requiresApproval);
          const formatted = args ? await formatTool(definition?.formatArguments, args) : undefined;
          job.controller.signal.throwIfAborted();
          saved = this.store.updateToolCall(saved.id, { presentation: { ...(formatted ? { arguments: formatted } : {}), ...(definition && (!definition.sourceKind || definition.sourceKind === "builtin") ? { builtin: { name: call.name, version: 1 as const } } : {}) } })!;
          if (argumentError) {
            preFailed.set(saved.id, argumentError);
          } else {
            this.emit(generationId, { type: "tool-call", generationId, toolCall: saved });
          }
          persisted.push(saved);
        }
        if (persisted.some((call) => call.approvalState === "pending")) {
          job.controller.signal.throwIfAborted();
          this.waitForApproval(generationId);
          return;
        }
        const allFailed = await this.executeTools(record, persisted, stepToolMap, exposeAuthorized, job.controller.signal, preFailed, Boolean(searchTool), consecutiveFailedSteps);
        consecutiveFailedSteps = allFailed ? consecutiveFailedSteps + 1 : 0;
        const completedStepCalls = persisted.map((call) => this.store.getToolCall(call.id) ?? call);
        const outcomeSig = stepOutcomeSignature(completedStepCalls);
        if (outcomeSig && outcomeSig === lastOutcomeSignature) {
          repeatedOutcomeCount += 1;
        } else {
          lastOutcomeSignature = outcomeSig;
          repeatedOutcomeCount = outcomeSig ? 1 : 0;
        }
        job.controller.signal.throwIfAborted();
        if (this.store.hasPendingSteer(record.conversationId)) {
          this.store.finishGeneration(generationId, "completed", { stopReason: "steered" });
          this.emitStatus(generationId, "completed", "steered");
          return;
        }
        if (repeatedOutcomeCount >= DOOM_LOOP_PAUSE_STREAK) {
          this.waitForContinue(generationId, "doom_loop");
          return;
        }
        if (consecutiveFailedSteps >= STALLED_FAILURE_PAUSE_STREAK) {
          this.waitForContinue(generationId, "stalled_failures");
          return;
        }
      }
      // Explicit finite maxToolRounds reached: pause in a resumable state so the user can continue seamlessly.
      this.waitForContinue(generationId, "max_tool_rounds");
      return;
    } catch (error) {
      if (job.detached) return;
      flush();
      if (job.controller.signal.aborted) {
        this.store.finishGeneration(generationId, "stopped", { stopReason: "cancelled" });
        this.emitStatus(generationId, "stopped", "cancelled");
        return;
      }
      const normalized = normalizeError(error);
      this.fail(generationId, normalized.code, normalized.message, normalized.i18n);
    }
  }

  private waitForApproval(generationId: string): void {
    this.store.setGenerationWaitingApproval(generationId);
    this.emitStatus(generationId, "waiting-approval", "tool_approval");
  }

  private waitForContinue(generationId: string, reason: "max_tool_rounds" | "doom_loop" | "stalled_failures"): void {
    this.store.setGenerationWaitingContinue(generationId, reason);
    this.emitStatus(generationId, "waiting-continue", reason);
  }

  private async executeTools(
    record: GenerationRecord,
    calls: ReturnType<Store["listToolCalls"]>,
    toolMap: Map<string, ServerTool>,
    exposeAuthorized: (names: string[]) => void,
    signal: AbortSignal,
    preFailed: Map<string, string> = new Map(),
    hasSearchTool = false,
    consecutiveFailedSteps = 0
  ): Promise<boolean> {
    const generationId = record.id;
    let failedCount = 0;

    const isParallelSafe = (call: ReturnType<Store["listToolCalls"]>[number]): boolean => {
      if (call.approvalState === "denied" || preFailed.has(call.id)) return false;
      const tool = toolMap.get(call.name);
      return Boolean(tool && !tool.activatesTools && CONCURRENCY_SAFE_READONLY_TOOLS.has(call.name));
    };

    const runOne = async (call: ReturnType<Store["listToolCalls"]>[number]): Promise<void> => {
      signal.throwIfAborted();
      if (call.approvalState === "denied") {
        const updated = this.store.updateToolCall(call.id, {
          output: JSON.stringify({ error: "Tool execution denied by user" }),
          completedAt: Date.now()
        })!;
        this.emit(generationId, { type: "tool-call", generationId, toolCall: updated });
        return;
      }
      const preError = preFailed.get(call.id);
      if (preError) {
        failedCount += 1;
        const nudge = consecutiveFailedSteps + 1 >= MAX_CONSECUTIVE_FAILED_STEPS
          ? " Multiple consecutive tool calls failed; pause, reconsider your approach, or report the blocker."
          : "";
        const failed = this.store.updateToolCall(call.id, {
          approvalState: "failed",
          error: preError,
          output: JSON.stringify({ error: `${preError}${nudge}` }),
          completedAt: Date.now()
        })!;
        this.emit(generationId, { type: "tool-call", generationId, toolCall: failed });
        return;
      }
      const tool = toolMap.get(call.name);
      const running = this.store.updateToolCall(call.id, { approvalState: "running", startedAt: Date.now() })!;
      this.emit(generationId, { type: "tool-call", generationId, toolCall: running });
      try {
        if (!tool) throw new Error(`Tool ${call.name} is not available`);
        const parsedArgs = parseToolArguments(call.arguments);
        const rawOutput = await tool.execute(parsedArgs, signal, {
          conversationId: record.conversationId, generationId, toolCallId: call.id, snapshot: record.agentSnapshot
        });
        signal.throwIfAborted();
        const output = await this.dependencies.persistToolOutput(
          this.store,
          call.id,
          rawOutput,
          record.conversationId
        );
        signal.throwIfAborted();
        const completed = this.store.updateToolCall(call.id, {
          approvalState: "completed", output, error: null, completedAt: Date.now()
        })!;
        this.emit(generationId, { type: "tool-call", generationId, toolCall: completed });
        const formatted = await formatTool(tool.formatResult, { input: parsedArgs, output, error: null });
        signal.throwIfAborted();
        if (formatted) {
          const presented = this.store.updateToolCall(call.id, { presentation: { ...call.presentation, result: formatted } })!;
          this.emit(generationId, { type: "tool-call", generationId, toolCall: presented });
        }
        if (tool.activatesTools) exposeAuthorized(await tool.activatesTools(parsedArgs));
      } catch (error) {
        if (signal.aborted && !(error instanceof ShellError)) throw error;
        if (!this.jobs.has(generationId)) throw error;
        failedCount += 1;
        const shown = describeNetworkError(error) ?? error;
        const message = shown instanceof Error ? shown.message : "Tool execution failed";
        const hint = !tool && hasSearchTool
          ? "This tool is not currently loaded. Call search_tools to find and load authorized lazy tools."
          : consecutiveFailedSteps + 1 >= MAX_CONSECUTIVE_FAILED_STEPS
            ? "Multiple consecutive tool calls failed; reconsider your approach or report the blocker to the user."
            : undefined;
        const rawError = JSON.stringify({
          error: message,
          ...(hint ? { hint } : {}),
          ...(error instanceof ShellError ? error.result : {})
        });
        const output = await this.dependencies.persistToolOutput(this.store, call.id, rawError, record.conversationId).catch(() => JSON.stringify({
          error: message.slice(0, MAX_TOOL_OUTPUT),
          ...(hint ? { hint } : {}),
          ...(error instanceof ShellError ? {
            ...error.result, ...truncateShellToolOutput(error.result.stdout, error.result.stderr, MAX_TOOL_OUTPUT), truncated: true
          } : {})
        }));
        if (!this.jobs.has(generationId)) throw error;
        const failed = this.store.updateToolCall(call.id, {
          approvalState: "failed",
          error: message,
          ...(errorI18n(shown) ? { errorI18n: errorI18n(shown)! } : {}),
          output,
          completedAt: Date.now()
        })!;
        this.emit(generationId, { type: "tool-call", generationId, toolCall: failed });
        if (signal.aborted) throw error;
        let parsedForFormat: Record<string, unknown> = {};
        try { parsedForFormat = parseToolArguments(call.arguments); } catch { /* Invalid JSON arguments */ }
        const formatted = await formatTool(tool?.formatResult, { input: parsedForFormat, output, error: message });
        if (!this.jobs.has(generationId) || signal.aborted) throw error;
        if (formatted) {
          const presented = this.store.updateToolCall(call.id, { presentation: { ...call.presentation, result: formatted } })!;
          this.emit(generationId, { type: "tool-call", generationId, toolCall: presented });
        }
      }
    };

    let cursor = 0;
    while (cursor < calls.length) {
      signal.throwIfAborted();
      if (isParallelSafe(calls[cursor]!)) {
        const batch: ReturnType<Store["listToolCalls"]> = [];
        while (cursor < calls.length && isParallelSafe(calls[cursor]!)) {
          batch.push(calls[cursor]!);
          cursor += 1;
        }
        if (batch.length === 1) {
          await runOne(batch[0]!);
        } else {
          for (let offset = 0; offset < batch.length; offset += MAX_PARALLEL_READONLY_TOOLS) {
            await Promise.all(batch.slice(offset, offset + MAX_PARALLEL_READONLY_TOOLS).map(runOne));
          }
        }
      } else {
        await runOne(calls[cursor]!);
        cursor += 1;
      }
    }
    return calls.length > 0 && failedCount === calls.length;
  }

  private fail(generationId: string, code: string, message: string, i18n?: LocalizedMessage): void {
    this.store.finishGeneration(generationId, "failed", { code, message, ...(i18n ? { i18n } : {}) });
    this.emit(generationId, { type: "error", generationId, code, message, ...(i18n ? { i18n } : {}) });
    this.emitStatus(generationId, "failed");
  }

  private emitStatus(generationId: string, status: GenerationStatus, stopReason?: string): void {
    this.dependencies.onStateChange?.(generationId);
    this.emit(generationId, {
      type: "status",
      generationId,
      status,
      ...(stopReason ? { stopReason } : {})
    });
  }
}

function normalizeError(error: unknown): { code: string; message: string; i18n?: LocalizedMessage } {
  error = describeNetworkError(error) ?? error;
  if (error instanceof ProviderError || error instanceof ContextError || error instanceof StoreError || error instanceof AcpClientError) {
    return { code: error.code, message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error)! } : {}) };
  }
  if (error instanceof Error) return { code: "generation_failed", message: error.message, ...(errorI18n(error) ? { i18n: errorI18n(error)! } : {}) };
  return { code: "generation_failed", message: "生成失败", i18n: { key: "error.generation_failed" } };
}

/**
 * Providers report cumulative block text. Checking the tail of the old text is
 * enough to tell an append from a rewrite without rescanning the whole reply.
 */
function extends_(previous: string, next: string): boolean {
  if (next.length < previous.length) return false;
  const start = Math.max(0, previous.length - 64);
  return next.startsWith(previous.slice(start), start);
}

function cleanUsage(usage: UsageDto): UsageDto {
  const result = Object.fromEntries(
    Object.entries(usage).filter(([, value]) => value !== undefined)
  ) as UsageDto;
  if (
    result.totalTokens === undefined
    && (result.inputTokens !== undefined || result.outputTokens !== undefined)
  ) {
    result.totalTokens = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
  }
  return result;
}

function addUsage(current: UsageDto, next: UsageDto): UsageDto {
  const normalizedCurrent = cleanUsage(current);
  const normalizedNext = cleanUsage(next);
  const result: UsageDto = {};
  for (const key of ["inputTokens", "outputTokens", "reasoningTokens", "cachedInputTokens", "totalTokens"] as const) {
    if (normalizedCurrent[key] !== undefined || normalizedNext[key] !== undefined) {
      result[key] = (normalizedCurrent[key] ?? 0) + (normalizedNext[key] ?? 0);
    }
  }
  return result;
}

function parseToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Tool arguments must be an object");
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(`Invalid tool arguments: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function validateToolArguments(tool: ServerTool, input: Record<string, unknown>): void {
  validateToolInput(tool.definition.name, tool.definition.inputSchema, input);
}

function nextStepIndex(calls: ReturnType<Store["listToolCalls"]>): number {
  if (!calls.length) return 0;
  return Math.floor(Math.max(...calls.map((call) => call.index)) / 1000) + 1;
}

function stepOutcomeSignature(calls: ReturnType<Store["listToolCalls"]>): string | null {
  if (!calls.length || calls.every((call) => POLLING_TOOLS.has(call.name))) return null;
  return calls
    .map((call) => `${call.name}:${call.arguments}:${call.approvalState}:${call.error ?? ""}:${(call.output ?? "").slice(0, 512)}:${(call.output ?? "").slice(-256)}`)
    .sort()
    .join("|");
}

async function restoreExposedTools(
  calls: ReturnType<Store["listToolCalls"]>,
  authorizedTools: Map<string, ServerTool>,
  exposeAuthorized: (names: string[]) => void
): Promise<void> {
  for (const call of calls) {
    if (call.approvalState !== "completed" || call.output === null) continue;
    if (call.name === SEARCH_TOOLS_NAME) {
      try {
        const parsed = JSON.parse(call.output) as { loadedToolNames?: unknown };
        if (Array.isArray(parsed.loadedToolNames)) {
          exposeAuthorized(parsed.loadedToolNames.filter((name): name is string => typeof name === "string"));
        }
      } catch {
        // A malformed historical meta-tool result grants no tool exposure.
      }
      continue;
    }
    const tool = authorizedTools.get(call.name);
    if (!tool?.activatesTools) continue;
    try {
      exposeAuthorized(await tool.activatesTools(parseToolArguments(call.arguments)));
    } catch {
      // Missing historical activation metadata must not broaden authority.
    }
  }
}
