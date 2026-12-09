import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  LoaderCircle,
  Lock,
  Search,
  X,
  ZoomIn,
  ZoomOut
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  FilePreviewMetaDto,
  FilePreviewPdfInfoDto,
  FilePreviewPdfSearchDto,
  FilePreviewPdfTextDto,
  FilePreviewSource
} from "@llm-chat/contracts";
import { ApiRequestError, endpoints } from "../../../lib/api";
import { toastError } from "../../../lib/app-state";
import { useErrorState } from "../../../lib/error-display";
import { t, useLocale } from "../../../lib/i18n";
import { ErrorState, LoadingState } from "../../ui";

const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];

export function PdfFileViewer({
  source,
  meta,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact?: boolean;
}) {
  useLocale();
  const [info, setInfo] = useState<FilePreviewPdfInfoDto | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(true);
  const [error, setError] = useErrorState(null);
  const [password, setPassword] = useState<string | undefined>(undefined);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pageDraft, setPageDraft] = useState("1");
  const [zoomIdx, setZoomIdx] = useState(2); // 1.25x sharp default
  const [mode, setMode] = useState<"page" | "text">("page");
  const [pageUrl, setPageUrl] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [pageText, setPageText] = useState<FilePreviewPdfTextDto | null>(null);
  const [loadingText, setLoadingText] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchResult, setSearchResult] = useState<FilePreviewPdfSearchDto | null>(null);

  const sourceKey = JSON.stringify(source);
  const prevBlobUrl = useRef<string | null>(null);

  const loadInfo = useCallback(
    async (pwd?: string) => {
      setLoadingInfo(true);
      setError(null);
      setPasswordError(null);
      try {
        const res = await endpoints.previewPdfInfo(source, pwd);
        setInfo(res);
        setPage(1);
        setPageDraft("1");
      } catch (cause) {
        if (cause instanceof ApiRequestError && cause.code === "preview_pdf_password_invalid") {
          setPasswordError(t("FilePreview.pdf_password_invalid"));
        } else {
          setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
        }
      } finally {
        setLoadingInfo(false);
      }
    },
    [sourceKey]
  );

  useEffect(() => {
    setPassword(undefined);
    setPasswordInput("");
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResult(null);
    setMode("page");
    void loadInfo(undefined);
  }, [sourceKey, meta.revision, loadInfo]);

  const unlocked = Boolean(info && (!info.encrypted || info.pageCount > 0));
  const scale = ZOOM_STEPS[zoomIdx] ?? 1.25;

  useEffect(() => {
    if (!unlocked || mode !== "page") return;
    const controller = new AbortController();
    setRendering(true);
    void endpoints
      .previewPdfRender(source, page, scale, password, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        if (prevBlobUrl.current) URL.revokeObjectURL(prevBlobUrl.current);
        prevBlobUrl.current = url;
        setPageUrl(url);
        setRendering(false);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setRendering(false);
          toastError(cause);
        }
      });
    return () => controller.abort();
  }, [unlocked, mode, sourceKey, page, scale, password]);

  useEffect(() => () => {
    if (prevBlobUrl.current) {
      URL.revokeObjectURL(prevBlobUrl.current);
      prevBlobUrl.current = null;
    }
  }, []);

  useEffect(() => {
    if (!unlocked || mode !== "text") return;
    const controller = new AbortController();
    setLoadingText(true);
    void endpoints
      .previewPdfText(source, page, password, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setPageText(res);
          setLoadingText(false);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setLoadingText(false);
          toastError(cause);
        }
      });
    return () => controller.abort();
  }, [unlocked, mode, sourceKey, page, password]);

  const goPage = (next: number) => {
    if (!info) return;
    const clamped = Math.max(1, Math.min(info.pageCount, next));
    setPage(clamped);
    setPageDraft(String(clamped));
  };

  const runSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const q = searchQuery.trim();
    if (!q) {
      setSearchResult(null);
      return;
    }
    setSearching(true);
    try {
      const res = await endpoints.previewPdfSearch(source, q, password);
      setSearchResult(res);
      if (res.matches.length > 0) goPage(res.matches[0]!.page);
    } catch (cause) {
      toastError(cause);
    } finally {
      setSearching(false);
    }
  };

  const unlock = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!passwordInput) return;
    setPassword(passwordInput);
    await loadInfo(passwordInput);
  };

  if (loadingInfo) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void loadInfo(password)} />;
  if (!info) return null;

  if (info.encrypted && info.pageCount === 0) {
    return (
      <div className="fp-fallback-shell">
        <form className="fp-password-card" onSubmit={(e) => void unlock(e)}>
          <div className="fp-password-icon" aria-hidden="true">
            <Lock size={24} />
          </div>
          <strong>{t("FilePreview.pdf_password_title")}</strong>
          <p className="small muted">{t("FilePreview.pdf_password_hint")}</p>
          <input
            type="password"
            className="input"
            value={passwordInput}
            onChange={(e) => setPasswordInput(e.target.value)}
            placeholder={t("FilePreview.pdf_password_placeholder")}
            autoFocus
          />
          {passwordError ? <p className="field-error">{passwordError}</p> : null}
          <button type="submit" className="btn primary block" disabled={!passwordInput}>
            {t("FilePreview.pdf_unlock")}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="fp-pdf-shell">
      <div className="fp-subbar fp-pdf-bar">
        <div className="fp-pdf-pager">
          <button
            type="button"
            className="icon-button"
            disabled={page <= 1}
            onClick={() => goPage(page - 1)}
            aria-label={t("FilePreview.pdf_prev_page")}
          >
            <ChevronLeft size={15} />
          </button>
          <form
            className="fp-pdf-page-form"
            onSubmit={(e) => {
              e.preventDefault();
              const parsed = Number(pageDraft);
              if (Number.isFinite(parsed)) goPage(Math.trunc(parsed));
              else setPageDraft(String(page));
            }}
          >
            <input
              type="text"
              inputMode="numeric"
              className="fp-pdf-page-input"
              value={pageDraft}
              onChange={(e) => setPageDraft(e.target.value)}
              onBlur={() => setPageDraft(String(page))}
              aria-label={t("FilePreview.pdf_page_label", { value1: page, value2: info.pageCount })}
            />
            <span className="meta">/ {info.pageCount}</span>
          </form>
          <button
            type="button"
            className="icon-button"
            disabled={page >= info.pageCount}
            onClick={() => goPage(page + 1)}
            aria-label={t("FilePreview.pdf_next_page")}
          >
            <ChevronRight size={15} />
          </button>
        </div>

        <div className="fp-subbar-actions">
          {mode === "page" ? (
            <div className="fp-pdf-zoom">
              <button
                type="button"
                className="icon-button"
                disabled={zoomIdx <= 0}
                onClick={() => setZoomIdx((i) => Math.max(0, i - 1))}
                aria-label={t("ImagePreview.zoom_out")}
              >
                <ZoomOut size={14} />
              </button>
              {!compact ? <span className="meta">{Math.round(scale * 100)}%</span> : null}
              <button
                type="button"
                className="icon-button"
                disabled={zoomIdx >= ZOOM_STEPS.length - 1}
                onClick={() => setZoomIdx((i) => Math.min(ZOOM_STEPS.length - 1, i + 1))}
                aria-label={t("ImagePreview.zoom_in")}
              >
                <ZoomIn size={14} />
              </button>
            </div>
          ) : null}

          <div className="segmented" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "page"}
              onClick={() => setMode("page")}
            >
              {t("FilePreview.mode_page")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "text"}
              onClick={() => setMode("text")}
            >
              {t("FilePreview.mode_text")}
            </button>
          </div>

          <button
            type="button"
            className="icon-button"
            aria-pressed={searchOpen}
            onClick={() => setSearchOpen((v) => !v)}
            title={t("FilePreview.pdf_search_placeholder")}
            aria-label={t("FilePreview.pdf_search_placeholder")}
          >
            <Search size={15} />
          </button>
        </div>
      </div>

      {searchOpen ? (
        <div className="fp-pdf-search-panel">
          <form className="fp-pdf-search-form" onSubmit={(e) => void runSearch(e)}>
            <Search size={13} aria-hidden="true" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("FilePreview.pdf_search_placeholder")}
              aria-label={t("FilePreview.pdf_search_placeholder")}
              autoFocus
            />
            {searching ? <LoaderCircle size={14} className="spin" /> : null}
            <button type="button" className="icon-button" onClick={() => setSearchOpen(false)} aria-label={t("FilePreview.close")}>
              <X size={14} />
            </button>
          </form>
          {searchResult ? (
            <div className="fp-pdf-search-results">
              {searchResult.matches.length === 0 ? (
                <span className="meta">{t("FilePreview.find_no_matches")}</span>
              ) : (
                <>
                  <span className="meta">{t("FilePreview.pdf_search_matches", { value1: searchResult.matches.length })}</span>
                  <div className="fp-pdf-search-list">
                    {searchResult.matches.slice(0, 30).map((m) => (
                      <button
                        key={m.page}
                        type="button"
                        className="fp-pdf-search-hit"
                        data-active={m.page === page ? "true" : undefined}
                        onClick={() => goPage(m.page)}
                      >
                        <span className="meta">P.{m.page} ({m.count})</span>
                        <span>{m.snippet}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {mode === "page" ? (
        <div className="fp-pdf-stage">
          {pageUrl ? (
            <div className="fp-pdf-sheet" data-loading={rendering || undefined}>
              <img
                src={pageUrl}
                alt={t("FilePreview.pdf_page_label", { value1: page, value2: info.pageCount })}
              />
              {rendering ? <LoaderCircle size={20} className="spin fp-pdf-spinner" /> : null}
            </div>
          ) : (
            <LoadingState label={t("FilePreview.loading")} />
          )}
        </div>
      ) : (
        <div className="fp-doc-scroll">
          {loadingText ? (
            <LoadingState label={t("FilePreview.loading")} />
          ) : pageText?.text.trim() ? (
            <div className="fp-pdf-text-frame">
              <div className="fp-pdf-text-head">
                <span className="meta">{t("FilePreview.pdf_page_label", { value1: page, value2: info.pageCount })}</span>
                <button
                  type="button"
                  className="btn small ghost"
                  onClick={() => {
                    void navigator.clipboard?.writeText(pageText.text).then(() => {
                      setCopiedText(true);
                      setTimeout(() => setCopiedText(false), 1500);
                    });
                  }}
                >
                  {copiedText ? <Check size={13} /> : <Copy size={13} />}
                  {copiedText ? t("FilePreview.copied") : t("FilePreview.copy_content")}
                </button>
              </div>
              <pre className="fp-pdf-text-body">{pageText.text}</pre>
            </div>
          ) : (
            <div className="fp-fallback-shell">
              <p className="muted">{t("FilePreview.pdf_no_text")}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
