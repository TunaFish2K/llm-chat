import { createHash, randomUUID } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { errorI18n, withMessage } from "@llm-chat/i18n";
import type {
  AcpConfigOptionDto,
  GenerationDto,
  GenerationEvent,
  GenerationStatus,
  ToolCallDto,
  ToolPolicy,
  UsageDto
} from "@llm-chat/contracts";
import {
  ACP_PLATFORM_MCP_SERVER_NAME,
  filterSkillsForAcp,
  filterToolsForAcp,
  partitionMcpServersForAcp,
  type AcpMcpServerWithHeaders
} from "./acp-boundary";
import {
  AcpClientError,
  parseConfigOptions,
  type AcpClientManager,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpSessionResult
} from "./acp-client-manager";
import type { AcpMcpBridge, AcpMcpScopeHandle, AcpMcpServerEntry } from "./acp-mcp-bridge";
import { compileAcpPrompt } from "./acp-prompt-compiler";
import { materializeAcpSkillRoot } from "./acp-skill-staging";
import type { Store } from "./database";
import { StoreError } from "./errors";
import type { GenerationRecord } from "./generation-types";
import { attachmentFileName, type ImageService } from "./images";
import type { SkillManager } from "./skills";
import { formatTool } from "./tool-presentation";
import type { ServerTool } from "./tools";

export interface AcpGenerationExecutorDependencies {
  store: Store;
  acpClients: AcpClientManager;
  mcpBridge: AcpMcpBridge;
  skills: SkillManager;
  buildTools: (store: Store, record: GenerationRecord) => Promise<ServerTool[]>;
  persistToolOutput: (store: Store, callId: string, output: string) => Promise<string>;
  imageService?: ImageService;
}

export interface AcpRunCallbacks {
  signal: AbortSignal;
  isDetached: () => boolean;
  emit: (event: GenerationEvent) => void;
  setLatestBlock: (index: number, event: Extract<GenerationEvent, { type: "block-delta" }>) => void;
  waitForApprovalDecision: (toolCallId: string, signal: AbortSignal) => Promise<{ approved: boolean; reason?: string }>;
  emitStatus: (status: GenerationStatus, stopReason?: string) => void;
}

interface ApprovalGrant {
  toolName: string;
  argsKey: string;
  rowId: string;
}

interface PlatformCallSlot {
  rowId: string;
  acpCallId: string;
  toolName: string;
  argsKey: string;
  claimed: boolean;
}

export class AcpGenerationExecutor {
  constructor(private readonly deps: AcpGenerationExecutorDependencies) {}

