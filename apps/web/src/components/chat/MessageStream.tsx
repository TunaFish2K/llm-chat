import { AnimatedDisclosure } from "../AnimatedDisclosure";
import { displayStore } from "../../lib/local-display";
import { displayError } from "../../lib/error-display";
import { t, useLocale } from "../../lib/i18n";
import { useStickToBottom } from "./useStickToBottom";
import { ToolCallContent, ToolCallSummary } from "./ToolPresentation";
import { memo, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Gauge,
  GitFork,
  LoaderCircle,
  Minimize2,
  Pencil,
  RotateCcw,
  Settings2,
  Square,
  Wrench
} from "lucide-react";
import { InfoHint } from "../InfoHint";
import { CancelGenerationButton } from "./CancelGenerationButton";
import type { GenerationDto, ImageGenerationJobDto, MessageDto, ToolCallDto } from "@llm-chat/contracts";
import { endpoints } from "../../lib/api";
import { appStore, isGenerationActive, loadMessages, selectGenerationImmediately, toastError } from "../../lib/app-state";
import type { ConversationBranchGroup } from "../../lib/conversation-tree";
import { formatCachedTokens, formatTime, formatTokens } from "../../lib/format";
import type { InspectionTarget } from "../../lib/inspection";
import { Markdown } from "../../lib/markdown";
import { useStore } from "../../lib/store";
import { StatusTag } from "../ui";
import { AssetGallery, CopyMessageAction, MessageAction } from "./atoms";
import { activeGeneration, answerText, groupTimeline, type ImageJobsByToolCall, type ProcessEntry } from "./model";
import type { Submission, SubmissionActions } from "../../lib/submission";

function toolStderr(output: string | null): string {
  if (!output) return "";
  try { const value = JSON.parse(output); return typeof value.stderr === "string" && value.stderr.trim() ? `：${value.stderr.trim().slice(-250)}` : ""; }
  catch { return ""; }
}

export interface StreamCallbacks {
  onInspect: (target: InspectionTarget) => void;
  onEdit: (message: MessageDto) => void;
  onRetry: (assistantMessageId: string) => void;
  onContinue: (messageId: string) => void;
  onGreetingFork: (message: MessageDto, greetingIndex: number) => void;
  onBranchChange: (conversationId: string) => void;
  /** True while a fork, retry request or generation is in flight; blocks new generation actions. */
  branching: boolean;
}

