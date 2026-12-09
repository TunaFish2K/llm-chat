import { posix } from "node:path";
import type {
  FilePreviewDocxDto,
  FilePreviewDocxHeadingDto,
  FilePreviewPptxDto,
  FilePreviewPptxSlideBlockDto,
  FilePreviewPptxSlideDto
} from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { strFromU8, unzipSync } from "fflate";
import mammoth from "mammoth";
import { StoreError } from "../errors";
import type { PreviewAssetCache } from "./cache";
import { decodeXmlEntities, parseRelationships, parseXmlAttributes } from "./table-parser";

const MAX_OFFICE_UNZIPPED_BYTES = 128 * 1024 * 1024;
const ALLOWED_DOCX_TAGS = new Set([
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "br", "hr", "ul", "ol", "li",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "strong", "b", "em", "i", "u", "s", "del", "sub", "sup",
  "code", "pre", "blockquote", "a", "img", "span", "div"
]);

const SAFE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp"
]);

export async function parseDocxPreview(
  bytes: Uint8Array,
  revision: string,
  cache: PreviewAssetCache
): Promise<FilePreviewDocxDto> {
  let result;
  try {
    result = await mammoth.convertToHtml(
      { buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) },
      {
        convertImage: mammoth.images.imgElement(async (image) => {
          const mime = (image.contentType ?? "").toLowerCase();
          if (!SAFE_IMAGE_MIMES.has(mime)) {
            return { src: "" };
          }
          const imgBuf = await image.readAsBuffer();
          const key = cache.putEmbeddedImage(`docx:${revision}`, new Uint8Array(imgBuf), mime);
          return { src: `/api/preview/embedded/${key}` };
        })
      }
    );
  } catch {
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const headings: FilePreviewDocxHeadingDto[] = [];
  const sanitized = sanitizeDocxHtml(result.value, headings);

  return {
    kind: "docx",
    revision,
    html: sanitized,
    headings,
    warnings: result.messages.slice(0, 10).map((m) => m.message)
  };
}

/**
 * Strictly allowlists safe semantic tags & attributes emitted by mammoth
 * and assigns deterministic anchor IDs to headings for outline navigation.
 */
function sanitizeDocxHtml(rawHtml: string, headings: FilePreviewDocxHeadingDto[]): string {
  // Drop script/style/iframe/object blocks completely including inner content.
  let cleaned = rawHtml
    .replace(/<(script|style|iframe|object|embed|svg|math|form|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|iframe|object|embed|svg|math|form|meta|link)\b[^>]*\/?>/gi, "");

  let headingSeq = 0;

  cleaned = cleaned.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (_full, slash: string, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_DOCX_TAGS.has(tag)) return "";
    if (slash) return `</${tag}>`;

    const attrs = parseXmlAttributes(rawAttrs);
    const kept: string[] = [];

    if (tag === "a") {
      const href = attrs.href?.trim() ?? "";
      if (/^(?:https?:|mailto:|#)/i.test(href)) {
        kept.push(`href="${escapeHtmlAttr(href)}"`);
        if (!href.startsWith("#")) {
          kept.push('target="_blank"');
          kept.push('rel="noopener noreferrer"');
        }
      }
    } else if (tag === "img") {
      const src = attrs.src?.trim() ?? "";
      if (!/^\/api\/preview\/embedded\/[a-f0-9]{32}$/.test(src)) {
        return "";
      }
      kept.push(`src="${src}"`);
      if (attrs.alt) kept.push(`alt="${escapeHtmlAttr(attrs.alt)}"`);
      kept.push('loading="lazy"');
    } else if (tag === "td" || tag === "th") {
      const colspan = Number(attrs.colspan);
      const rowspan = Number(attrs.rowspan);
      if (Number.isInteger(colspan) && colspan > 1 && colspan <= 50) kept.push(`colspan="${colspan}"`);
      if (Number.isInteger(rowspan) && rowspan > 1 && rowspan <= 50) kept.push(`rowspan="${rowspan}"`);
    } else if (/^h[1-6]$/.test(tag)) {
      headingSeq += 1;
      const id = `docx-h-${headingSeq}`;
      kept.push(`id="${id}"`);
    }

    const selfClose = tag === "br" || tag === "hr" || tag === "img" ? " /" : "";
    return `<${tag}${kept.length ? ` ${kept.join(" ")}` : ""}${selfClose}>`;
  });

  // Extract heading labels after IDs have been attached
  for (const match of cleaned.matchAll(/<h([1-6])\s+id="(docx-h-\d+)">([\s\S]*?)<\/h\1>/g)) {
    const level = Number(match[1]);
    const id = match[2]!;
    const text = decodeXmlEntities(match[3]!.replace(/<[^>]+>/g, "")).trim();
    if (text) headings.push({ level, id, text });
  }

  return cleaned;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/* PPTX OOXML slide-by-slide reader --------------------------------------- */

const PPTX_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp"
};