  async run(record: GenerationRecord, callbacks: AcpRunCallbacks): Promise<void> {
    const { store, acpClients, mcpBridge, skills, buildTools, persistToolOutput, imageService } = this.deps;
    const generationId = record.id;
    const acpConfig = record.agentSnapshot.execution.acp;
    if (!acpConfig) {
      throw withMessage(new StoreError("acp_profile_not_found", "ACP Agent 未绑定 ACP 连接"), "error.acp_profile_not_found");
    }

    const profile = store.getAcpProfile(acpConfig.profileId);
    if (!profile) {
      throw withMessage(new StoreError("acp_profile_not_found", "ACP 连接不存在"), "error.acp_profile_not_found");
    }
    if (!profile.enabled) {
      throw withMessage(new StoreError("acp_profile_disabled", "ACP 连接已停用"), "error.acp_profile_disabled");
    }

    const cwd = record.agentSnapshot.workspacePath?.trim() || "";
    if (!cwd) {
      throw withMessage(new StoreError("acp_workspace_required", "ACP 对话必须先选择一个工作区目录"), "error.acp_workspace_required");
    }
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw withMessage(new StoreError("workspace_invalid", "所选工作区不是有效目录"), "error.acp_workspace_required");
      }
    } catch (error) {
      if (error instanceof StoreError) throw error;
      throw withMessage(new StoreError("workspace_invalid", "所选工作区目录不存在或不可访问"), "error.acp_workspace_required");
    }

    store.setGenerationRunning(generationId);
    callbacks.emitStatus("running");
    callbacks.signal.throwIfAborted();

    const client = await acpClients.acquireForConversation({
      conversationId: record.conversationId,
      profile,
      cwd
    });
    callbacks.signal.throwIfAborted();

    const allowHttpMcp = client.capabilities.mcpHttp
      && (profile.preset !== "antigravity" || profile.args.includes("--process-per-session"));

    const allMcpServers: AcpMcpServerWithHeaders[] = store.listMcpServers()
      .map((item) => store.getMcpServer(item.id))
      .filter((item): item is AcpMcpServerWithHeaders => Boolean(item));
    const mcpPartition = partitionMcpServersForAcp(allMcpServers, client.capabilities, allowHttpMcp);
    const passthroughNames = new Set(mcpPartition.passthroughHttpServers.map((server) => server.name));

    const allTools = await buildTools(store, record);
    callbacks.signal.throwIfAborted();

    const { bridgeSkills, stageableSkills } = filterSkillsForAcp(
      skills.list(),
      record.agentSnapshot.execution.enabledSkillIds
    );
    const toolPolicy = record.agentSnapshot.execution.tools;
    let bridgedTools = filterToolsForAcp(allTools, toolPolicy, passthroughNames);
    if (bridgeSkills.length === 0) {
      bridgedTools = bridgedTools.filter((tool) => tool.definition.name !== "use_skill");
    }
    const bridgedToolMap = new Map(bridgedTools.map((tool) => [tool.definition.name, tool]));

    const stagedSkillRoot = acpConfig.exposeSkillDirectory && client.capabilities.additionalDirectories && stageableSkills.length > 0
      ? await materializeAcpSkillRoot(store, record.conversationId, stageableSkills, record.agentSnapshot.skillRevisions)
      : null;

    const additionalDirectories: string[] = [];
    if (stagedSkillRoot) additionalDirectories.push(stagedSkillRoot.rootPath);

    const attachmentRoot = imageService?.attachmentWorkspace(record.conversationId) ?? null;
    if (attachmentRoot && await directoryHasEntries(attachmentRoot)) {
      additionalDirectories.push(attachmentRoot);
    }

    const compiledPrompt = compileAcpPrompt({
      store,
      acpConfig,
      capabilities: client.capabilities,
      bridgeSkills,
      stagedSkillRoot: stagedSkillRoot?.rootPath ?? null
    });

    // State for streaming blocks, tool calls, and unified single-approval coordination.
    let nextBlockIndex = 0;
    let activeBlock: { index: number; type: "text" | "reasoning"; content: string } | null = null;
    const dirtyBlocks = new Map<number, { type: "text" | "reasoning"; content: string; complete: boolean }>();
    let flushTimer: NodeJS.Timeout | undefined;
    let nextToolIndex = 0;
    let latestUsage: UsageDto = {};
    let contextWindowSize: number | undefined;
    let contextWindowUsed: number | undefined;

    const acpCallIdToRowId = new Map<string, string>();
    const platformOwnedRowIds = new Set<string>();
    const platformCallQueue: PlatformCallSlot[] = [];
    const approvalGrants: ApprovalGrant[] = [];
    let pendingApprovalCount = 0;

    const flushBlocks = () => {
      if (flushTimer) clearTimeout(flushTimer);
      flushTimer = undefined;
      if (callbacks.isDetached()) {
        dirtyBlocks.clear();
        return;
      }
      for (const [index, block] of dirtyBlocks) {
        store.updateGenerationBlock(generationId, index, block.type, block.content, block.complete);
      }
      dirtyBlocks.clear();
    };

    const scheduleFlush = () => {
      flushTimer ??= setTimeout(flushBlocks, 250);
    };

    const emitBlockState = (index: number, type: "text" | "reasoning", content: string, complete: boolean) => {
      dirtyBlocks.set(index, { type, content, complete });
      const delta: Extract<GenerationEvent, { type: "block-delta" }> = {
        type: "block-delta",
        generationId,
        block: {
          id: `${generationId}:${index}`,
          index,
          stepIndex: 0,
          type,
          content,
          complete
        }
      };
      callbacks.setLatestBlock(index, delta);
      callbacks.emit(delta);
      scheduleFlush();
    };

    const closeActiveBlock = () => {
      if (!activeBlock) return;
      emitBlockState(activeBlock.index, activeBlock.type, activeBlock.content, true);
      activeBlock = null;
    };

    const appendBlockChunk = (type: "text" | "reasoning", chunk: string) => {
      if (!chunk) return;
      if (activeBlock && activeBlock.type !== type) {
        closeActiveBlock();
      }
      if (!activeBlock) {
        activeBlock = { index: nextBlockIndex++, type, content: chunk };
      } else {
        activeBlock.content += chunk;
      }
      emitBlockState(activeBlock.index, activeBlock.type, activeBlock.content, false);
    };

    const requestUserApproval = async (
      rowId: string,
      signal: AbortSignal
    ): Promise<{ approved: boolean; reason?: string }> => {
      flushBlocks();
      pendingApprovalCount += 1;
      store.setGenerationWaitingApproval(generationId);
      callbacks.emitStatus("waiting-approval", "tool_approval");
      try {
        return await callbacks.waitForApprovalDecision(rowId, signal);
      } finally {
        pendingApprovalCount = Math.max(0, pendingApprovalCount - 1);
        if (pendingApprovalCount === 0 && !signal.aborted && !callbacks.isDetached()) {
          store.setGenerationRunning(generationId);
          callbacks.emitStatus("running");
        }
      }
    };

    let bridgeScope: AcpMcpScopeHandle | null = null;
    if (bridgedTools.length > 0) {
      bridgeScope = await mcpBridge.registerScope({
        tools: bridgedTools,
        onToolCall: async ({ tool, args, signal: mcpSignal }) => {
          const combinedSignal = AbortSignal.any([callbacks.signal, mcpSignal]);
          const argsJson = JSON.stringify(args);
          const argsKey = canonicalArgsKey(args);

          // 1. Check whether session/request_permission already approved this call.
          const grantIdx = findGrantIndex(approvalGrants, tool.definition.name, argsKey);
          const grant = grantIdx >= 0 ? approvalGrants.splice(grantIdx, 1)[0]! : null;

          // 2. Correlate with an existing ACP tool_call row or create a synthetic row.
          let rowId = grant?.rowId ?? null;
          if (!rowId) {
            const slot = claimPlatformSlot(platformCallQueue, tool.definition.name, argsKey);
            if (slot) rowId = slot.rowId;
          }

          let savedRow: ToolCallDto;
          if (rowId) {
            const existing = store.getToolCall(rowId);
            if (existing) {
              savedRow = existing;
            } else {
              rowId = null;
              savedRow = store.upsertToolCall(
                generationId,
                { id: randomUUID(), name: tool.definition.name, arguments: argsJson },
                nextToolIndex++,
                0,
                false,
                "platform"
              );
              rowId = savedRow.id;
            }
          } else {
            savedRow = store.upsertToolCall(
              generationId,
              { id: randomUUID(), name: tool.definition.name, arguments: argsJson },
              nextToolIndex++,
              0,
              false,
              "platform"
            );
            rowId = savedRow.id;
          }
          platformOwnedRowIds.add(rowId);

          const formattedArgs = await formatTool(tool.formatArguments, args);
          savedRow = store.updateToolCall(rowId, {
            presentation: {
              ...savedRow.presentation,
              ...(formattedArgs ? { arguments: formattedArgs } : {}),
              ...(!tool.sourceKind || tool.sourceKind === "builtin"
                ? { builtin: { name: tool.definition.name, version: 1 as const } }
                : {})
            }
          })!;
          callbacks.emit({ type: "tool-call", generationId, toolCall: savedRow });

          // 3. Enforce llm-chat ToolPolicy approval if ACP did not ask permission beforehand.
          if (!grant) {
            const needsApproval = await requiresPlatformApproval(tool, args, toolPolicy);
            if (needsApproval) {
              const pendingRow = store.updateToolCall(rowId, { approvalState: "pending" })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: pendingRow });
              const decision = await requestUserApproval(rowId, combinedSignal);
              if (!decision.approved) {
                const denyMsg = `Tool execution denied by user${decision.reason ? `: ${decision.reason}` : ""}`;
                const deniedRow = store.updateToolCall(rowId, {
                  approvalState: "denied",
                  output: JSON.stringify({ error: denyMsg }),
                  completedAt: Date.now()
                })!;
                callbacks.emit({ type: "tool-call", generationId, toolCall: deniedRow });
                throw new Error(denyMsg);
              }
            }
          }

          // 4. Execute platform tool and persist result + presentation.
          const runningRow = store.updateToolCall(rowId, { approvalState: "running", startedAt: Date.now() })!;
          callbacks.emit({ type: "tool-call", generationId, toolCall: runningRow });

          try {
            const rawOutput = await tool.execute(args, combinedSignal, {
              conversationId: record.conversationId,
              generationId,
              toolCallId: rowId,
              snapshot: record.agentSnapshot
            });
            const output = await persistToolOutput(store, rowId, rawOutput);
            const completedRow = store.updateToolCall(rowId, {
              approvalState: "completed",
              output,
              error: null,
              completedAt: Date.now()
            })!;
            callbacks.emit({ type: "tool-call", generationId, toolCall: completedRow });
            const formattedResult = await formatTool(tool.formatResult, { input: args, output, error: null });
            if (formattedResult) {
              const presented = store.updateToolCall(rowId, {
                presentation: { ...completedRow.presentation, result: formattedResult }
              })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: presented });
            }
            return output;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const rawError = JSON.stringify({ error: message });
            const output = await persistToolOutput(store, rowId, rawError).catch(() => JSON.stringify({ error: message.slice(0, 4096) }));
            const failedRow = store.updateToolCall(rowId, {
              approvalState: "failed",
              error: message,
              ...(errorI18n(error) ? { errorI18n: errorI18n(error)! } : {}),
              output,
              completedAt: Date.now()
            })!;
            callbacks.emit({ type: "tool-call", generationId, toolCall: failedRow });
            throw error;
          }
        }
      });
    }

    try {
      const mcpServers: AcpMcpServerEntry[] = [];
      if (bridgeScope) {
        mcpServers.push(allowHttpMcp ? bridgeScope.httpServerConfig : bridgeScope.stdioServerConfig);
      }
      for (const server of mcpPartition.passthroughHttpServers) {
        mcpServers.push({
          type: "http",
          name: server.name,
          url: server.url,
          headers: Object.entries(server.headers).map(([name, value]) => ({ name, value }))
        });
      }

      const sessionPromptArgs = buildSessionPromptFields(compiledPrompt);
      const configFingerprint = createHash("sha256").update(JSON.stringify({
        profileId: profile.id,
        cwd,
        bridged: bridgedTools.map((tool) => tool.definition.name).sort(),
        passthrough: mcpPartition.passthroughHttpServers.map((server) => server.name).sort(),
        skills: stagedSkillRoot?.skillNames ?? [],
        promptHash: compiledPrompt.hash,
        transport: allowHttpMcp ? "http" : "stdio"
      })).digest("hex").slice(0, 24);

      const existingSession = store.getConversationAcpSession(record.conversationId);
      let sessionResult: AcpSessionResult | null = null;
      let isNewSession = false;

      const canResume = Boolean(existingSession)
        && existingSession!.acpProfileId === profile.id
        && existingSession!.cwd === cwd
        && client.capabilities.resumeSession;

      if (canResume && existingSession) {
        try {
          sessionResult = await client.resumeSession({
            sessionId: existingSession.acpSessionId,
            cwd,
            mcpServers,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
            ...sessionPromptArgs
          });
        } catch (error) {
          if (error instanceof AcpClientError && error.isAuthRequired) throw error;
          sessionResult = null;
        }
      }

      if (!sessionResult) {
        isNewSession = true;
        sessionResult = await client.newSession({
          cwd,
          mcpServers,
          ...(additionalDirectories.length ? { additionalDirectories } : {}),
          ...sessionPromptArgs
        });
      }

      callbacks.signal.throwIfAborted();
      const sessionId = sessionResult.sessionId;
      let currentConfigOptions = sessionResult.configOptions;

      store.upsertConversationAcpSession({
        conversationId: record.conversationId,
        acpProfileId: profile.id,
        cwd,
        acpSessionId: sessionId,
        configFingerprint,
        promptHash: compiledPrompt.hash,
        skillRootPath: stagedSkillRoot?.rootPath ?? null,
        lastUsedAt: Date.now()
      });

      if (currentConfigOptions.length > 0) {
        store.setAcpProfileProbeResult(profile.id, {
          ...client.capabilities,
          configOptions: currentConfigOptions
        }, null);
      }

      // Apply ACP config overrides (model, thought_level, mode).
      const overrides = record.agentSnapshot.execution.acpOverrides;
      const desiredModel = overrides?.modelValue ?? acpConfig.defaultModelValue ?? null;
      const desiredEffort = overrides?.effortValue ?? acpConfig.defaultEffortValue ?? null;
      const desiredMode = overrides?.modeValue ?? acpConfig.defaultModeValue ?? null;

      currentConfigOptions = await applyConfigOption(client, sessionId, currentConfigOptions, "model", desiredModel);
      currentConfigOptions = await applyConfigOption(client, sessionId, currentConfigOptions, "thought_level", desiredEffort);
      currentConfigOptions = await applyConfigOption(client, sessionId, currentConfigOptions, "mode", desiredMode, true);

      // Build ACP prompt ContentBlock[].
      const promptBlocks = await buildUserPromptBlocks({
        store,
        record,
        compiledPromptText: isNewSession && compiledPrompt.delivery === "first-turn-fallback" ? compiledPrompt.text : null,
        supportsImageInput: client.capabilities.imageInput,
        imageService
      });

      // Set initial context metadata so Inspector displays live ACP details even mid-turn.
      const contextMetadata: NonNullable<GenerationDto["context"]> = {
        policy: "full",
        strategy: "acp-managed",
        summaryUsed: false,
        omittedMessages: 0,
        estimatedInputTokens: 0,
        acpSessionId: sessionId,
        acpPromptDelivery: compiledPrompt.delivery,
        acpBridgedTools: bridgedTools.length,
        acpPassthroughMcpServers: mcpPartition.passthroughHttpServers.map((server) => server.name)
      };
      store.setGenerationContext(generationId, contextMetadata);

      const promptResult = await client.prompt(sessionId, promptBlocks, {
        signal: callbacks.signal,
        onUpdate: (update) => {
          if (callbacks.isDetached()) return;
          const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
          if (kind === "agent_thought_chunk") {
            appendBlockChunk("reasoning", extractChunkText(update.content));
            return;
          }
          if (kind === "agent_message_chunk") {
            appendBlockChunk("text", extractChunkText(update.content));
            return;
          }
          if (kind === "plan" && Array.isArray(update.entries)) {
            const summary = update.entries
              .filter(isRecord)
              .map((entry) => `- [${String(entry.status ?? "pending")}] ${String(entry.content ?? "")}`)
              .join("\n");
            if (summary) appendBlockChunk("reasoning", `\n${summary}\n`);
            return;
          }
          if (kind === "tool_call") {
            closeActiveBlock();
            const acpCallId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : randomUUID();
            const platformMatch = extractPlatformTool(update, bridgedToolMap);
            const displayName = platformMatch?.toolName
              ?? (typeof update.name === "string" && update.name ? update.name
                : typeof update.title === "string" && update.title ? update.title : "acp_tool");
            const argsObj = platformMatch?.args
              ?? (isRecord(update.rawInput) ? update.rawInput : isRecord(update.args) ? update.args : {});
            const argsJson = JSON.stringify(argsObj);
            const origin = platformMatch ? "platform" : "acp-native";

            let rowId = acpCallIdToRowId.get(acpCallId);
            if (!rowId) {
              const saved = store.upsertToolCall(
                generationId,
                { id: randomUUID(), name: displayName, arguments: argsJson },
                nextToolIndex++,
                0,
                false,
                origin
              );
              rowId = saved.id;
              acpCallIdToRowId.set(acpCallId, rowId);
              const running = store.updateToolCall(rowId, {
                approvalState: "running",
                startedAt: Date.now()
              })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: running });
              if (platformMatch) {
                platformCallQueue.push({
                  rowId,
                  acpCallId,
                  toolName: platformMatch.toolName,
                  argsKey: canonicalArgsKey(platformMatch.args),
                  claimed: false
                });
              }
            }
            return;
          }
          if (kind === "tool_call_update") {
            const acpCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
            const rowId = acpCallId ? acpCallIdToRowId.get(acpCallId) : undefined;
            if (!rowId) return;
            // Platform bridge updates are authoritative for platform tools once completed/failed.
            const current = store.getToolCall(rowId);
            if (!current) return;
            if (platformOwnedRowIds.has(rowId) && (current.approvalState === "completed" || current.approvalState === "failed" || current.approvalState === "denied")) {
              return;
            }
            const status = typeof update.status === "string" ? update.status : "";
            const textOutput = extractToolUpdateOutput(update);
            if (status === "completed") {
              const updated = store.updateToolCall(rowId, {
                approvalState: "completed",
                ...(textOutput !== null ? { output: textOutput } : {}),
                completedAt: Date.now()
              })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: updated });
            } else if (status === "failed") {
              const updated = store.updateToolCall(rowId, {
                approvalState: "failed",
                error: textOutput ?? "ACP tool failed",
                ...(textOutput !== null ? { output: textOutput } : {}),
                completedAt: Date.now()
              })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: updated });
            } else if (textOutput !== null && !platformOwnedRowIds.has(rowId)) {
              const updated = store.updateToolCall(rowId, { output: textOutput })!;
              callbacks.emit({ type: "tool-call", generationId, toolCall: updated });
            }
            return;
          }
          if (kind === "usage_update") {
            if (typeof update.size === "number") contextWindowSize = update.size;
            if (typeof update.used === "number") contextWindowUsed = update.used;
            const mapped = mapAcpUsage(update);
            if (Object.keys(mapped).length > 0) {
              latestUsage = mapped;
              store.updateGenerationUsage(generationId, latestUsage);
              callbacks.emit({ type: "usage", generationId, usage: latestUsage });
            }
            return;
          }
          if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
            const parsedOptions = parseConfigOptions({ configOptions: update.configOptions });
            if (parsedOptions.length) {
              currentConfigOptions = parsedOptions;
              store.setAcpProfileProbeResult(profile.id, {
                ...client.capabilities,
                configOptions: currentConfigOptions
              }, null);
            }
          }
        },
        onPermissionRequest: async (req: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> => {
          if (callbacks.signal.aborted) return { outcome: "cancelled" };
          const toolCallObj = isRecord(req.toolCall) ? req.toolCall : {};
          const acpCallId = typeof toolCallObj.toolCallId === "string" && toolCallObj.toolCallId
            ? toolCallObj.toolCallId
            : randomUUID();
          const platformMatch = extractPlatformTool(toolCallObj, bridgedToolMap);
          const allowOptionId = pickPermissionOption(req.options, "allow");
          const rejectOptionId = pickPermissionOption(req.options, "reject");

          // Find or create the tool call row.
          let rowId = acpCallIdToRowId.get(acpCallId);
          if (!rowId) {
            const displayName = platformMatch?.toolName
              ?? (typeof toolCallObj.name === "string" && toolCallObj.name ? toolCallObj.name
                : typeof toolCallObj.title === "string" && toolCallObj.title ? toolCallObj.title : "acp_tool");
            const argsObj = platformMatch?.args
              ?? (isRecord(toolCallObj.rawInput) ? toolCallObj.rawInput : isRecord(toolCallObj.args) ? toolCallObj.args : {});
            const created = store.upsertToolCall(
              generationId,
              { id: randomUUID(), name: displayName, arguments: JSON.stringify(argsObj) },
              nextToolIndex++,
              0,
              true,
              platformMatch ? "platform" : "acp-native"
            );
            rowId = created.id;
            acpCallIdToRowId.set(acpCallId, rowId);
            if (platformMatch) {
              platformCallQueue.push({
                rowId,
                acpCallId,
                toolName: platformMatch.toolName,
                argsKey: canonicalArgsKey(platformMatch.args),
                claimed: false
              });
            }
          }

          // Platform tools honor llm-chat ToolPolicy so read-only / never-approval tools don't interrupt.
          if (platformMatch) {
            const tool = bridgedToolMap.get(platformMatch.toolName);
            if (tool) {
              const formattedArgs = await formatTool(tool.formatArguments, platformMatch.args);
              if (formattedArgs) {
                const existing = store.getToolCall(rowId);
                store.updateToolCall(rowId, {
                  presentation: {
                    ...existing?.presentation,
                    arguments: formattedArgs,
                    ...(!tool.sourceKind || tool.sourceKind === "builtin"
                      ? { builtin: { name: tool.definition.name, version: 1 as const } }
                      : {})
                  }
                });
              }
              const needsApproval = await requiresPlatformApproval(tool, platformMatch.args, toolPolicy);
              if (!needsApproval) {
                approvalGrants.push({
                  toolName: platformMatch.toolName,
                  argsKey: canonicalArgsKey(platformMatch.args),
                  rowId
                });
                const autoRow = store.updateToolCall(rowId, { approvalState: "auto" })!;
                callbacks.emit({ type: "tool-call", generationId, toolCall: autoRow });
                return allowOptionId ? { outcome: "selected", optionId: allowOptionId } : { outcome: "cancelled" };
              }
            }
          }

          // Native ACP tool or approval-required platform tool: wait for user decision.
          const pendingRow = store.updateToolCall(rowId, { approvalState: "pending" })!;
          callbacks.emit({ type: "tool-call", generationId, toolCall: pendingRow });
          const decision = await requestUserApproval(rowId, callbacks.signal);
          if (callbacks.signal.aborted) return { outcome: "cancelled" };

          if (decision.approved) {
            if (platformMatch) {
              approvalGrants.push({
                toolName: platformMatch.toolName,
                argsKey: canonicalArgsKey(platformMatch.args),
                rowId
              });
            }
            const approvedRow = store.updateToolCall(rowId, { approvalState: "approved" })!;
            callbacks.emit({ type: "tool-call", generationId, toolCall: approvedRow });
            return allowOptionId ? { outcome: "selected", optionId: allowOptionId } : { outcome: "cancelled" };
          }

          const deniedRow = store.updateToolCall(rowId, {
            approvalState: "denied",
            output: JSON.stringify({ error: `Tool execution denied by user${decision.reason ? `: ${decision.reason}` : ""}` }),
            completedAt: Date.now()
          })!;
          callbacks.emit({ type: "tool-call", generationId, toolCall: deniedRow });
          return rejectOptionId ? { outcome: "selected", optionId: rejectOptionId } : { outcome: "cancelled" };
        }
      });

      callbacks.signal.throwIfAborted();
      closeActiveBlock();
      flushBlocks();

      if (promptResult.usage) {
        latestUsage = mapAcpUsage(promptResult.usage);
        store.updateGenerationUsage(generationId, latestUsage);
        callbacks.emit({ type: "usage", generationId, usage: latestUsage });
      }

      store.setGenerationContext(generationId, {
        ...contextMetadata,
        ...(contextWindowSize !== undefined ? { contextWindow: contextWindowSize } : {}),
        ...(contextWindowUsed !== undefined ? { estimatedInputTokens: contextWindowUsed } : {})
      });

      store.upsertConversationAcpSession({
        conversationId: record.conversationId,
        acpProfileId: profile.id,
        cwd,
        acpSessionId: sessionId,
        configFingerprint,
        promptHash: compiledPrompt.hash,
        skillRootPath: stagedSkillRoot?.rootPath ?? null,
        lastUsedAt: Date.now()
      });

      store.finishGeneration(generationId, "completed", { stopReason: promptResult.stopReason });
      callbacks.emitStatus("completed", promptResult.stopReason);
    } finally {
      if (flushTimer) clearTimeout(flushTimer);
      bridgeScope?.unregister();
    }
  }
}

