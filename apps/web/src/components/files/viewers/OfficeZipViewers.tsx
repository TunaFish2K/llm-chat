import {
  ChevronLeft,
  ChevronRight,
  Download,
  List,
  Search
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  FilePreviewBinaryDto,
  FilePreviewDocumentDto,
  FilePreviewDocxDto,
  FilePreviewMetaDto,
  FilePreviewPptxDto,
  FilePreviewSource,
  FilePreviewZipDto
} from "@llm-chat/contracts";
import { endpoints } from "../../../lib/api";
import { useErrorState } from "../../../lib/error-display";
import { openZipEntryPreview } from "../../../lib/file-preview";
import { formatBytes } from "../../../lib/format";
import { t, useLocale } from "../../../lib/i18n";
import { ChannelImg } from "../../ChannelImg";
import { EmptyState, ErrorState, LoadingState } from "../../ui";
import { FileKindIcon } from "../file-icons";

export function DocumentPreviewViewer({
  source,
  meta,
  onDownload
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  onDownload: () => void;
}) {
  useLocale();
  const [doc, setDoc] = useState<FilePreviewDocumentDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useErrorState(null);
  const sourceKey = JSON.stringify(source);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await endpoints.previewDocument(source);
      setDoc(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
    } finally {
      setLoading(false);
    }
  }, [sourceKey]);

  useEffect(() => {
    void load();
  }, [sourceKey, meta.revision, load]);

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!doc) return null;

  if (doc.kind === "docx") return <DocxView doc={doc} />;
  if (doc.kind === "pptx") return <PptxView doc={doc} />;
  if (doc.kind === "zip") return <ZipView doc={doc} />;
  return <BinaryView doc={doc} meta={meta} onDownload={onDownload} />;
}

