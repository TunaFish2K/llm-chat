import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize2,
  Minimize2,
  Share,
  X
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { FilePreviewMetaDto } from "@llm-chat/contracts";
import { endpoints, previewRawUrl } from "../../lib/api";
import { toastError } from "../../lib/app-state";
import { canShareFile, downloadAsset } from "../../lib/asset-file";
import { useErrorState } from "../../lib/error-display";
import {
  activePreviewItem,
  closeFilePreview,
  filePreviewSourceKey,
  filePreviewStore,
  popZipEntryPreview,
  setFilePreviewFullscreen,
  stepFilePreview
} from "../../lib/file-preview";
import { formatBytes } from "../../lib/format";
import { t, useLocale } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import { openInOtherApp } from "../chat/atoms";
import { ErrorState, LoadingState } from "../ui";
import { FileKindIcon } from "./file-icons";
import { CodeViewer } from "./viewers/CodeViewer";
import { DataTableViewer } from "./viewers/DataTableViewer";
import { HtmlSvgViewer } from "./viewers/HtmlSvgViewer";
import { ImageFileViewer, MediaFileViewer } from "./viewers/ImageMediaViewers";
import { MarkdownFileViewer } from "./viewers/MarkdownFileViewer";
import { BinaryView, DocumentPreviewViewer } from "./viewers/OfficeZipViewers";
import { PdfFileViewer } from "./viewers/PdfFileViewer";

