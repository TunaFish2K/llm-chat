import type {
  FilePreviewDocumentDto,
  FilePreviewMetaDto,
  FilePreviewPdfInfoDto,
  FilePreviewPdfSearchDto,
  FilePreviewPdfTextDto,
  FilePreviewSource,
  FilePreviewTableDto,
  FilePreviewTextDto
} from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import type { Store } from "../database";
import { StoreError } from "../errors";
import type { ImageService } from "../images";
import { PreviewAssetCache, type EmbeddedPreviewImage } from "./cache";
import { classifyFileForPreview, PREVIEW_LIMITS } from "./classify";
import { inspectImageDimensions, transcodeImageForPreview } from "./image-transcode";
import { parseDocxPreview, parsePptxPreview } from "./office-parser";
import { PdfRenderer } from "./pdf-renderer";
import { resolvePreviewSource, type ResolvedPreviewSource } from "./source";
import { parseTableBytes, sliceTablePage, type ParsedTableDocument } from "./table-parser";
import { disposeHighlighter, renderTextPreview } from "./text-highlight";
import { buildBinaryHexPreview, inspectZipArchive } from "./zip-inspector";

export class FilePreviewService {
  readonly cache = new PreviewAssetCache();
  readonly pdf = new PdfRenderer();

  constructor(private readonly deps: { store: Store; imageService: ImageService }) {}

  async close(): Promise<void> {
    await this.pdf.close();
    disposeHighlighter();
    this.cache.clear();
  }

  async resolve(source: FilePreviewSource): Promise<ResolvedPreviewSource> {
    return resolvePreviewSource(source, this.deps);
  }