function buildSessionPromptFields(compiled: ReturnType<typeof compileAcpPrompt>): {
  systemPrompt?: { mode: "append"; content: Array<{ type: "text"; text: string }> };
  _meta?: Record<string, unknown>;
} {
  if (!compiled.text || compiled.delivery === "none" || compiled.delivery === "first-turn-fallback") {
    return {};
  }
  if (compiled.delivery === "standard-append") {
    return {
      systemPrompt: {
        mode: "append",
        content: [{ type: "text", text: compiled.text }]
      }
    };
  }
  return {
    _meta: {
      antigravity: {
        systemPrompt: {
          append: compiled.text
        }
      }
    }
  };
}

async function applyConfigOption(
  client: Awaited<ReturnType<AcpClientManager["acquireForConversation"]>>,
  sessionId: string,
  options: AcpConfigOptionDto[],
  category: string,
  desiredValue: string | null,
  fallbackSetMode = false
): Promise<AcpConfigOptionDto[]> {
  if (!desiredValue) return options;
  const option = options.find((item) => item.category === category || item.id === category);
  if (option) {
    if (option.currentValue === desiredValue) return options;
    try {
      const refreshed = await client.setConfigOption(sessionId, option.id, desiredValue);
      return refreshed ?? options;
    } catch {
      if (fallbackSetMode) {
        await client.setMode(sessionId, desiredValue).catch(() => {});
      }
      return options;
    }
  }
  if (fallbackSetMode) {
    await client.setMode(sessionId, desiredValue).catch(() => {});
  }
  return options;
}

