import { Check, Copy } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FilePreviewMetaDto, FilePreviewSource, FilePreviewTextDto } from "@llm-chat/contracts";
import { endpoints } from "../../../lib/api";
import { toastError } from "../../../lib/app-state";
import { useErrorState } from "../../../lib/error-display";
import { t, useLocale } from "../../../lib/i18n";
import { Markdown, MarkdownWorkspaceProvider } from "../../../lib/markdown";
import { ErrorState, LoadingState } from "../../ui";
import { CodeViewer } from "./CodeViewer";

export function MarkdownFileViewer({
  source,
  meta,
  targetLine,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  targetLine?: number | undefined;
  compact?: boolean;
}) {
  useLocale();
  const [view, setView] = useState<"preview" | "source">(targetLine ? "source" : "preview");
  const [data, setData] = useState<FilePreviewTextDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useErrorState(null);
  const [copied, setCopied] = useState(false);
  const sourceKey = JSON.stringify(source);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await endpoints.previewText(source);
      setData(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
    } finally {
      setLoading(false);
    }
  }, [sourceKey]);

  useEffect(() => {
    setView(targetLine ? "source" : "preview");
    void load();
  }, [sourceKey, meta.revision, targetLine, load]);

  const rawMarkdown = useMemo(() => (data ? data.lines.join("\n") : ""), [data]);
  const bodyMarkdown = data?.body ?? rawMarkdown;
  const workspaceContext = useMemo(
    () =>
      source.kind === "workspace" && !source.zipEntry
        ? { conversationId: source.conversationId, scope: source.scope, filePath: source.path }
        : null,
    [source]
  );

  const copySource = async () => {
    try {
      await navigator.clipboard?.writeText(rawMarkdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (cause) {
      toastError(cause);
    }
  };

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!data) return null;

  return (
    <div className="fp-dual-shell">
      <div className="fp-subbar">
        <div className="segmented" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={view === "preview"}
            onClick={() => setView("preview")}
          >
            {t("FilePreview.mode_preview")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "source"}
            onClick={() => setView("source")}
          >
            {t("FilePreview.mode_source")}
          </button>
        </div>
        <div className="fp-subbar-actions">
          <button
            type="button"
            className="icon-button"
            onClick={() => void copySource()}
            title={copied ? t("FilePreview.copied") : t("FilePreview.copy_content")}
            aria-label={t("FilePreview.copy_content")}
          >
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
      </div>

      <div className="fp-retained-layer fp-doc-scroll" hidden={view !== "preview"}>
        <article className="fp-reading-frame">
          {data.frontmatter && data.frontmatter.length > 0 ? (
            <dl className="fp-frontmatter">
              {data.frontmatter.map((row) => (
                <div key={row.key} className="fp-frontmatter-row">
                  <dt className="mono">{row.key}</dt>
                  <dd>{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <MarkdownWorkspaceProvider value={workspaceContext}>
            <Markdown text={bodyMarkdown} />
          </MarkdownWorkspaceProvider>
        </article>
      </div>

      {view === "source" ? (
        <div className="fp-retained-layer">
          <CodeViewer source={source} meta={meta} initialData={data} targetLine={targetLine} compact={compact} />
        </div>
      ) : null}
    </div>
  );
}