/** One turn in the transcript. */
export const MessageItem = memo(function MessageItem({
  conversationId,
  message,
  branchGroups = [],
  retryTargetId,
  imageJobs,
  enter = false,
  submission,
  callbacks
}: {
  conversationId: string;
  message: MessageDto;
  branchGroups?: ConversationBranchGroup[];
  retryTargetId?: string | undefined;
  imageJobs?: ImageJobsByToolCall | undefined;
  callbacks: StreamCallbacks;
  enter?: boolean;
  submission?: { value: Submission; actions: SubmissionActions } | undefined;
}) {
  useLocale();
  const [animateEntrance] = useState(enter);
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  const imageJob = message.imageGenerationJob ?? null;
  const generation = message.role === "assistant" ? activeGeneration(message) : null;
  const generatedAgent = message.greeting?.agent ?? generation?.generatedAgent;

  if (message.role === "user") {
    const pending = Boolean(submission && submission.value.status !== "unknown");
    const error = submission?.value.error;
    return (
      <article className={submission ? "msg pending-message" : "msg"} data-enter={animateEntrance || undefined} data-role="user"
        data-submission-id={submission?.value.id} aria-busy={pending || undefined}>
        {attachments.length ? <AssetGallery assets={attachments} /> : null}
        {message.text ? <div className="msg-bubble">{message.text}</div> : null}
        <MessageFooter busy={pending} metadata={<>
          <time>{formatTime(message.createdAt)}</time>
          {pending ? <LoaderCircle className="spin message-request-state" size={13} role="status" aria-label={t("MessageStream.generating")} /> : null}
          {submission && !pending ? <span className="message-request-state danger" role="alert" aria-label={error ? displayError(error) : t("Composer.submission_unknown")}
            title={error ? displayError(error) : t("Composer.submission_unknown")}><CircleAlert size={13} /></span> : null}
        </>} liveAction={submission ? <MessageAction label={t("CancelGenerationButton.stop_generation")} danger onClick={() => submission.actions.cancel(submission.value)}><Square size={14} fill="currentColor" /></MessageAction> : null}>
          <CopyMessageAction label={t("MessageStream.copy_message")} value={message.text ?? ""} icon="copy" disabled={!message.text?.trim()} />
          <MessageAction label={t("dialogs.edit_and_branch")} disabled={!submission && callbacks.branching} onClick={() => submission ? submission.actions.edit(submission.value) : callbacks.onEdit(message)}>
            <Pencil size={14} />
          </MessageAction>
          <span title={submission ? t("NotificationSettings.retry") : retryTargetId ? t("MessageStream.regenerate_the_corresponding_reply") : t("MessageStream.no_reply_to_retry_yet")}>
            <MessageAction label={submission ? t("NotificationSettings.retry") : t("MessageStream.retry_reply")} disabled={submission ? pending : callbacks.branching || !retryTargetId}
              onClick={() => submission ? submission.actions.retry(submission.value) : retryTargetId && callbacks.onRetry(retryTargetId)}>
              <RotateCcw size={14} />
            </MessageAction>
          </span>
          <BranchSwitchers groups={branchGroups} onChange={callbacks.onBranchChange} />
        </MessageFooter>
      </article>
    );
  }

  return (
    <article className="msg" data-enter={animateEntrance || undefined} data-role="assistant" aria-label={generatedAgent?.name ?? t("MessageStream.assistant_reply")}>
      {attachments.length ? <AssetGallery assets={attachments} /> : null}
      {generation ? (
        <GenerationTimeline
          conversationId={conversationId}
          message={message}
          generation={generation}
          imageJobs={imageJobs}
          branchGroups={branchGroups}
          callbacks={callbacks}
        />
      ) : message.text ? (
        <>
          <Markdown text={message.text} />
          <MessageFooter metadata={<span>{generatedAgent?.name ?? t("MessageStream.assistant")} · {message.greeting ? t("ChatView.greeting") : t("MessageStream.previous_reply")} · {formatTime(message.createdAt)}</span>}>
              <CopyMessageAction label={t("MessageStream.copy_reply")} value={message.text ?? ""} icon="clipboard" />
                {message.greeting && message.greeting.variants.length > 1 ? (
                  <VersionSwitcher
                    label={t("ChatView.greeting_selector")}
                    index={message.greeting.activeIndex}
                    total={message.greeting.variants.length}
                    disabled={callbacks.branching}
                    onChange={(index) => callbacks.onGreetingFork(message, index)}
                  />
                ) : null}
                <BranchSwitchers groups={branchGroups} onChange={callbacks.onBranchChange} />
          </MessageFooter>
        </>
      ) : attachments.length ? null : imageJob ? (
        <ImageGenerationStatus conversationId={conversationId} job={imageJob} />
      ) : (
        <p className="muted">{t("MessageStream.no_content_generated")}</p>
      )}
    </article>
  );
});

