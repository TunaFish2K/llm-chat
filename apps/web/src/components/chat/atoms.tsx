import { t, useLocale, localized } from "../../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { offlineStore } from "../../lib/offline-history";
import { useStore } from "../../lib/store";
/** Small shared pieces of the conversation surface. */
import type { ReactNode } from "react";
import { Check, Clipboard, Copy, Download, Eye, Share } from "lucide-react";
import type { AgentSummaryDto, FileAssetDto, ImageAssetDto } from "@llm-chat/contracts";
import { toast, toastError } from "../../lib/app-state";
import { openAssetFilePreview } from "../../lib/file-preview";
import { openImagePreview } from "../../lib/image-preview";
import { canShareFile, downloadAsset, shareAsset, type AssetSource } from "../../lib/asset-file";
import { formatBytes } from "../../lib/format";
import { assetUrl, thumbnailUrl } from "../../lib/server-channel";
import { ChannelImg } from "../ChannelImg";
import { fileBadgeLabel, FileKindIcon } from "../files/file-icons";

export function AgentAvatar({
  agent,
  label = "AI",
  size
}: {
  agent?: AgentSummaryDto | undefined;
  label?: string;
  size?: "large";
}) {
  useLocale();
  const className = size === "large" ? "agent-avatar large" : "agent-avatar";
  if (agent?.hasAvatar) {
    return (
      <span className={className}>
        <ChannelImg src={`/api/agents/${agent.id}/avatar?t=${agent.updatedAt}`} alt="" />
      </span>
    );
  }
  return (
    <span className={className} aria-hidden="true">
      {(agent?.name ?? label).slice(0, 1)}
    </span>
  );
}

export function OfflineAwareImage({ src, alt, ...props }: React.ComponentProps<"img">) {
  useLocale();
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  const offline = useStore(offlineStore, (state) => state.offline);
  if (failed && offline) return <span className="image-unavailable">{t("atoms.not_downloaded_connect_to_view_it", { value1: (alt || t("ModelPicker.images")) })}</span>;
  return <ChannelImg {...props} src={src} alt={alt} onLoad={() => setFailed(false)} onError={() => setFailed(true)} />;
}

/** Opens an asset through the share sheet; a tap that expired while fetching asks for one more. */
export async function openInOtherApp(asset: AssetSource): Promise<void> {
  try {
    if (await shareAsset(asset) === "retry") toast("info", localized("ImagePreview.share_ready"));
  } catch (error) {
    toastError(error);
  }
}

/** Images open in the app's viewer through the server-issued URL, never a data: blob. */
export function ImageGallery({ assets, downloadable = false }: { assets: ImageAssetDto[]; downloadable?: boolean }) {
  useLocale();
  const previews = assets.map((asset) => ({ url: asset.url, fileName: asset.fileName }));
  return (
    <div className="message-images">
      {assets.map((asset, index) => (
        <div className="image-tile" key={asset.id}>
          <button
            type="button"
            className="image-tile-open"
            onClick={() => openImagePreview(previews, index)}
            aria-label={t("ImagePreview.open", { value1: asset.fileName })}
            title={`${asset.fileName} · ${formatBytes(asset.byteSize)}`}
          >
            <OfflineAwareImage src={thumbnailUrl(asset.url)} alt={asset.fileName} loading="lazy" decoding="async" />
          </button>
          {downloadable ? <div className="image-tile-actions">
            {canShareFile(asset.fileName, asset.mimeType) ? <button type="button" onClick={() => void openInOtherApp(asset)}
              aria-label={t("ImagePreview.share_named", { value1: asset.fileName })} title={t("ImagePreview.share")}>
              <Share size={15} />
            </button> : null}
            <button type="button" onClick={() => void downloadAsset(asset).catch(toastError)}
              aria-label={t("ImagePreview.download_named", { value1: asset.fileName })} title={t("ImagePreview.download")}>
              <Download size={15} />
            </button>
          </div> : null}
        </div>
      ))}
    </div>
  );
}

export function AssetGallery({ assets }: { assets: FileAssetDto[] }) {
  useLocale();
  const images = assets.filter((asset): asset is ImageAssetDto => asset.kind === "image");
  const files = assets.filter((asset) => asset.kind === "file");
  return (
    <>
      {images.length ? <ImageGallery assets={images} /> : null}
      {files.length ? (
        <div className="message-files">
          {files.map((asset) => (
            <div key={asset.id} className="message-file-row">
              <button
                type="button"
                className="message-file"
                onClick={() => openAssetFilePreview(asset, files)}
                aria-label={t("FilePreview.preview_named", { value1: asset.fileName })}
                title={t("FilePreview.preview_named", { value1: asset.fileName })}
              >
                <FileKindIcon fileName={asset.fileName} size={18} />
                <span>
                  <strong>{asset.fileName}</strong>
                  <small>{fileBadgeLabel(asset.fileName)} · {formatBytes(asset.byteSize)}</small>
                </span>
                <Eye size={16} className="message-file-eye" aria-hidden="true" />
              </button>
              <a
                className="message-file-share"
                href={assetUrl(asset.url)}
                download={asset.fileName}
                aria-label={t("ImagePreview.download_named", { value1: asset.fileName })}
                title={t("FilePreview.download")}
              >
                <Download size={16} aria-hidden="true" />
              </a>
              {canShareFile(asset.fileName, asset.mimeType) ? <button type="button" className="message-file-share"
                onClick={() => void openInOtherApp(asset)}
                aria-label={t("ImagePreview.share_named", { value1: asset.fileName })} title={t("ImagePreview.share")}>
                <Share size={16} />
              </button> : null}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** A hover-revealed icon action attached to a message or generation. */
export function MessageAction({
  label,
  onClick,
  danger,
  disabled,
  children
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  useLocale();
  return (
    <button
      type="button"
      className={danger ? "act danger" : "act"}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      {children}
    </button>
  );
}

export function CodeField({ label, value, danger = false }: { label: string; value: string; danger?: boolean }) {
  useLocale();
  return (
    <section className="tool-code-field">
      <strong>{label}</strong>
      <pre data-danger={danger || undefined}>{value}</pre>
    </section>
  );
}

export async function copyText(value: string): Promise<void> {
  await navigator.clipboard?.writeText(value);
  toast("success", localized("atoms.copied"));
}

/** Copies text with quiet inline checkmark feedback instead of a top toast banner. */
export function CopyMessageAction({
  label,
  value,
  icon = "copy",
  disabled = false
}: {
  label: string;
  value: string;
  icon?: "copy" | "clipboard";
  disabled?: boolean;
}) {
  useLocale();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const handleCopy = async () => {
    if (disabled) return;
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      toastError(error);
    }
  };
  return (
    <button
      type="button"
      className="act"
      data-copied={copied || undefined}
      onClick={() => void handleCopy()}
      disabled={disabled}
      aria-label={label}
      title={copied ? t("MessageStream.copied_status") : label}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : icon === "clipboard" ? <Clipboard size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {copied ? <span className="sr-only" role="status">{t("MessageStream.copied_status")}</span> : null}
    </button>
  );
}