export function parsePptxPreview(
  bytes: Uint8Array,
  revision: string,
  cache: PreviewAssetCache
): FilePreviewPptxDto {
  let unpacked = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter(file) {
        const name = file.name.replaceAll("\\", "/");
        const interesting =
          name.endsWith(".xml") ||
          name.endsWith(".rels") ||
          name.startsWith("ppt/media/");
        if (!interesting) return false;
        unpacked += file.originalSize;
        if (unpacked > MAX_OFFICE_UNZIPPED_BYTES) {
          throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
        }
        return true;
      }
    });
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const getXml = (path: string): string | null => {
    const raw = files[path.replace(/^\/+/, "")];
    return raw ? strFromU8(raw) : null;
  };

  const presXml = getXml("ppt/presentation.xml");
  if (!presXml) {
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const presRels = parseRelationships(getXml("ppt/_rels/presentation.xml.rels") ?? "");
  const slidePaths: string[] = [];
  for (const match of presXml.matchAll(/<p:sldId\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const rId = attrs["r:id"] ?? attrs.id;
    const target = rId ? presRels.get(rId) : undefined;
    if (target) {
      const normalized = posix.normalize(target.startsWith("/") ? target.slice(1) : `ppt/${target}`);
      slidePaths.push(normalized);
    }
  }

  // Fallback: discover ppt/slides/slideN.xml numerically if sldIdLst omitted
  if (slidePaths.length === 0) {
    const discovered = Object.keys(files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
    slidePaths.push(...discovered);
  }

  const slides: FilePreviewPptxSlideDto[] = slidePaths.map((slidePath, idx) => {
    const xml = getXml(slidePath) ?? "";
    const slideBase = slidePath.split("/").pop() ?? "";
    const rels = parseRelationships(getXml(`ppt/slides/_rels/${slideBase}.rels`) ?? "");
    const blocks: FilePreviewPptxSlideBlockDto[] = [];
    let title: string | null = null;

    // 1. Extract shapes (titles, paragraphs, bullet lists)
    for (const spMatch of xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
      const spXml = spMatch[1] ?? "";
      const isTitle = /<p:ph\b[^>]*type="(?:title|ctrTitle|subTitle)"/i.test(spXml);
      const paragraphs: string[] = [];
      for (const pMatch of spXml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
        const pXml = pMatch[1] ?? "";
        let line = "";
        for (const tMatch of pXml.matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
          line += decodeXmlEntities(tMatch[1] ?? "");
        }
        const trimmed = line.trim();
        if (trimmed) paragraphs.push(trimmed);
      }
      if (paragraphs.length === 0) continue;

      if (isTitle && !title) {
        title = paragraphs.join(" ");
        blocks.push({ type: "heading", text: title });
      } else if (paragraphs.length > 1) {
        blocks.push({ type: "list", items: paragraphs });
      } else {
        blocks.push({ type: "paragraph", text: paragraphs[0]! });
      }
    }

    // 2. Extract tables
    for (const tblMatch of xml.matchAll(/<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g)) {
      const tblXml = tblMatch[1] ?? "";
      const rows: string[][] = [];
      for (const trMatch of tblXml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
        const cells: string[] = [];
        for (const tcMatch of (trMatch[1] ?? "").matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)) {
          let text = "";
          for (const tMatch of (tcMatch[1] ?? "").matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)) {
            text += decodeXmlEntities(tMatch[1] ?? "");
          }
          cells.push(text.trim());
        }
        if (cells.length) rows.push(cells);
      }
      if (rows.length) blocks.push({ type: "table", rows });
    }

    // 3. Extract embedded raster pictures (skip WMF/EMF)
    for (const picMatch of xml.matchAll(/<p:pic\b[^>]*>([\s\S]*?)<\/p:pic>/g)) {
      const picXml = picMatch[1] ?? "";
      const blip = /<a:blip\b([^>]*)\/?>/.exec(picXml);
      if (!blip) continue;
      const attrs = parseXmlAttributes(blip[1] ?? "");
      const rId = attrs["r:embed"] ?? attrs.embed;
      const target = rId ? rels.get(rId) : undefined;
      if (!target) continue;
      const mediaPath = posix.normalize(posix.join("ppt/slides", target));
      const mediaBytes = files[mediaPath];
      if (!mediaBytes) continue;
      const ext = mediaPath.split(".").pop()?.toLowerCase() ?? "";
      const mime = PPTX_IMAGE_MIME[ext];
      if (!mime) continue;
      const descr = /<p:cNvPr\b([^>]*)\/?>/.exec(picXml);
      const descrAttrs = descr ? parseXmlAttributes(descr[1] ?? "") : {};
      const key = cache.putEmbeddedImage(`pptx:${revision}:${mediaPath}`, mediaBytes, mime);
      blocks.push({
        type: "image",
        imageUrl: `/api/preview/embedded/${key}`,
        alt: decodeXmlEntities(descrAttrs.descr || descrAttrs.name || `Slide ${idx + 1} image`)
      });
    }

    return { index: idx + 1, title, blocks };
  });

  return {
    kind: "pptx",
    revision,
    slideCount: slides.length,
    slides
  };
}