function ImageGenerationStatus({ conversationId, job }: { conversationId: string; job: ImageGenerationJobDto }) {
  useLocale();
  const [pending, setPending] = useState(false);
  const change = async (run: () => Promise<unknown>) => {
    if (pending) return;
    setPending(true);
    try { await run(); void loadMessages(conversationId).catch(toastError); }
    catch (error) { toastError(error); } finally { setPending(false); }
  };
  const label = job.status === "queued"
    ? t("MessageStream.image_task_queued")
    : job.status === "running"
    ? t("MessageStream.generating_image")
    : job.status === "waiting-provider"
    ? t("MessageStream.waiting_for_the_image_service")
    : job.status === "failed"
    ? t("MessageStream.image_generation_failed", { value1: (job.error ? displayError(job.error) : t("detail.unknown_error")) })
    : job.status === "cancelled"
    ? t("MessageStream.image_generation_canceled")
    : t("MessageStream.image_generated");
  const active = job.status === "queued" || job.status === "running" || job.status === "waiting-provider";
  const retryable = job.status === "failed" || job.status === "cancelled";
  return (
    <div className={job.status === "failed" ? "refusal-block" : "image-job-status"} role={job.status === "failed" ? "alert" : "status"} aria-busy={pending}>
      <span>{label}</span>
      {active ? (
        <MessageAction
          label={t("MessageStream.stop_image_generation")}
          danger
          disabled={pending}
          onClick={() => void change(() => endpoints.cancelImageGeneration(conversationId, job.id))}
        >
          {pending ? <LoaderCircle size={14} className="spin" /> : <Square size={14} fill="currentColor" />}
        </MessageAction>
      ) : retryable ? (
        <MessageAction
          label={t("MessageStream.retry_image_generation")}
          disabled={pending}
          onClick={() => void change(() => endpoints.retryImageGeneration(conversationId, job.id))}
        >
          {pending ? <LoaderCircle size={14} className="spin" /> : <RotateCcw size={14} />}
        </MessageAction>
      ) : null}
    </div>
  );
}

/**
 * Reasoning, answers and tool calls in the order the model emitted them, with
 * the per-generation controls underneath.
 */
