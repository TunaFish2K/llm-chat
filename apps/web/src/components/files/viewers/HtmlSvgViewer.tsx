import { RotateCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FilePreviewMetaDto, FilePreviewSource, FilePreviewTextDto } from "@llm-chat/contracts";
import { endpoints } from "../../../lib/api";
import { useErrorState } from "../../../lib/error-display";
import { t, useLocale } from "../../../lib/i18n";
import { ErrorState, LoadingState } from "../../ui";
import { CodeViewer } from "./CodeViewer";

/**
 * Paseo-grade strict offline CSP for standalone HTML file previews:
 * scripts/styles inline work for self-contained diagrams/reports, while network,
 * forms, frames, objects, and parent/cookie access remain completely blocked.
 */
const STRICT_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'"
].join("; ");

function buildSandboxedHtmlDataUrl(html: string): string {
  const clean = html.startsWith("\uFEFF") ? html.slice(1) : html;
  const prologue = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STRICT_PREVIEW_CSP}">`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(prologue + clean)}`;
}

export function HtmlSvgViewer({
  source,
  meta,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact?: boolean;
}) {
  useLocale();
  const isSvg = meta.previewKind === "svg";
  const [view, setView] = useState<"preview" | "source">("preview");
  const [textData, setTextData] = useState<FilePreviewTextDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useErrorState(null);
  const [revision, setRevision] = useState(0);
  const [svgBg, setSvgBg] = useState<"checker" | "light" | "dark">("checker");
  const sourceKey = JSON.stringify(source);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await endpoints.previewText(source);
      setTextData(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
    } finally {
      setLoading(false);
    }
  }, [sourceKey]);

  useEffect(() => {
    setView("preview");
    void load();
  }, [sourceKey, meta.revision, load]);

  const rawText = useMemo(() => (textData ? textData.lines.join("\n") : ""), [textData]);
  const htmlUrl = useMemo(
    () => (!isSvg && rawText ? buildSandboxedHtmlDataUrl(rawText) : null),
    [isSvg, rawText]
  );

  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isSvg || !rawText) {
      setSvgBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([rawText], { type: "image/svg+xml;charset=utf-8" }));
    setSvgBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [isSvg, rawText]);

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!textData) return null;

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
          {!isSvg && view === "preview" ? (
            <>
              <span className="meta fp-sandbox-badge" title={t("FilePreview.sandbox_hint")}>
                <ShieldCheck size={13} aria-hidden="true" />
                {!compact ? <span>{t("FilePreview.sandbox_notice")}</span> : null}
              </span>
              <button
                type="button"
                className="icon-button"
                onClick={() => setRevision((v) => v + 1)}
                title={t("FilePreview.rerun")}
                aria-label={t("FilePreview.rerun")}
              >
                <RotateCw size={14} />
              </button>
            </>
          ) : null}
          {isSvg && view === "preview" ? (
            <div className="segmented" role="radiogroup" aria-label={t("FilePreview.bg_checker")}>
              <button
                type="button"
                role="radio"
                aria-checked={svgBg === "checker"}
                data-active={svgBg === "checker" || undefined}
                onClick={() => setSvgBg("checker")}
              >
                {compact ? "▦" : t("FilePreview.bg_checker")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={svgBg === "light"}
                data-active={svgBg === "light" || undefined}
                onClick={() => setSvgBg("light")}
              >
                {compact ? "☀" : t("FilePreview.bg_light")}
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={svgBg === "dark"}
                data-active={svgBg === "dark" || undefined}
                onClick={() => setSvgBg("dark")}
              >
                {compact ? "☾" : t("FilePreview.bg_dark")}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="fp-retained-layer" hidden={view !== "preview"}>
        {isSvg ? (
          <div className="fp-svg-stage" data-bg={svgBg}>
            {svgBlobUrl ? <img src={svgBlobUrl} alt={meta.fileName} /> : null}
          </div>
        ) : htmlUrl ? (
          <iframe
            key={`${htmlUrl}:${revision}`}
            className="fp-html-frame"
            title={meta.fileName}
            src={htmlUrl}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        ) : null}
      </div>

      {view === "source" ? (
        <div className="fp-retained-layer">
          <CodeViewer source={source} meta={meta} initialData={textData} compact={compact} />
        </div>
      ) : null}
    </div>
  );
}
