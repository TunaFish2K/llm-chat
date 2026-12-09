import type { FilePreviewPdfInfoDto, FilePreviewPdfSearchDto, FilePreviewPdfTextDto } from "@llm-chat/contracts";
import type { PDFiumLibrary } from "@hyzyla/pdfium";
import sharp from "sharp";

export type PdfTaskRequest =
  | { op: "info"; bytes: Uint8Array; revision: string; password?: string | undefined }
  | { op: "render"; bytes: Uint8Array; revision: string; page: number; scale: number; password?: string | undefined }
  | { op: "text"; bytes: Uint8Array; revision: string; page: number; password?: string | undefined }
  | { op: "search"; bytes: Uint8Array; revision: string; query: string; password?: string | undefined };

export type PdfTaskResponse =
  | { op: "info"; data: FilePreviewPdfInfoDto }
  | { op: "render"; data: { bytes: Uint8Array; mimeType: string; width: number; height: number } }
  | { op: "text"; data: FilePreviewPdfTextDto }
  | { op: "search"; data: FilePreviewPdfSearchDto };

export class PdfTaskError extends Error {
  constructor(
    readonly code: "preview_pdf_password_required" | "preview_pdf_password_invalid" | "preview_corrupt_archive" | "preview_file_not_found",
    message: string
  ) {
    super(message);
  }
}

const MAX_RENDER_DIMENSION = 2800;
const MAX_PAGE_TEXT_CHARS = 100_000;
const MAX_SEARCH_PAGES_MATCHED = 200;

export async function executePdfTask(library: PDFiumLibrary, req: PdfTaskRequest): Promise<PdfTaskResponse> {
  let doc;
  try {
    doc = await library.loadDocument(req.bytes, req.password ?? "");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/password/i.test(msg)) {
      if (!req.password) {
        if (req.op === "info") {
          return {
            op: "info",
            data: { revision: req.revision, pageCount: 0, encrypted: true, outline: [] }
          };
        }
        throw new PdfTaskError("preview_pdf_password_required", "此 PDF 需要密码才能打开");
      }
      throw new PdfTaskError("preview_pdf_password_invalid", "PDF 密码不正确");
    }
    throw new PdfTaskError("preview_corrupt_archive", msg);
  }

  try {
    const pageCount = doc.getPageCount();
    if (req.op === "info") {
      return {
        op: "info",
        data: {
          revision: req.revision,
          pageCount,
          encrypted: Boolean(req.password),
          outline: []
        }
      };
    }

    if (req.op === "render") {
      if (req.page < 1 || req.page > pageCount) {
        throw new PdfTaskError("preview_file_not_found", "PDF 页码超出范围");
      }
      const page = doc.getPage(req.page - 1);
      try {
        const orig = page.getOriginalSize();
        const clampedScale = Math.max(0.25, Math.min(3, req.scale));
        const maxEdge = Math.max(orig.originalWidth, orig.originalHeight, 1);
        const safeScale = maxEdge * clampedScale > MAX_RENDER_DIMENSION
          ? MAX_RENDER_DIMENSION / maxEdge
          : clampedScale;

        const rendered = await page.render({
          scale: Math.max(0.25, safeScale),
          render: "bitmap",
          colorSpace: "RGBA",
          renderFormFields: true
        });
        const encoded = await sharp(rendered.data, {
          raw: { width: rendered.width, height: rendered.height, channels: 4 }
        })
          .webp({ quality: 88 })
          .toBuffer();

        return {
          op: "render",
          data: {
            bytes: new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength),
            mimeType: "image/webp",
            width: rendered.width,
            height: rendered.height
          }
        };
      } finally {
        page.close();
      }
    }

    if (req.op === "text") {
      if (req.page < 1 || req.page > pageCount) {
        throw new PdfTaskError("preview_file_not_found", "PDF 页码超出范围");
      }
      const page = doc.getPage(req.page - 1);
      try {
        const orig = page.getOriginalSize();
        const rawText = page.getText() ?? "";
        const text = rawText.length > MAX_PAGE_TEXT_CHARS
          ? `${rawText.slice(0, MAX_PAGE_TEXT_CHARS)}…`
          : rawText;
        return {
          op: "text",
          data: {
            revision: req.revision,
            page: req.page,
            text,
            width: Math.round(orig.originalWidth),
            height: Math.round(orig.originalHeight)
          }
        };
      } finally {
        page.close();
      }
    }

    // op === "search"
    const needle = req.query.trim().toLowerCase();
    const matches: FilePreviewPdfSearchDto["matches"] = [];
    let truncated = false;
    if (needle) {
      for (let i = 0; i < pageCount; i += 1) {
        const page = doc.getPage(i);
        let text = "";
        try {
          text = page.getText() ?? "";
        } finally {
          page.close();
        }
        const lower = text.toLowerCase();
        const firstIdx = lower.indexOf(needle);
        if (firstIdx < 0) continue;

        let count = 0;
        let cursor = firstIdx;
        while (cursor >= 0) {
          count += 1;
          cursor = lower.indexOf(needle, cursor + needle.length);
        }
        const snippetStart = Math.max(0, firstIdx - 40);
        const snippetEnd = Math.min(text.length, firstIdx + needle.length + 60);
        const snippet = text.slice(snippetStart, snippetEnd).replace(/\s+/g, " ").trim();
        matches.push({ page: i + 1, snippet, count });
        if (matches.length >= MAX_SEARCH_PAGES_MATCHED) {
          truncated = i + 1 < pageCount;
          break;
        }
      }
    }

    return {
      op: "search",
      data: {
        revision: req.revision,
        query: req.query,
        matches,
        truncated
      }
    };
  } finally {
    doc.destroy();
  }
}