function GenerationTimeline({
  conversationId,
  message,
  generation,
  imageJobs,
  branchGroups,
  callbacks
}: {
  conversationId: string;
  message: MessageDto;
  generation: GenerationDto;
  imageJobs?: ImageJobsByToolCall | undefined;
  branchGroups: ConversationBranchGroup[];
  callbacks: StreamCallbacks;
}) {
  useLocale();
  const collapsePolicy = useStore(displayStore, (state) => state.values.reasoningCollapsePolicy);
  const busy = isGenerationActive(generation.status);
  const timeline = groupTimeline(generation, imageJobs);
  const answer = answerText(generation);
  const versionIndex = message.generations.findIndex((item) => item.id === generation.id);

  const selectVersion = async (id: string) => {
    try {
      await selectGenerationImmediately(conversationId, message.id, id);
    } catch (error) {
      toastError(error);
    }
  };

  const inspectGeneration = () =>
    callbacks.onInspect({ kind: "generation", messageId: message.id, generationId: generation.id });

  return (
    <div className="stream" data-busy={busy || undefined}>
      {busy && timeline.length === 0 ? (
        <div className="stream-pending" role="status">
          <LoaderCircle className="spin" size={15} />
          <span>{generation.status === "queued" ? t("MessageStream.waiting_for_the_model") : t("MessageStream.generating")}</span>
        </div>
      ) : null}

      {timeline.map((item) => {
        if (item.kind === "process") {
          const first = item.entries[0]!;
          const key = first.kind === "block" ? `block:${first.block.stepIndex}:${first.block.index}` : `tool:${first.call.id}`;
          return <ProcessGroup key={`${generation.id}:${key}`} entries={item.entries} busy={busy} status={generation.status}
            imageJobs={imageJobs}
            autoOpen={collapsePolicy === "never-auto-collapse" || (collapsePolicy === "collapse-on-answer" && !item.followedByAnswer && busy)}
            onInspect={(toolCallId) => callbacks.onInspect({ kind: "tool", messageId: message.id, generationId: generation.id, toolCallId })} />;
        }
        if (item.kind === "image-result") {
          return item.jobs.length ? <div className="image-tool-results" key={`${generation.id}:image:${item.call.id}`}>
            {item.jobs.map((job) => <div key={job.id} className="image-tool-result" data-image-job-id={job.id}>
              {job.status !== "completed" || !job.outputAssets.length ? <ImageGenerationStatus conversationId={conversationId} job={job} /> : null}
              {job.outputAssets.length ? <AssetGallery assets={job.outputAssets} /> : null}
            </div>)}
          </div> : null;
        }
        const { block } = item;
        const blockKey = `${generation.id}:block:${block.stepIndex}:${block.index}`;
        if (block.type === "refusal") {
          return (
            <div className="refusal-block" role="alert" key={blockKey}>
              <strong>{t("MessageStream.the_model_refused_to_answer")}</strong>
              <p>{block.content}</p>
            </div>
          );
        }
        if (block.type === "unsupported") {
          return (
            <div className="unsupported-block" key={blockKey}>{t("MessageStream.unsupported_content_block", { value1: (block.content) })}</div>
          );
        }
        return <Markdown key={blockKey} text={block.content} streaming={!block.complete} />;
      })}

      {generation.context?.compactedSteps || generation.context?.prunedSteps ? (
        <div className="context-compaction-bar" role="status">
          {generation.context.compactedSteps ? (
            <span className="context-compaction-pill">
              <Minimize2 size={12} aria-hidden="true" />
              <InfoHint text={t("MessageStream.context_compacted_steps_hint", { value1: generation.context.compactedSteps })}>
                {t("MessageStream.context_compacted_steps", { value1: generation.context.compactedSteps })}
              </InfoHint>
            </span>
          ) : null}
          {generation.context.prunedSteps ? (
            <span className="context-compaction-pill">
              <Minimize2 size={12} aria-hidden="true" />
              <InfoHint text={t("MessageStream.context_pruned_steps_hint", { value1: generation.context.prunedSteps })}>
                {t("MessageStream.context_pruned_steps", { value1: generation.context.prunedSteps })}
              </InfoHint>
            </span>
          ) : null}
        </div>
      ) : null}
      {!busy && !generation.error && generation.status !== "completed" ? <div role="status"><StatusTag status={generation.status} /></div> : null}
      {!busy && !timeline.length && !generation.error && generation.status === "completed" ? <p className="small muted">{t("MessageStream.no_content_generated")}</p> : null}
      {generation.error ? (
        <div className="refusal-block" role="alert">
          <strong>{t("MessageStream.generation_failed", { value1: (generation.error.code) })}</strong>
          <p>{displayError(generation.error)}</p>
        </div>
      ) : null}
      {generation.stopReason && generation.status !== "completed" && generation.status !== "waiting-continue" ? (
        <p className="muted small">{t("MessageStream.stop_reason", { value1: (generation.stopReason) })}</p>
      ) : null}

      <MessageFooter busy={busy} liveAction={busy ? <CancelGenerationButton conversationId={conversationId} generationId={generation.id} className="act danger" /> : null}
        metadata={<>
          <span className="reply-identity" title={`${generation.generatedAgent?.name ?? t("MessageStream.assistant")} · ${message.generatedModel?.connectionName ?? generation.connectionName} / ${message.generatedModel?.displayName ?? generation.modelKey}`}>
            {generation.generatedAgent?.name ?? t("MessageStream.assistant")} · {message.generatedModel?.connectionName ?? generation.connectionName} / {message.generatedModel?.displayName ?? generation.modelKey}
          </span>
          <button type="button" className="usage-summary" aria-label={t("MessageStream.view_generation_usage")} onClick={inspectGeneration}>
            {generation.usage.inputTokens !== undefined ? <span>↑ {formatTokens(generation.usage.inputTokens)}</span> : null}
            {generation.usage.outputTokens !== undefined ? <span>↓ {formatTokens(generation.usage.outputTokens)}</span> : null}
            {generation.usage.cachedInputTokens !== undefined ? (
              <span>{t("MessageStream.cached", { value1: (formatCachedTokens(generation.usage.cachedInputTokens, generation.usage.inputTokens).replace(" tokens", "")) })}</span>
            ) : null}
            {generation.completedAt ? <span>{(Math.max(0, generation.completedAt - generation.createdAt) / 1000).toFixed(1)}s</span> : null}
          </button>
          <time className="reply-timestamp">{formatTime(message.createdAt)}</time>
        </>}>
          {answer ? (
            <CopyMessageAction label={t("MessageStream.copy_reply")} value={answer} icon="clipboard" />
          ) : null}
          {!busy ? (
            <>
              <MessageAction label={t("NotificationSettings.retry")} disabled={callbacks.branching} onClick={() => callbacks.onRetry(message.id)}>
                <RotateCcw size={14} />
              </MessageAction>
              <MessageAction
                label={t("MessageStream.continue_from_here")}
                disabled={callbacks.branching}
                onClick={() => callbacks.onContinue(message.id)}
              >
                <GitFork size={14} />
              </MessageAction>
            </>
          ) : null}
          <MessageAction label={t("MessageStream.inspect_generation")} onClick={inspectGeneration}>
            <Settings2 size={14} />
          </MessageAction>
          {message.generations.length > 1 ? (
            <VersionSwitcher
              label={t("MessageStream.switch_generation_version")}
              index={versionIndex}
              total={message.generations.length}
              onChange={(index) => {
                const item = message.generations[index];
                if (item) void selectVersion(item.id);
              }}
            />
          ) : null}
          <BranchSwitchers groups={branchGroups} onChange={callbacks.onBranchChange} />
      </MessageFooter>
    </div>
  );
}