  async inspectMeta(source: FilePreviewSource): Promise<FilePreviewMetaDto> {
    const resolved = await this.resolve(source);
    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });

    let imageDimensions: { width: number; height: number } | null = null;
    if (info.previewKind === "image" && info.canPreview && resolved.byteSize <= 16 * 1024 * 1024) {
      const dimKey = `dim:${resolved.revision}`;
      const cachedDim = this.cache.parsed.get(dimKey) as { width: number; height: number } | null | undefined;
      if (cachedDim !== undefined) {
        imageDimensions = cachedDim;
      } else {
        const bytes = await resolved.readBytes(PREVIEW_LIMITS.imageBytes);
        imageDimensions = await inspectImageDimensions(bytes);
        this.cache.parsed.set(dimKey, imageDimensions, 128);
      }
    }

    return {
      fileName: resolved.fileName,
      relativePath: resolved.relativePath,
      zipEntry: resolved.zipEntry,
      byteSize: resolved.byteSize,
      modifiedAt: resolved.modifiedAt,
      revision: resolved.revision,
      sha256: resolved.sha256,
      mimeType: info.mimeType,
      extension: info.extension,
      previewKind: info.previewKind,
      canPreview: info.canPreview,
      canViewSource: info.canViewSource,
      tooLargeReason: info.tooLargeReason,
      language: info.language,
      ...(info.transcodedImage ? { transcodedImage: true } : {}),
      ...(imageDimensions ? { imageDimensions } : {}),
      ...(info.legacyOfficeFormat ? { legacyOfficeFormat: true } : {})
    };
  }

  async readText(
    source: FilePreviewSource,
    options: { mode?: "highlighted" | "plain" | undefined; lineOffset?: number | undefined; lineLimit?: number | undefined }
  ): Promise<FilePreviewTextDto> {
    const resolved = await this.resolve(source);
    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });
    if (resolved.byteSize > PREVIEW_LIMITS.codePlainBytes) {
      throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
    }

    const cacheKey = `text:${resolved.revision}:${options.mode ?? "auto"}:${options.lineOffset ?? 0}:${options.lineLimit ?? 0}`;
    const cached = this.cache.parsed.get(cacheKey) as FilePreviewTextDto | undefined;
    if (cached) return cached;

    const bytes = await resolved.readBytes(PREVIEW_LIMITS.codePlainBytes);
    const result = await renderTextPreview({
      bytes,
      revision: resolved.revision,
      language: info.language,
      isMarkdown: info.previewKind === "markdown",
      mode: options.mode,
      lineOffset: options.lineOffset,
      lineLimit: options.lineLimit
    });

    this.cache.parsed.set(cacheKey, result, Math.min(8 * 1024 * 1024, resolved.byteSize * 2 + 256));
    return result;
  }

  async readTable(
    source: FilePreviewSource,
    options: {
      sheet?: string | undefined;
      rowOffset?: number | undefined;
      rowLimit?: number | undefined;
      colOffset?: number | undefined;
      colLimit?: number | undefined;
      query?: string | undefined;
    }
  ): Promise<FilePreviewTableDto> {
    const resolved = await this.resolve(source);
    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });
    if (info.previewKind !== "spreadsheet") {
      throw withMessage(new StoreError("preview_unsupported", "该文件格式暂不支持表格预览"), "error.preview_unsupported");
    }
    if (resolved.byteSize > PREVIEW_LIMITS.tableBytes) {
      throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
    }

    const format = info.extension === "xlsx"
      ? "xlsx"
      : info.extension === "tsv"
        ? "tsv"
        : info.extension === "jsonl" || info.extension === "ndjson"
          ? "jsonl"
          : "csv";

    const cacheKey = `table:${resolved.revision}`;
    let parsed = this.cache.parsed.get(cacheKey) as ParsedTableDocument | undefined;
    if (!parsed) {
      const bytes = await resolved.readBytes(PREVIEW_LIMITS.tableBytes);
      parsed = parseTableBytes(bytes, format);
      this.cache.parsed.set(cacheKey, parsed, Math.min(16 * 1024 * 1024, resolved.byteSize * 2 + 1024));
    }

    return sliceTablePage(parsed, resolved.revision, options);
  }

  async readDocument(source: FilePreviewSource): Promise<FilePreviewDocumentDto> {
    const resolved = await this.resolve(source);
    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });

    if (info.previewKind === "binary") {
      return buildBinaryHexPreview(sample, resolved.revision);
    }

    const cacheKey = `doc:${info.previewKind}:${resolved.revision}`;
    const cached = this.cache.parsed.get(cacheKey) as FilePreviewDocumentDto | undefined;
    if (cached) return cached;

    if (info.previewKind === "docx") {
      const bytes = await resolved.readBytes(PREVIEW_LIMITS.officeBytes);
      const result = await parseDocxPreview(bytes, resolved.revision, this.cache);
      this.cache.parsed.set(cacheKey, result, result.html.length * 2 + 1024);
      return result;
    }

    if (info.previewKind === "pptx") {
      const bytes = await resolved.readBytes(PREVIEW_LIMITS.officeBytes);
      const result = parsePptxPreview(bytes, resolved.revision, this.cache);
      this.cache.parsed.set(cacheKey, result, JSON.stringify(result).length + 1024);
      return result;
    }

    if (info.previewKind === "zip") {
      const bytes = await resolved.readBytes(PREVIEW_LIMITS.zipBytes);
      const result = inspectZipArchive(bytes, resolved.revision);
      this.cache.parsed.set(cacheKey, result, result.entries.length * 160 + 1024);
      return result;
    }

    return buildBinaryHexPreview(sample, resolved.revision);
  }

  async getPdfInfo(source: FilePreviewSource, password?: string | undefined): Promise<FilePreviewPdfInfoDto> {
    const resolved = await this.resolve(source);
    const cacheKey = !password ? `pdf:info:${resolved.revision}` : null;
    if (cacheKey) {
      const hit = this.cache.parsed.get(cacheKey) as FilePreviewPdfInfoDto | undefined;
      if (hit) return hit;
    }
    const bytes = await resolved.readBytes(PREVIEW_LIMITS.pdfBytes);
    const res = await this.pdf.run({ op: "info", bytes, revision: resolved.revision, password });
    if (res.op !== "info") throw new StoreError("preview_corrupt_archive", "Unexpected PDF response");
    const info = res.data;
    if (cacheKey && !info.encrypted) {
      this.cache.parsed.set(cacheKey, info, 512);
    }
    return info;
  }

  async renderPdfPage(
    source: FilePreviewSource,
    options: { page: number; scale: number; password?: string | undefined }
  ): Promise<{ bytes: Uint8Array; mimeType: string; revision: string }> {
    const resolved = await this.resolve(source);
    const normalizedScale = Math.round(Math.max(0.25, Math.min(3, options.scale)) * 100) / 100;
    const cacheKey = !options.password ? `pdf:render:${resolved.revision}:${options.page}:${normalizedScale}` : null;
    if (cacheKey) {
      const hit = this.cache.transcodedImages.get(cacheKey);
      if (hit) return { bytes: hit.bytes, mimeType: hit.mimeType, revision: resolved.revision };
    }
    const bytes = await resolved.readBytes(PREVIEW_LIMITS.pdfBytes);
    const res = await this.pdf.run({
      op: "render",
      bytes,
      revision: resolved.revision,
      page: options.page,
      scale: normalizedScale,
      password: options.password
    });
    if (res.op !== "render") throw new StoreError("preview_corrupt_archive", "Unexpected PDF response");
    const rendered = res.data;
    if (cacheKey) {
      this.cache.transcodedImages.set(cacheKey, { bytes: rendered.bytes, mimeType: rendered.mimeType }, rendered.bytes.byteLength);
    }
    return { bytes: rendered.bytes, mimeType: rendered.mimeType, revision: resolved.revision };
  }

  async readPdfText(
    source: FilePreviewSource,
    options: { page: number; password?: string | undefined }
  ): Promise<FilePreviewPdfTextDto> {
    const resolved = await this.resolve(source);
    const cacheKey = !options.password ? `pdf:text:${resolved.revision}:${options.page}` : null;
    if (cacheKey) {
      const hit = this.cache.parsed.get(cacheKey) as FilePreviewPdfTextDto | undefined;
      if (hit) return hit;
    }
    const bytes = await resolved.readBytes(PREVIEW_LIMITS.pdfBytes);
    const res = await this.pdf.run({
      op: "text",
      bytes,
      revision: resolved.revision,
      page: options.page,
      password: options.password
    });
    if (res.op !== "text") throw new StoreError("preview_corrupt_archive", "Unexpected PDF response");
    const result = res.data;
    if (cacheKey) {
      this.cache.parsed.set(cacheKey, result, result.text.length * 2 + 256);
    }
    return result;
  }

  async searchPdf(
    source: FilePreviewSource,
    options: { query: string; password?: string | undefined }
  ): Promise<FilePreviewPdfSearchDto> {
    const resolved = await this.resolve(source);
    const bytes = await resolved.readBytes(PREVIEW_LIMITS.pdfBytes);
    const res = await this.pdf.run({
      op: "search",
      bytes,
      revision: resolved.revision,
      query: options.query,
      password: options.password
    });
    if (res.op !== "search") throw new StoreError("preview_corrupt_archive", "Unexpected PDF response");
    return res.data;
  }

  async transcodeImage(resolved: ResolvedPreviewSource): Promise<EmbeddedPreviewImage> {
    const sample = await resolved.readSample();
    const info = classifyFileForPreview({
      fileName: resolved.fileName,
      declaredMime: resolved.declaredMime,
      byteSize: resolved.byteSize,
      sample
    });
    if (info.previewKind !== "image") {
      throw new StoreError("preview_unsupported", "Image transcoding is only available for image files");
    }
    const bytes = await resolved.readBytes(PREVIEW_LIMITS.imageBytes);
    try {
      return await transcodeImageForPreview(bytes, `img:${resolved.revision}`, this.cache);
    } catch {
      throw new StoreError("preview_unsupported", "Failed to decode image");
    }
  }
}