async function buildUserPromptBlocks(options: {
  store: Store;
  record: GenerationRecord;
  compiledPromptText: string | null;
  supportsImageInput: boolean;
  imageService?: ImageService | undefined;
}): Promise<Array<Record<string, unknown>>> {
  const messages = options.store.listMessages(options.record.conversationId);
  const assistantIndex = messages.findIndex((msg) => msg.id === options.record.assistantMessageId);
  let userMessage = assistantIndex > 0 ? messages[assistantIndex - 1] : undefined;
  if (!userMessage || userMessage.role !== "user") {
    for (let i = (assistantIndex >= 0 ? assistantIndex - 1 : messages.length - 1); i >= 0; i -= 1) {
      if (messages[i]?.role === "user") {
        userMessage = messages[i];
        break;
      }
    }
  }

  let text = userMessage?.text ?? "";
  const attachments = userMessage?.attachments ?? [];
  const nonImageFiles = attachments.filter((asset) => asset.kind === "file");
  const imageAttachments = attachments.filter((asset) => asset.kind === "image");
  if (nonImageFiles.length > 0 && userMessage && options.imageService) {
    const incomingDir = resolve(options.imageService.attachmentWorkspace(options.record.conversationId), "incoming", userMessage.id);
    const paths = nonImageFiles.map((file) => `- ${file.fileName}: ${resolve(incomingDir, attachmentFileName(file))}`);
    text = `${text}${text ? "\n\n" : ""}[Attached files in additionalDirectories:\n${paths.join("\n")}]`;
  }

  if (options.compiledPromptText) {
    text = `${options.compiledPromptText}\n\n${text}`;
  }

  const blocks: Array<Record<string, unknown>> = [];
  if (text || imageAttachments.length === 0) {
    blocks.push({ type: "text", text });
  }

  if (options.supportsImageInput && options.imageService && imageAttachments.length > 0) {
    for (const image of imageAttachments) {
      try {
        const { asset, bytes } = await options.imageService.readAsset(image.id);
        blocks.push({
          type: "image",
          data: Buffer.from(bytes).toString("base64"),
          mimeType: asset.mimeType
        });
      } catch {
        // Ignore unreadable image assets rather than failing the whole prompt.
      }
    }
  }

  return blocks;
}