export function FilePreviewPane({
  mode,
  mobile = false,
  onClose
}: {
  mode: "dock" | "fullscreen";
  mobile?: boolean;
  onClose?: () => void;
}) {
  useLocale();
  const state = useStore(filePreviewStore, (s) => s);
  const item = activePreviewItem(state);
  const parentArchive = state.zipStack.length > 0 ? state.items[state.index] ?? null : null;
  const many = state.items.length > 1 && state.zipStack.length === 0;

  const [metaState, setMetaState] = useState<{ key: string; data: FilePreviewMetaDto } | null>(null);
  const [errorState, setErrorState] = useState<{ key: string; value: Error | string } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [busyDownload, setBusyDownload] = useState(false);

  const sourceKey = item ? filePreviewSourceKey(item.source) : "";
  const metaKey = item ? `${sourceKey}:${state.revision}` : "";
  const meta = metaState?.key === metaKey ? metaState.data : null;
  const activeError = errorState?.key === metaKey ? errorState.value : null;
  const loading = loadingKey === metaKey || (Boolean(item) && !meta && !activeError);
  const [error, setError] = useErrorState(null);

  useEffect(() => {
    setError(activeError);
  }, [activeError, setError]);

  const loadMeta = useCallback(async () => {
    if (!item) return;
    const reqKey = `${filePreviewSourceKey(item.source)}:${state.revision}`;
    setLoadingKey(reqKey);
    setErrorState((prev) => (prev?.key === reqKey ? null : prev));
    try {
      const res = await endpoints.previewMeta(item.source);
      setMetaState({ key: reqKey, data: res });
    } catch (cause) {
      setErrorState({
        key: reqKey,
        value: cause instanceof Error ? cause : t("FilePreview.load_failed")
      });
    } finally {
      setLoadingKey((cur) => (cur === reqKey ? null : cur));
    }
  }, [sourceKey, state.revision]);

  useEffect(() => {
    if (item) void loadMeta();
  }, [metaKey, loadMeta]);

  if (!item) return null;

  const fileName = meta?.fileName ?? item.fileName;
  const byteSize = meta?.byteSize ?? item.byteSize;
  const downloadSource = {
    url: item.assetUrl ?? previewRawUrl(item.source, { download: true }),
    fileName,
    mimeType: meta?.mimeType ?? item.mimeType ?? "application/octet-stream"
  };

  const handleDownload = async () => {
    if (busyDownload) return;
    setBusyDownload(true);
    try {
      await downloadAsset(downloadSource);
    } catch (cause) {
      toastError(cause);
    } finally {
      setBusyDownload(false);
    }
  };

  const compact = mode === "dock" || mobile;

  return (
    <div className="fp-pane" data-mode={mode}>
      <header className="fp-header">
        {mode === "fullscreen" && mobile ? (
          <button
            type="button"
            className="icon-button"
            onClick={onClose ?? closeFilePreview}
            aria-label={t("FilePreview.close")}
            title={t("FilePreview.close")}
          >
            <ArrowLeft size={18} />
          </button>
        ) : null}

        {parentArchive ? (
          <button
            type="button"
            className="fp-crumb-back"
            onClick={popZipEntryPreview}
            title={t("FilePreview.zip_back_to_archive")}
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span>{parentArchive.fileName}</span>
            <span className="meta">/</span>
          </button>
        ) : null}

        <div className="fp-header-title">
          <FileKindIcon fileName={fileName} previewKind={meta?.previewKind ?? item.previewKind} size={16} />
          <div className="fp-header-name-wrap">
            <strong title={item.source.zipEntry ?? (item.source.kind === "workspace" ? item.source.path : fileName)}>
              {fileName}
            </strong>
            <span className="meta">
              {byteSize !== undefined ? formatBytes(byteSize) : ""}
              {meta?.relativePath && !compact && !parentArchive && meta.relativePath !== fileName
                ? ` · ${meta.relativePath}`
                : ""}
            </span>
          </div>
        </div>

        <div className="fp-header-actions">
          {many ? (
            <div className="fp-header-nav">
              <button
                type="button"
                className="icon-button"
                onClick={() => stepFilePreview(-1)}
                title={t("FilePreview.previous")}
                aria-label={t("FilePreview.previous")}
              >
                <ChevronLeft size={16} />
              </button>
              {!mobile ? (
                <span className="meta">
                  {state.index + 1}/{state.items.length}
                </span>
              ) : null}
              <button
                type="button"
                className="icon-button"
                onClick={() => stepFilePreview(1)}
                title={t("FilePreview.next")}
                aria-label={t("FilePreview.next")}
              >
                <ChevronRight size={16} />
              </button>
            </div>
          ) : null}

          <button
            type="button"
            className="icon-button"
            disabled={busyDownload}
            onClick={() => void handleDownload()}
            title={t("FilePreview.download")}
            aria-label={t("FilePreview.download")}
          >
            <Download size={16} />
          </button>

          {canShareFile(fileName, downloadSource.mimeType) ? (
            <button
              type="button"
              className="icon-button"
              onClick={() => void openInOtherApp(downloadSource)}
              title={t("FilePreview.share")}
              aria-label={t("FilePreview.share")}
            >
              <Share size={15} />
            </button>
          ) : null}

          {!mobile ? (
            <button
              type="button"
              className="icon-button"
              onClick={() => setFilePreviewFullscreen(mode !== "fullscreen")}
              title={mode === "fullscreen" ? t("FilePreview.collapse") : t("FilePreview.expand")}
              aria-label={mode === "fullscreen" ? t("FilePreview.collapse") : t("FilePreview.expand")}
            >
              {mode === "fullscreen" ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          ) : null}

          {mode === "fullscreen" && !mobile ? (
            <button
              type="button"
              className="icon-button"
              onClick={onClose ?? closeFilePreview}
              title={t("FilePreview.close")}
              aria-label={t("FilePreview.close")}
            >
              <X size={17} />
            </button>
          ) : null}
        </div>
      </header>

      <div className="fp-body" key={metaKey}>
        {loading && !meta ? (
          <LoadingState label={t("FilePreview.loading")} />
        ) : error ? (
          <ErrorState message={error} onRetry={() => void loadMeta()} />
        ) : meta ? (
          !meta.canPreview ? (
            meta.previewKind === "binary" && !meta.legacyOfficeFormat && !meta.tooLargeReason ? (
              <DocumentPreviewViewer source={item.source} meta={meta} onDownload={() => void handleDownload()} />
            ) : (
              <BinaryView meta={meta} onDownload={() => void handleDownload()} />
            )
          ) : meta.previewKind === "code" ? (
            <CodeViewer source={item.source} meta={meta} targetLine={item.line} compact={compact} />
          ) : meta.previewKind === "markdown" ? (
            <MarkdownFileViewer source={item.source} meta={meta} targetLine={item.line} compact={compact} />
          ) : meta.previewKind === "html" || meta.previewKind === "svg" ? (
            <HtmlSvgViewer source={item.source} meta={meta} compact={compact} />
          ) : meta.previewKind === "image" ? (
            <ImageFileViewer source={item.source} meta={meta} compact={compact} />
          ) : meta.previewKind === "video" || meta.previewKind === "audio" ? (
            <MediaFileViewer source={item.source} meta={meta} />
          ) : meta.previewKind === "pdf" ? (
            <PdfFileViewer source={item.source} meta={meta} compact={compact} />
          ) : meta.previewKind === "spreadsheet" || meta.previewKind === "json" ? (
            <DataTableViewer source={item.source} meta={meta} compact={compact} />
          ) : (
            <DocumentPreviewViewer source={item.source} meta={meta} onDownload={() => void handleDownload()} />
          )
        ) : null}
      </div>
    </div>
  );
}
