import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, posix } from "node:path";
import type { Readable } from "node:stream";
import type { FilePreviewSource } from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { unzipSync } from "fflate";
import type { Store } from "../database";
import { StoreError } from "../errors";
import type { ImageService } from "../images";
import { openScopedWorkspaceFile, readFileSample } from "../workspace-files";
import { PREVIEW_LIMITS } from "./classify";

export interface ResolvedPreviewSource {
  sourceKey: string;
  fileName: string;
  relativePath: string | null;
  zipEntry: string | null;
  byteSize: number;
  modifiedAt: number | null;
  revision: string;
  sha256: string | null;
  declaredMime: string;
  readSample(maxBytes?: number): Promise<Uint8Array>;
  readBytes(maxBytes: number): Promise<Uint8Array>;
  /** Only non-null for directly streamable disk-backed files (not zip entries). */
  diskPath: string | null;
  openStream(range?: { start: number; end: number }): Readable;
}

export function previewSourceKey(source: FilePreviewSource): string {
  const entrySuffix = source.zipEntry ? `::${source.zipEntry}` : "";
  if (source.kind === "asset") return `asset:${source.assetId}${entrySuffix}`;
  return `ws:${source.conversationId}:${source.scope}:${source.path}${entrySuffix}`;
}

export function normalizeZipEntryPath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  const normalized = posix.normalize(cleaned);
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("\0")) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }
  return normalized;
}

export async function resolvePreviewSource(
  source: FilePreviewSource,
  deps: { store: Store; imageService: ImageService }
): Promise<ResolvedPreviewSource> {
  const base = await resolveBaseSource(source, deps);
  if (!source.zipEntry) return base;

  const entryPath = normalizeZipEntryPath(source.zipEntry);
  if (base.byteSize > PREVIEW_LIMITS.zipBytes) {
    throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
  }
  const archiveBytes = await base.readBytes(PREVIEW_LIMITS.zipBytes);
  let extracted: Uint8Array | undefined;
  try {
    const files = unzipSync(archiveBytes, {
      filter(file) {
        const normalized = file.name.replaceAll("\\", "/").replace(/^\/+/, "");
        if (normalized !== entryPath) return false;
        if (file.originalSize > PREVIEW_LIMITS.zipEntryBytes) {
          throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
        }
        return true;
      }
    });
    for (const [name, content] of Object.entries(files)) {
      if (name.replaceAll("\\", "/").replace(/^\/+/, "") === entryPath) {
        extracted = content;
        break;
      }
    }
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  if (!extracted) {
    throw withMessage(new StoreError("preview_file_not_found", "文件不存在或已被移除"), "error.preview_file_not_found");
  }
  if (extracted.byteLength > PREVIEW_LIMITS.zipEntryBytes) {
    throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
  }

  const bytes = extracted;
  const { Readable: ReadableCtor } = await import("node:stream");

  return {
    sourceKey: previewSourceKey(source),
    fileName: basename(entryPath) || entryPath,
    relativePath: base.relativePath,
    zipEntry: entryPath,
    byteSize: bytes.byteLength,
    modifiedAt: base.modifiedAt,
    revision: `${base.revision}::${entryPath}`,
    sha256: null,
    declaredMime: "application/octet-stream",
    diskPath: null,
    async readSample(maxBytes = 8192) {
      return bytes.subarray(0, Math.min(bytes.byteLength, maxBytes));
    },
    async readBytes(maxBytes) {
      if (bytes.byteLength > maxBytes) {
        throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
      }
      return bytes;
    },
    openStream(range) {
      const slice = range ? bytes.subarray(range.start, range.end + 1) : bytes;
      return ReadableCtor.from([slice]);
    }
  };
}

async function resolveBaseSource(
  source: FilePreviewSource,
  deps: { store: Store; imageService: ImageService }
): Promise<ResolvedPreviewSource> {
  if (source.kind === "asset") {
    const { asset, path } = await deps.imageService.fileAssetLocation(source.assetId);
    return {
      sourceKey: `asset:${asset.id}`,
      fileName: asset.fileName,
      relativePath: null,
      zipEntry: null,
      byteSize: asset.byteSize,
      modifiedAt: asset.createdAt,
      revision: asset.sha256,
      sha256: asset.sha256,
      declaredMime: asset.mimeType,
      diskPath: path,
      async readSample(maxBytes = 8192) {
        const { open } = await import("node:fs/promises");
        const handle = await open(path, "r");
        try {
          return await readFileSample(handle, asset.byteSize, maxBytes);
        } finally {
          await handle.close();
        }
      },
      async readBytes(maxBytes) {
        if (asset.byteSize > maxBytes) {
          throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
        }
        const buf = await readFile(path);
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      },
      openStream(range) {
        return range ? createReadStream(path, { start: range.start, end: range.end }) : createReadStream(path);
      }
    };
  }

  const conversation = deps.store.getConversation(source.conversationId);
  if (!conversation) {
    throw withMessage(new StoreError("conversation_not_found", "会话不存在"), "error.conversation_not_found");
  }
  const root = source.scope === "attachments"
    ? deps.imageService.attachmentWorkspace(conversation.id)
    : conversation.workspacePath;
  if (!root) {
    throw withMessage(new StoreError("preview_file_not_found", "当前会话未指定工作目录"), "error.preview_file_not_found");
  }

  const opened = await openScopedWorkspaceFile(root, source.path);
  const { target, size, modifiedAt, revision } = opened;
  const sample = await readFileSample(opened.handle, size);
  await opened.handle.close();

  return {
    sourceKey: `ws:${conversation.id}:${source.scope}:${target.relativePath}`,
    fileName: basename(target.resolvedPath),
    relativePath: target.relativePath,
    zipEntry: null,
    byteSize: size,
    modifiedAt: Math.round(modifiedAt),
    revision,
    sha256: null,
    declaredMime: "application/octet-stream",
    diskPath: target.resolvedPath,
    async readSample(maxBytes = 8192) {
      return sample.subarray(0, Math.min(sample.byteLength, maxBytes));
    },
    async readBytes(maxBytes) {
      if (size > maxBytes) {
        throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
      }
      const reopened = await openScopedWorkspaceFile(root, source.path);
      try {
        if (reopened.size > maxBytes) {
          throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
        }
        const buf = await reopened.handle.readFile();
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      } finally {
        await reopened.handle.close();
      }
    },
    openStream(range) {
      return range
        ? createReadStream(target.resolvedPath, { start: range.start, end: range.end })
        : createReadStream(target.resolvedPath);
    }
  };
}
