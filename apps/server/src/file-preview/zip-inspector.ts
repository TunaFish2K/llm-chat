import { basename } from "node:path";
import type { FilePreviewBinaryDto, FilePreviewZipDto, FilePreviewZipEntryDto } from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { unzipSync } from "fflate";
import { StoreError } from "../errors";
import { previewKindHintForName } from "../workspace-files";

const MAX_ZIP_ENTRIES = 2_000;
const HEX_PREVIEW_BYTES = 512;

export function inspectZipArchive(bytes: Uint8Array, revision: string): FilePreviewZipDto {
  const entries: FilePreviewZipEntryDto[] = [];
  let totalUncompressedBytes = 0;
  let totalCompressedBytes = 0;
  let totalSeen = 0;
  let truncated = false;

  try {
    // Using filter: () => false inspects the ZIP central directory WITHOUT decompressing payloads!
    unzipSync(bytes, {
      filter(file) {
        totalSeen += 1;
        const normalized = file.name.replaceAll("\\", "/").replace(/^\/+/, "");
        if (!normalized || normalized === "." || normalized.startsWith("../") || normalized.includes("/../")) {
          return false;
        }
        const directory = normalized.endsWith("/");
        const cleanPath = directory ? normalized.slice(0, -1) : normalized;
        if (!cleanPath) return false;
        totalUncompressedBytes += file.originalSize;
        totalCompressedBytes += file.size;
        if (entries.length < MAX_ZIP_ENTRIES) {
          const name = basename(cleanPath) || cleanPath;
          entries.push({
            path: cleanPath,
            name,
            directory,
            size: directory ? 0 : file.originalSize,
            compressedSize: directory ? 0 : file.size,
            previewKind: directory ? null : previewKindHintForName(name)
          });
        } else {
          truncated = true;
        }
        return false;
      }
    });
  } catch {
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  entries.sort((a, b) => collator.compare(a.path, b.path));

  return {
    kind: "zip",
    revision,
    entryCount: totalSeen,
    totalUncompressedBytes,
    totalCompressedBytes,
    entries,
    truncated
  };
}

export function buildBinaryHexPreview(sample: Uint8Array, revision: string): FilePreviewBinaryDto {
  const slice = sample.subarray(0, Math.min(sample.byteLength, HEX_PREVIEW_BYTES));
  const hexPreview: FilePreviewBinaryDto["hexPreview"] = [];
  for (let offset = 0; offset < slice.byteLength; offset += 16) {
    const row = slice.subarray(offset, Math.min(offset + 16, slice.byteLength));
    const hexParts: string[] = [];
    let ascii = "";
    for (let i = 0; i < 16; i += 1) {
      if (i < row.byteLength) {
        const b = row[i]!;
        hexParts.push(b.toString(16).padStart(2, "0"));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
      } else {
        hexParts.push("  ");
      }
    }
    hexPreview.push({
      offset: offset.toString(16).padStart(4, "0"),
      hex: `${hexParts.slice(0, 8).join(" ")}  ${hexParts.slice(8).join(" ")}`,
      ascii
    });
  }
  return { kind: "binary", revision, hexPreview };
}