async function requiresPlatformApproval(
  tool: ServerTool,
  args: Record<string, unknown>,
  policy: ToolPolicy
): Promise<boolean> {
  const override = policy.approvalOverrides[tool.definition.name] ?? "default";
  if (override === "never") return false;
  if (override === "always") return true;
  return Boolean(await tool.requiresApproval(args));
}

function extractPlatformTool(
  toolCall: Record<string, unknown>,
  bridgedToolMap: Map<string, ServerTool>
): { toolName: string; args: Record<string, unknown> } | null {
  const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : isRecord(toolCall.args) ? toolCall.args : null;

  // Antigravity CLI format: call_mcp_tool({ ServerName: "llm-chat-platform", ToolName: "<name>", Arguments: {...} })
  if (rawInput && rawInput.ServerName === ACP_PLATFORM_MCP_SERVER_NAME && typeof rawInput.ToolName === "string") {
    const args = isRecord(rawInput.Arguments) ? rawInput.Arguments : {};
    return { toolName: rawInput.ToolName, args };
  }

  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  const prefix = `mcp__${ACP_PLATFORM_MCP_SERVER_NAME}__`;
  if (name.startsWith(prefix)) {
    const toolName = name.slice(prefix.length);
    return { toolName, args: rawInput ?? {} };
  }

  if (name && bridgedToolMap.has(name)) {
    return { toolName: name, args: rawInput ?? {} };
  }

  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  if (title.startsWith(prefix)) {
    return { toolName: title.slice(prefix.length), args: rawInput ?? {} };
  }

  return null;
}

