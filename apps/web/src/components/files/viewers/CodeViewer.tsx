import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, ChevronUp, Copy, Search, WrapText, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FilePreviewMetaDto, FilePreviewSource, FilePreviewTextDto } from "@llm-chat/contracts";
import { endpoints } from "../../../lib/api";
import { toastError } from "../../../lib/app-state";
import { useErrorState } from "../../../lib/error-display";
import { t, useLocale } from "../../../lib/i18n";
import { ErrorState, LoadingState } from "../../ui";

export function CodeViewer({
  source,
  meta,
  targetLine,
  initialData,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  targetLine?: number | undefined;
  initialData?: FilePreviewTextDto | null | undefined;
  compact?: boolean;
}) {
  useLocale();
  const [data, setData] = useState<FilePreviewTextDto | null>(initialData ?? null);
  const [loading, setLoading] = useState(!initialData);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useErrorState(null);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const sourceKey = JSON.stringify(source);

  const loadInitial = useCallback(async () => {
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
    if (initialData && initialData.revision === meta.revision) {
      setData(initialData);
      setLoading(false);
      return;
    }
    void loadInitial();
  }, [sourceKey, meta.revision, initialData, loadInitial]);

  const loadMore = async () => {
    if (!data || !data.truncated || loadingMore) return;
    setLoadingMore(true);
    try {
      const nextOffset = data.lineOffset + data.lines.length;
      const more = await endpoints.previewText(source, { mode: "plain", lineOffset: nextOffset, lineLimit: 1000 });
      setData((prev) =>
        prev
          ? {
              ...prev,
              lines: [...prev.lines, ...more.lines],
              truncated: more.truncated
            }
          : more
      );
    } catch (cause) {
      toastError(cause);
    } finally {
      setLoadingMore(false);
    }
  };

  const lines = data?.lines ?? [];
  const tokens = data?.tokens;

  const matchingLines = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const out: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.toLowerCase().includes(q)) out.push(i);
    }
    return out;
  }, [lines, findQuery]);

  useEffect(() => {
    setMatchCursor(0);
  }, [findQuery, sourceKey]);

  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => 21,
    overscan: 25
  });

  useEffect(() => {
    if (!targetLine || !lines.length) return;
    const idx = Math.max(0, Math.min(lines.length - 1, targetLine - 1));
    virtualizer.scrollToIndex(idx, { align: "center" });
  }, [targetLine, lines.length, virtualizer]);

  useEffect(() => {
    if (!matchingLines.length) return;
    const targetIdx = matchingLines[matchCursor % matchingLines.length];
    if (targetIdx !== undefined) {
      virtualizer.scrollToIndex(targetIdx, { align: "center" });
    }
  }, [matchingLines, matchCursor, virtualizer]);

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      setFindOpen(true);
      requestAnimationFrame(() => findInputRef.current?.focus());
    } else if (event.key === "Escape" && findOpen) {
      event.preventDefault();
      event.stopPropagation();
      setFindOpen(false);
    }
  };

  const copyAll = async () => {
    if (!data) return;
    try {
      await navigator.clipboard?.writeText(data.lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (cause) {
      toastError(cause);
    }
  };

  const maxLineChars = useMemo(() => {
    let max = 0;
    for (const line of lines) {
      if (line.length > max) max = line.length;
    }
    return max;
  }, [lines]);

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void loadInitial()} />;
  if (!data) return null;

  const activeMatchLine = matchingLines.length > 0 ? matchingLines[matchCursor % matchingLines.length] : -1;
  const lineNumWidth = Math.max(36, String(data.totalLines).length * 9 + 18);
  const canvasMinWidth = wrap ? "100%" : `max(100%, ${Math.ceil(lineNumWidth + maxLineChars * 8.2 + 36)}px)`;

  return (
    <div className="fp-code-shell" tabIndex={-1} onKeyDown={handleKeyDown}>
      <div className="fp-subbar">
        <span className="meta">
          {(data.language ?? meta.extension.toUpperCase()) || "TEXT"}
          {!compact ? ` · ${t("FilePreview.lines_count", { value1: data.totalLines })}` : ""}
        </span>
        <div className="fp-subbar-actions">
          <button
            type="button"
            className="icon-button"
            aria-pressed={wrap}
            onClick={() => setWrap((v) => !v)}
            title={t("FilePreview.wrap_lines")}
            aria-label={t("FilePreview.wrap_lines")}
          >
            <WrapText size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-pressed={findOpen}
            onClick={() => {
              setFindOpen((v) => !v);
              if (!findOpen) requestAnimationFrame(() => findInputRef.current?.focus());
            }}
            title={t("FilePreview.find_in_file")}
            aria-label={t("FilePreview.find_in_file")}
          >
            <Search size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => void copyAll()}
            title={copied ? t("FilePreview.copied") : t("FilePreview.copy_content")}
            aria-label={t("FilePreview.copy_content")}
          >
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </button>
        </div>
      </div>

      {findOpen ? (
        <div className="fp-find-bar" role="search">
          <Search size={13} aria-hidden="true" />
          <input
            ref={findInputRef}
            type="search"
            value={findQuery}
            onChange={(e) => setFindQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matchingLines.length) {
                e.preventDefault();
                setMatchCursor((c) => (c + (e.shiftKey ? -1 : 1) + matchingLines.length) % matchingLines.length);
              }
            }}
            placeholder={t("FilePreview.find_placeholder")}
            aria-label={t("FilePreview.find_placeholder")}
          />
          <span className="meta">
            {findQuery.trim()
              ? matchingLines.length
                ? t("FilePreview.find_count", { value1: (matchCursor % matchingLines.length) + 1, value2: matchingLines.length })
                : t("FilePreview.find_no_matches")
              : ""}
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={!matchingLines.length}
            onClick={() => setMatchCursor((c) => (c - 1 + matchingLines.length) % matchingLines.length)}
            aria-label={t("FilePreview.previous")}
          >
            <ChevronUp size={14} />
          </button>
          <button
            type="button"
            className="icon-button"
            disabled={!matchingLines.length}
            onClick={() => setMatchCursor((c) => (c + 1) % matchingLines.length)}
            aria-label={t("FilePreview.next")}
          >
            <ChevronDown size={14} />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={() => setFindOpen(false)}
            aria-label={t("FilePreview.close")}
          >
            <X size={14} />
          </button>
        </div>
      ) : null}

      <div ref={scrollerRef} className="fp-code-scroll" data-wrap={wrap || undefined}>
        <div
          className="fp-code-canvas"
          style={{ height: `${virtualizer.getTotalSize()}px`, position: "relative", minWidth: canvasMinWidth }}
        >
          {virtualizer.getVirtualItems().map((row) => {
            const lineIndex = row.index;
            const lineNumber = data.lineOffset + lineIndex + 1;
            const lineTokens = tokens?.[lineIndex];
            const isTarget = targetLine === lineNumber;
            const isMatch = lineIndex === activeMatchLine;
            return (
              <div
                key={row.key}
                data-index={row.index}
                ref={virtualizer.measureElement}
                className="fp-code-line"
                data-highlighted={isTarget || isMatch ? "true" : undefined}
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  width: "100%",
                  transform: `translateY(${row.start}px)`
                }}
              >
                <span className="fp-code-gutter" style={{ width: `${lineNumWidth}px` }} aria-hidden="true">
                  {lineNumber}
                </span>
                <span className="fp-code-content">
                  {lineTokens && lineTokens.length > 0 ? (
                    lineTokens.map(([text, light, dark], i) => (
                      <span
                        key={i}
                        className="fp-hl-tok"
                        style={{ "--hl-light": light, "--hl-dark": dark } as React.CSSProperties}
                      >
                        {text}
                      </span>
                    ))
                  ) : (
                    lines[lineIndex] || "\u00a0"
                  )}
                </span>
              </div>
            );
          })}
        </div>
        {data.truncated ? (
          <div className="fp-code-more">
            <button type="button" className="btn small" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? t("FilePreview.loading") : t("FilePreview.load_more_lines")}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