export function MessageFooter({ metadata, children, liveAction, busy = false }: {
  metadata: ReactNode; children: ReactNode; liveAction?: ReactNode; busy?: boolean;
}) {
  useLocale();
  return <footer className="reply-footer">
    <div className="reply-inline">
      <div className="reply-metadata">{metadata}</div>
      <div className="stream-actions">{children}{busy ? liveAction : null}</div>
    </div>
  </footer>;
}

function ProcessGroup({ entries, busy, status, autoOpen, onInspect, imageJobs }: {
  entries: ProcessEntry[]; busy: boolean; status: GenerationDto["status"]; autoOpen: boolean; onInspect: (id: string) => void;
  imageJobs?: ImageJobsByToolCall | undefined;
}) {
  useLocale();
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? autoOpen;
  const tools = entries.flatMap((entry) => entry.kind === "tool" ? [entry.call] : []);
  const pending = tools.find((call) => call.approvalState === "pending");
  const activeTool = tools.find((call) => !call.completedAt && !call.error && call.approvalState !== "denied");
  const thinking = entries.some((entry) => entry.kind === "block" && !entry.block.complete);
  const active = busy && Boolean(pending || activeTool || thinking);
  const incomplete = thinking || Boolean(activeTool);
  const label = !busy && incomplete && status !== "completed" ? (status === "failed" ? t("MessageStream.processing_failed") : t("MessageStream.processing_stopped")) : pending ? t("index.waiting_for_approval") : activeTool && busy ? t("MessageStream.calling", { value1: (activeTool.name) }) : active ? t("MessageStream.reasoning") : t("MessageStream.reasoning_process");
  return <div className="process-group">
    <AnimatedDisclosure lazy className="process-disclosure" open={open} onOpenChange={setManualOpen} summary={<>
        {active ? <LoaderCircle size={13} className="spin" /> : <Gauge size={13} />}
        <span role={active ? "status" : undefined}>{label}</span>
        {tools.length ? <span className="process-count">{t("MessageStream.tool_calls", { count: Number((tools.length)), value1: (tools.length) })}</span> : null}
        <ChevronDown size={13} className="chev" />
      </>}>
      <div className="process-steps">
        {entries.map((entry) => entry.kind === "tool"
          ? <ToolCallDisclosure key={entry.call.id} call={entry.call} imageJobs={imageJobs?.get(entry.call.id)} onInspect={() => onInspect(entry.call.id)} />
          : <ReasoningContent key={`block:${entry.block.stepIndex}:${entry.block.index}`} content={entry.block.content} open={open} busy={busy} />)}
      </div>
    </AnimatedDisclosure>
    {!open ? tools.filter((call) => call.error && !imageJobs?.get(call.id)?.some((job) => job.error?.message === call.error)).map((call) => <div key={call.id} className="process-error" role="alert">
      <button className="link-button" onClick={() => onInspect(call.id)}>{call.name}</button>：{toolError(call)}{toolStderr(call.output)}
    </div>) : null}
  </div>;
}