function pickPermissionOption(
  options: AcpPermissionRequestParams["options"],
  decision: "allow" | "reject"
): string | null {
  if (!Array.isArray(options) || !options.length) return null;
  if (decision === "allow") {
    return options.find((opt) => opt.kind === "allow_once")?.optionId
      ?? options.find((opt) => opt.kind === "allow_always")?.optionId
      ?? options.find((opt) => /allow/i.test(opt.optionId) || /allow/i.test(opt.name ?? ""))?.optionId
      ?? options[0]!.optionId;
  }
  return options.find((opt) => opt.kind === "reject_once")?.optionId
    ?? options.find((opt) => opt.kind === "reject_always")?.optionId
    ?? options.find((opt) => /reject|deny/i.test(opt.optionId) || /reject|deny/i.test(opt.name ?? ""))?.optionId
    ?? null;
}

function extractChunkText(content: unknown): string {
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    return content.map((item) => extractChunkText(item)).join("");
  }
  return "";
}

function extractToolUpdateOutput(update: Record<string, unknown>): string | null {
  if (typeof update.rawOutput === "string") return update.rawOutput;
  if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      return JSON.stringify(update.rawOutput);
    } catch {
      return String(update.rawOutput);
    }
  }
  if (Array.isArray(update.content)) {
    const texts: string[] = [];
    for (const entry of update.content) {
      if (!isRecord(entry)) continue;
      if (entry.type === "content" && isRecord(entry.content) && typeof entry.content.text === "string") {
        texts.push(entry.content.text);
      } else if (typeof entry.text === "string") {
        texts.push(entry.text);
      } else if (entry.type === "diff" && typeof entry.path === "string") {
        texts.push(`Diff: ${entry.path}`);
      }
    }
    if (texts.length) return texts.join("\n");
  }
  return null;
}

