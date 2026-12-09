import { displayError } from "../../lib/error-display";
import { localizedToolFormatters } from "@llm-chat/i18n/tool-presentation";
import { t, useLocale, getLocale } from "../../lib/i18n";
import { Eye } from "lucide-react";
import { useMemo, useState } from "react";
import type { ToolCallDto, ToolPresentation } from "@llm-chat/contracts";
import { openWorkspaceFilePreview } from "../../lib/file-preview";
import { Markdown } from "../../lib/markdown";
import { CodeField, copyText } from "./atoms";
import { prettyJson } from "./model";

export function ToolCallSummary({ call }: { call: ToolCallDto }) {
  useLocale();
  const presentation = localizedPresentation(call);
  const summary = [presentation?.arguments?.summary, presentation?.result?.summary].filter(Boolean).join(" · ");
  return summary ? <span className="tool-markdown-summary"><Markdown text={summary} inline /></span> : null;
}

const WORKSPACE_FILE_TOOLS = new Set([
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "read_file",
  "write_file",
  "edit_file"
]);

function extractWorkspacePreviewTarget(call: ToolCallDto): { path: string; scope: "project" | "attachments"; line?: number } | null {
  if (!WORKSPACE_FILE_TOOLS.has(call.name)) return null;
  try {
    const parsed = JSON.parse(call.arguments) as Record<string, unknown>;
    const rawPath = typeof parsed.path === "string" ? parsed.path.trim() : typeof parsed.Path === "string" ? parsed.Path.trim() : "";
    if (!rawPath || rawPath.startsWith("/") || rawPath.includes("..")) return null;
    const scope = parsed.workspace === "attachments" ? "attachments" : "project";
    const rawLine = typeof parsed.offset === "number" ? parsed.offset : typeof parsed.StartLine === "number" ? parsed.StartLine : undefined;
    return { path: rawPath, scope, ...(rawLine && rawLine > 0 ? { line: Math.trunc(rawLine) } : {}) };
  } catch {
    return null;
  }
}

export function ToolCallContent({
  call,
  conversationId,
  hasWorkspace = false
}: {
  call: ToolCallDto;
  conversationId?: string | undefined;
  hasWorkspace?: boolean;
}) {
  useLocale();
  const presentation = localizedPresentation(call);
  const [raw, setRaw] = useState(false);
  const formatted = Boolean(presentation?.arguments?.detail || presentation?.result?.detail);
  const previewTarget = useMemo(() => extractWorkspacePreviewTarget(call), [call]);
  const canPreviewTarget = Boolean(
    previewTarget && conversationId && (previewTarget.scope === "attachments" || hasWorkspace)
  );
  return <div className="tool-presentation">
    <div className="tool-presentation-actions">
      {formatted ? <button type="button" className="link-button" aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? t("ToolPresentation.view_formatted_content") : t("ToolPresentation.view_raw_data")}</button> : null}
      {canPreviewTarget && previewTarget && conversationId ? (
        <button
          type="button"
          className="link-button"
          onClick={() => openWorkspaceFilePreview(conversationId, previewTarget.path, {
            scope: previewTarget.scope,
            ...(previewTarget.line ? { line: previewTarget.line } : {})
          })}
        >
          <Eye size={13} aria-hidden="true" />
          {t("FilePreview.preview_file")}
        </button>
      ) : null}
    </div>
    {!raw && presentation?.arguments?.detail
      ? <section><span className="small muted">{t("ToolPresentation.arguments")}</span><Markdown text={presentation.arguments.detail} /></section>
      : <RawToolField label={t("ToolPresentation.arguments")} value={call.arguments} />}
    {!raw && presentation?.result?.detail
      ? <section><span className="small muted">{t("InspectorPanel.output")}</span><Markdown text={presentation.result.detail} /></section>
      : call.output !== null ? <RawToolField label={t("InspectorPanel.output")} value={call.output} /> : null}
    {call.error ? <CodeField label={t("SettingsView.error")} value={toolError(call)} danger /> : null}
  </div>;
}

function RawToolField({ label, value }: { label: string; value: string }) {
  useLocale();
  const formatted = useMemo(() => prettyJson(value), [value]);
  return <section><button type="button" className="link-button" onClick={() => void copyText(value)}>{t("ToolPresentation.copy_raw", { value1: (label) })}</button><CodeField label={label} value={formatted} /></section>;
}

const presentationCache = new WeakMap<ToolCallDto, Map<string, ToolPresentation | undefined>>();
function localizedPresentation(call: ToolCallDto) {
  const locale = getLocale();
  const cached = presentationCache.get(call);
  if (cached?.has(locale)) return cached.get(locale);
  const result = formatPresentation(call);
  const values = cached ?? new Map<string, ToolPresentation | undefined>();
  values.set(locale, result);
  presentationCache.set(call, values);
  return result;
}
function formatPresentation(call: ToolCallDto): ToolPresentation | undefined {
  const descriptor = call.presentation?.builtin;
  if (descriptor?.version !== 1 || descriptor.name !== call.name) return call.presentation;
  const formatter = localizedToolFormatters(descriptor.name, getLocale());
  if (!formatter) return call.presentation;
  try {
    const input: unknown = JSON.parse(call.arguments);
    if (!input || typeof input !== "object" || Array.isArray(input)) return call.presentation;
    return {
      arguments: formatter.formatArguments(input as Record<string, unknown>),
      ...(call.output !== null ? { result: formatter.formatResult({ input: input as Record<string, unknown>, output: call.output, error: call.error ? toolError(call) : null }) } : {})
    };
  } catch { return call.presentation; }
}

function toolError(call: ToolCallDto): string { return displayError({ message: call.error ?? "", ...(call.errorI18n ? { i18n: call.errorI18n } : {}) }); }