function ReasoningContent({ content, open, busy }: { content: string; open: boolean; busy: boolean }) {
  useLocale();
  const scroll = useStickToBottom([content], open, { initialFollowing: busy, preservePosition: true });
  return <div className="process-reasoning">
    <div ref={scroll.ref} onScroll={scroll.onScroll} data-following-bottom={!scroll.detached || undefined} tabIndex={0} role="region" aria-label={t("MessageStream.reasoning_content")}>
      <div ref={scroll.contentRef}>{content}</div>
    </div>
  </div>;
}

export function VersionSwitcher({
  label,
  index,
  total,
  disabled = false,
  onChange
}: {
  label: string;
  index: number;
  total: number;
  disabled?: boolean;
  onChange: (index: number) => void;
}) {
  useLocale();
  const itemName = label.includes(t("ChatView.greeting")) ? t("MessageStream.opening_messages") : label.includes(t("MessageStream.branch")) ? t("MessageStream.branch") : t("MessageStream.version");
  return (
    <span className="version-switch" aria-label={label}>
      <button
        type="button"
        aria-label={t("MessageStream.previous", { value1: (itemName) })}
        disabled={disabled || index <= 0}
        onClick={() => onChange(index - 1)}
      >
        <ChevronLeft size={14} />
      </button>
      <span>{index + 1} / {total}</span>
      <button
        type="button"
        aria-label={t("MessageStream.next", { value1: (itemName) })}
        disabled={disabled || index >= total - 1}
        onClick={() => onChange(index + 1)}
      >
        <ChevronRight size={14} />
      </button>
    </span>
  );
}

export function BranchSwitchers({
  groups,
  onChange
}: {
  groups: ConversationBranchGroup[];
  onChange: (conversationId: string) => void;
}) {
  useLocale();
  return groups.length ? groups.map((group) => (
    <VersionSwitcher
      key={group.id}
      label={t("MessageStream.switch_conversation_branch")}
      index={group.activeIndex}
      total={group.conversationIds.length}
      onChange={(index) => {
        const conversationId = group.conversationIds[index];
        if (conversationId) onChange(conversationId);
      }}
    />
  )) : null;
}

/** Collapsed by default: arguments and output are inspection material, not prose. */
function ToolCallDisclosure({ call, onInspect, imageJobs }: { call: ToolCallDto; onInspect: () => void; imageJobs?: readonly ImageGenerationJobDto[] | undefined }) {
  useLocale();
  const inlineAssets = new Set(imageJobs?.flatMap((job) => job.outputAssets.map((asset) => asset.id)));
  const artifacts = call.artifacts.filter((asset) => !inlineAssets.has(asset.id));
  return (
    <AnimatedDisclosure lazy className="tool-call" state={call.approvalState} summary={<>
        <Wrench size={15} aria-hidden="true" />
        <code className="tool-call-name" title={call.name}>{call.name}</code>
        {call.origin === "platform" ? (
          <span className="tag accent">{t("acp.tool_origin_platform")}</span>
        ) : call.origin === "acp-native" ? (
          <span className="tag">{t("acp.tool_origin_native")}</span>
        ) : null}
        <ToolCallSummary call={call} />
        {call.error ? <span className="tool-error-summary" title={toolError(call)}>{toolError(call)}{toolStderr(call.output)}</span> : null}
        <span className="grow" />
        {call.approvalState === "pending" ? <span>{t("index.waiting_for_approval")}</span> : null}
        <StatusTag status={call.approvalState} />
        <button
          type="button"
          className="act"
          onClick={(event) => {
            event.preventDefault();
            onInspect();
          }}
          aria-label={t("MessageStream.inspect_tool_call")}
          title={t("MessageStream.inspect_tool_call")}
        >
          <Settings2 size={14} />
        </button>
        <ChevronDown className="chev" size={14} aria-hidden="true" />
      </>}>
      <div className="tool-call-details">
        <ToolCallContent key={call.id} call={call} />
        {artifacts.length ? <AssetGallery assets={artifacts} /> : null}
      </div>
    </AnimatedDisclosure>
  );
}

function toolError(call: ToolCallDto): string { return displayError({ message: call.error ?? "", ...(call.errorI18n ? { i18n: call.errorI18n } : {}) }); }