function DocxView({ doc }: { doc: FilePreviewDocxDto }) {
  useLocale();
  const [outlineOpen, setOutlineOpen] = useState(false);

  return (
    <div className="fp-dual-shell">
      {doc.headings.length > 0 ? (
        <div className="fp-subbar">
          <span className="meta">{t("FilePreview.docx_outline")} ({doc.headings.length})</span>
          <button
            type="button"
            className="icon-button"
            aria-pressed={outlineOpen}
            onClick={() => setOutlineOpen((v) => !v)}
            title={t("FilePreview.docx_outline")}
            aria-label={t("FilePreview.docx_outline")}
          >
            <List size={15} />
          </button>
        </div>
      ) : null}

      {outlineOpen && doc.headings.length > 0 ? (
        <nav className="fp-outline-drawer" aria-label={t("FilePreview.docx_outline")}>
          {doc.headings.map((h) => (
            <button
              key={h.id}
              type="button"
              className="fp-outline-item"
              style={{ paddingLeft: `${8 + (h.level - 1) * 12}px` }}
              onClick={() => {
                document.getElementById(h.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
                setOutlineOpen(false);
              }}
            >
              {h.text}
            </button>
          ))}
        </nav>
      ) : null}

      <div className="fp-doc-scroll">
        <article
          className="fp-reading-frame fp-docx-body markdown"
          // Server strictly allowlist-sanitized mammoth output in office-parser.ts
          dangerouslySetInnerHTML={{ __html: doc.html }}
        />
      </div>
    </div>
  );
}

function PptxView({ doc }: { doc: FilePreviewPptxDto }) {
  useLocale();
  const [slideIdx, setSlideIdx] = useState(0);
  useEffect(() => setSlideIdx(0), [doc.revision]);
  const slide = doc.slides[slideIdx];

  return (
    <div className="fp-pptx-shell">
      <div className="fp-subbar">
        <div className="fp-pdf-pager">
          <button
            type="button"
            className="icon-button"
            disabled={slideIdx <= 0}
            onClick={() => setSlideIdx((i) => Math.max(0, i - 1))}
            aria-label={t("FilePreview.pdf_prev_page")}
          >
            <ChevronLeft size={15} />
          </button>
          <span className="meta">
            {t("FilePreview.pptx_slide_label", { value1: slideIdx + 1, value2: Math.max(1, doc.slideCount) })}
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={slideIdx >= doc.slides.length - 1}
            onClick={() => setSlideIdx((i) => Math.min(doc.slides.length - 1, i + 1))}
            aria-label={t("FilePreview.pdf_next_page")}
          >
            <ChevronRight size={15} />
          </button>
        </div>
      </div>

      <div className="fp-pptx-stage">
        {slide ? (
          <article className="fp-slide-card">
            <header className="fp-slide-card-head">
              <span className="meta">#{slide.index}</span>
              {slide.title ? <h3>{slide.title}</h3> : null}
            </header>
            {slide.blocks.length === 0 ? (
              <p className="muted small">{t("FilePreview.pptx_empty_slide")}</p>
            ) : (
              <div className="fp-slide-blocks">
                {slide.blocks.map((block, bi) => {
                  if (block.type === "heading") {
                    return bi === 0 && block.text === slide.title ? null : <h4 key={bi}>{block.text}</h4>;
                  }
                  if (block.type === "paragraph") {
                    return <p key={bi}>{block.text}</p>;
                  }
                  if (block.type === "list") {
                    return (
                      <ul key={bi}>
                        {(block.items ?? []).map((item, ii) => (
                          <li key={ii}>{item}</li>
                        ))}
                      </ul>
                    );
                  }
                  if (block.type === "table") {
                    return (
                      <div key={bi} className="table-scroll">
                        <table className="table">
                          <tbody>
                            {(block.rows ?? []).map((row, ri) => (
                              <tr key={ri}>
                                {row.map((cell, ci) => (
                                  <td key={ci}>{cell}</td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }
                  if (block.type === "image" && block.imageUrl) {
                    return (
                      <figure key={bi} className="fp-slide-image">
                        <ChannelImg src={block.imageUrl} alt={block.alt ?? ""} loading="lazy" />
                      </figure>
                    );
                  }
                  return null;
                })}
              </div>
            )}
          </article>
        ) : (
          <EmptyState title={t("FilePreview.pptx_empty_slide")} />
        )}
      </div>

      {doc.slides.length > 1 ? (
        <div className="fp-sheet-tabs" role="tablist">
          {doc.slides.map((s, idx) => (
            <button
              key={s.index}
              type="button"
              role="tab"
              aria-selected={idx === slideIdx}
              onClick={() => setSlideIdx(idx)}
              title={s.title ?? `#${s.index}`}
            >
              {s.index}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ZipView({ doc }: { doc: FilePreviewZipDto }) {
  useLocale();
  const [filter, setFilter] = useState("");
  const entries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return doc.entries;
    return doc.entries.filter((e) => e.path.toLowerCase().includes(q));
  }, [doc.entries, filter]);

  return (
    <div className="fp-zip-shell">
      <div className="fp-subbar">
        <div className="fp-table-search">
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={t("FilePreview.zip_filter_placeholder")}
            aria-label={t("FilePreview.zip_filter_placeholder")}
          />
        </div>
        <span className="meta">
          {t("FilePreview.zip_summary", {
            value1: doc.entryCount,
            value2: formatBytes(doc.totalUncompressedBytes),
            value3: formatBytes(doc.totalCompressedBytes)
          })}
        </span>
      </div>

      <div className="ws-files-list">
        {entries.length === 0 ? (
          <EmptyState title={t("WorkspaceFiles.no_matches")} />
        ) : (
          entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="ws-file-row"
              disabled={entry.directory}
              data-directory={entry.directory || undefined}
              onClick={() => {
                if (!entry.directory) {
                  openZipEntryPreview(entry.path, entry.name, entry.size, entry.previewKind);
                }
              }}
              title={entry.path}
            >
              <FileKindIcon fileName={entry.name} previewKind={entry.previewKind} directory={entry.directory} size={15} />
              <span className="ws-file-row-name">{entry.path}</span>
              {!entry.directory ? <span className="meta">{formatBytes(entry.size)}</span> : null}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function BinaryView({
  doc,
  meta,
  onDownload
}: {
  doc?: FilePreviewBinaryDto | null;
  meta: FilePreviewMetaDto;
  onDownload: () => void;
}) {
  useLocale();
  const [hexOpen, setHexOpen] = useState(false);

  return (
    <div className="fp-fallback-shell">
      <div className="fp-fallback-card">
        <FileKindIcon fileName={meta.fileName} previewKind={meta.previewKind} size={42} />
        <strong>{meta.fileName}</strong>
        <span className="meta">
          {meta.mimeType} · {formatBytes(meta.byteSize)}
        </span>
        <p className="small muted">
          {meta.legacyOfficeFormat
            ? t("FilePreview.legacy_office_unsupported")
            : meta.tooLargeReason
              ? t("FilePreview.too_large", { value1: meta.tooLargeReason })
              : t("FilePreview.binary_hint")}
        </p>
        <button type="button" className="btn primary" onClick={onDownload}>
          <Download size={15} aria-hidden="true" />
          {t("FilePreview.download")}
        </button>

        {doc && doc.hexPreview.length > 0 ? (
          <div className="fp-hex-section">
            <button type="button" className="link-button" onClick={() => setHexOpen((v) => !v)}>
              {t("FilePreview.binary_hexdump")}
            </button>
            {hexOpen ? (
              <pre className="fp-hex-dump">
                {doc.hexPreview.map((row) => `${row.offset}  ${row.hex}  |${row.ascii}|`).join("\n")}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