function mapAcpUsage(raw: Record<string, unknown>): UsageDto {
  const usage: UsageDto = {};
  if (typeof raw.inputTokens === "number") usage.inputTokens = raw.inputTokens;
  if (typeof raw.outputTokens === "number") usage.outputTokens = raw.outputTokens;
  if (typeof raw.thoughtTokens === "number") usage.reasoningTokens = raw.thoughtTokens;
  if (typeof raw.cachedReadTokens === "number") usage.cachedInputTokens = raw.cachedReadTokens;
  if (typeof raw.totalTokens === "number") {
    usage.totalTokens = raw.totalTokens;
  } else if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return usage;
}

function canonicalArgsKey(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      sorted[key] = sortKeys(obj[key]);
    }
    return sorted;
  }
  return value;
}

function findGrantIndex(grants: ApprovalGrant[], toolName: string, argsKey: string): number {
  const exact = grants.findIndex((item) => item.toolName === toolName && item.argsKey === argsKey);
  if (exact >= 0) return exact;
  return grants.findIndex((item) => item.toolName === toolName);
}

function claimPlatformSlot(queue: PlatformCallSlot[], toolName: string, argsKey: string): PlatformCallSlot | null {
  const exact = queue.find((item) => !item.claimed && item.toolName === toolName && item.argsKey === argsKey);
  if (exact) {
    exact.claimed = true;
    return exact;
  }
  const fallback = queue.find((item) => !item.claimed && item.toolName === toolName);
  if (fallback) {
    fallback.claimed = true;
    return fallback;
  }
  return null;
}

async function directoryHasEntries(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return entries.length > 0;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
