import type { FilePreviewKind } from "@llm-chat/contracts";
import {
  Braces,
  File,
  FileArchive,
  FileCode2,
  FileImage,
  FileSpreadsheet,
  FileText,
  Film,
  Folder,
  FolderOpen,
  Music,
  Presentation
} from "lucide-react";

const EXT_KIND: Record<string, FilePreviewKind> = {
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
  svg: "svg",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  tif: "image",
  tiff: "image",
  heic: "image",
  heif: "image",
  mp4: "video",
  m4v: "video",
  mov: "video",
  webm: "video",
  mp3: "audio",
  m4a: "audio",
  wav: "audio",
  flac: "audio",
  ogg: "audio",
  aac: "audio",
  pdf: "pdf",
  xlsx: "spreadsheet",
  csv: "spreadsheet",
  tsv: "spreadsheet",
  jsonl: "spreadsheet",
  ndjson: "spreadsheet",
  json: "json",
  docx: "docx",
  pptx: "pptx",
  zip: "zip",
  jar: "zip"
};

const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java",
  "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "rb", "sh", "bash", "zsh",
  "css", "scss", "less", "sql", "yaml", "yml", "toml", "xml", "ini", "env", "diff", "patch"
]);

export function inferPreviewKindFromName(fileName: string, mimeType?: string): FilePreviewKind {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (ext && ext in EXT_KIND) return EXT_KIND[ext]!;
  if (ext && CODE_EXTS.has(ext)) return "code";
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/pdf") return "pdf";
  if (mime === "image/svg+xml") return "svg";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "text/html") return "html";
  if (mime === "text/markdown") return "markdown";
  if (mime === "application/json") return "json";
  if (mime.startsWith("text/")) return "code";
  return "binary";
}

export function fileBadgeLabel(fileName: string, previewKind?: FilePreviewKind | null): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toUpperCase() : "";
  if (ext && ext.length <= 6) return ext;
  if (previewKind && previewKind !== "binary") return previewKind.toUpperCase();
  return "FILE";
}

export function FileKindIcon({
  fileName,
  previewKind,
  directory = false,
  open = false,
  size = 16
}: {
  fileName: string;
  previewKind?: FilePreviewKind | null | undefined;
  directory?: boolean;
  open?: boolean;
  size?: number;
}) {
  if (directory) {
    return open
      ? <FolderOpen size={size} className="fp-icon fp-icon-folder" aria-hidden="true" />
      : <Folder size={size} className="fp-icon fp-icon-folder" aria-hidden="true" />;
  }
  const kind = previewKind ?? inferPreviewKindFromName(fileName);
  switch (kind) {
    case "pdf":
      return <FileText size={size} className="fp-icon fp-icon-pdf" aria-hidden="true" />;
    case "docx":
      return <FileText size={size} className="fp-icon fp-icon-doc" aria-hidden="true" />;
    case "pptx":
      return <Presentation size={size} className="fp-icon fp-icon-slide" aria-hidden="true" />;
    case "spreadsheet":
      return <FileSpreadsheet size={size} className="fp-icon fp-icon-sheet" aria-hidden="true" />;
    case "json":
      return <Braces size={size} className="fp-icon fp-icon-sheet" aria-hidden="true" />;
    case "image":
    case "svg":
      return <FileImage size={size} className="fp-icon fp-icon-image" aria-hidden="true" />;
    case "video":
      return <Film size={size} className="fp-icon fp-icon-media" aria-hidden="true" />;
    case "audio":
      return <Music size={size} className="fp-icon fp-icon-media" aria-hidden="true" />;
    case "zip":
      return <FileArchive size={size} className="fp-icon fp-icon-archive" aria-hidden="true" />;
    case "code":
    case "html":
      return <FileCode2 size={size} className="fp-icon fp-icon-code" aria-hidden="true" />;
    case "markdown":
      return <FileText size={size} className="fp-icon fp-icon-code" aria-hidden="true" />;
    default:
      return <File size={size} className="fp-icon fp-icon-binary" aria-hidden="true" />;
  }
}
