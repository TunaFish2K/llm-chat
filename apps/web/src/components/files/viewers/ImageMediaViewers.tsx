import { Expand, Maximize, Music, ZoomIn, ZoomOut } from "lucide-react";
import { useState } from "react";
import type { FilePreviewMetaDto, FilePreviewSource } from "@llm-chat/contracts";
import { previewRawUrl } from "../../../lib/api";
import { usePreviewMediaUrl } from "../../../lib/file-preview";
import { formatBytes } from "../../../lib/format";
import { t, useLocale } from "../../../lib/i18n";
import { openImagePreview } from "../../../lib/image-preview";
import { useChannelAssetUrl } from "../../ChannelImg";
import { ErrorState, LoadingState } from "../../ui";

export function ImageFileViewer({
  source,
  meta,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact?: boolean;
}) {
  useLocale();
  const [scale, setScale] = useState(1);
  const [failed, setFailed] = useState(false);
  const rawPath = previewRawUrl(source, { transcodeImage: Boolean(meta.transcodedImage) });
  const resolvedUrl = useChannelAssetUrl(rawPath);

  const zoomOut = () => setScale((s) => Math.max(0.5, Math.round((s / 1.25) * 100) / 100));
  const zoomIn = () => setScale((s) => Math.min(5, Math.round(s * 1.25 * 100) / 100));

  return (
    <div className="fp-image-shell">
      <div className="fp-subbar">
        <span className="meta">
          {meta.imageDimensions && !compact
            ? `${meta.imageDimensions.width} × ${meta.imageDimensions.height}`
            : meta.extension.toUpperCase() || "IMAGE"}
          {meta.transcodedImage ? ` · ${t("FilePreview.transcoded_hint")}` : ""}
        </span>
        <div className="fp-subbar-actions">
          <button
            type="button"
            className="icon-button"
            onClick={() => openImagePreview([{ url: rawPath, fileName: meta.fileName }])}
            title={t("FilePreview.open_lightbox")}
            aria-label={t("FilePreview.open_lightbox")}
          >
            <Expand size={14} />
          </button>
        </div>
      </div>

      <div className="fp-image-stage" onDoubleClick={() => setScale((s) => (s === 1 ? 2 : 1))}>
        {failed ? (
          <ErrorState message={t("ImagePreview.load_failed")} />
        ) : resolvedUrl ? (
          <img
            src={resolvedUrl}
            alt={meta.fileName}
            draggable={false}
            style={{ transform: `scale(${scale})` }}
            onError={() => setFailed(true)}
          />
        ) : (
          <LoadingState label={t("FilePreview.loading")} />
        )}
      </div>

      <div className="fp-image-controls">
        <button type="button" className="icon-button" onClick={zoomOut} disabled={scale <= 0.5} aria-label={t("ImagePreview.zoom_out")}>
          <ZoomOut size={15} />
        </button>
        <button type="button" className="btn small ghost" onClick={() => setScale(1)}>
          {Math.round(scale * 100)}%
        </button>
        <button type="button" className="icon-button" onClick={zoomIn} disabled={scale >= 5} aria-label={t("ImagePreview.zoom_in")}>
          <ZoomIn size={15} />
        </button>
        <button type="button" className="icon-button" onClick={() => setScale(1)} disabled={scale === 1} aria-label={t("ImagePreview.fit")}>
          <Maximize size={15} />
        </button>
      </div>
    </div>
  );
}

export function MediaFileViewer({
  source,
  meta
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
}) {
  useLocale();
  const isVideo = meta.previewKind === "video";
  const { url, loading, error } = usePreviewMediaUrl(source);
  const [codecError, setCodecError] = useState(false);

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error || !url) return <ErrorState message={error ?? t("FilePreview.load_failed")} />;

  return (
    <div className="fp-media-shell">
      {isVideo ? (
        codecError ? (
          <div className="fp-fallback-card">
            <p className="muted">{t("FilePreview.video_unsupported")}</p>
          </div>
        ) : (
          <video
            key={url}
            className="fp-video-player"
            src={url}
            controls
            playsInline
            preload="metadata"
            onError={() => setCodecError(true)}
          />
        )
      ) : (
        <div className="fp-audio-card">
          <div className="fp-audio-art" aria-hidden="true">
            <Music size={34} />
          </div>
          <strong className="fp-audio-title">{meta.fileName}</strong>
          <span className="meta">
            {meta.extension.toUpperCase()} · {formatBytes(meta.byteSize)}
          </span>
          {codecError ? (
            <p className="small muted">{t("FilePreview.audio_unsupported")}</p>
          ) : (
            <audio
              key={url}
              className="fp-audio-player"
              src={url}
              controls
              preload="metadata"
              onError={() => setCodecError(true)}
            />
          )}
        </div>
      )}
    </div>
  );
}
