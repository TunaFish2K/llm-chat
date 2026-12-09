import type { FilePreviewKind } from "@llm-chat/contracts";
import { extensionOf, isBufferLikelyBinary } from "../workspace-files";

export const PREVIEW_LIMITS = {
  codeHighlightedBytes: 1 * 1024 * 1024,
  codePlainBytes: 10 * 1024 * 1024,
  markdownBytes: 2 * 1024 * 1024,
  htmlSvgBytes: 2 * 1024 * 1024,
  imageBytes: 64 * 1024 * 1024,
  tableBytes: 64 * 1024 * 1024,
  officeBytes: 64 * 1024 * 1024,
  zipBytes: 64 * 1024 * 1024,
  zipEntryBytes: 16 * 1024 * 1024,
  pdfBytes: 128 * 1024 * 1024
} as const;

export const SAFE_INLINE_MEDIA_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/ogg",
  "audio/aac",
  "audio/webm",
  "audio/opus",
  "application/pdf"
]);

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  tif: "image/tiff",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  aac: "audio/aac",
  opus: "audio/opus",
  pdf: "application/pdf",
  html: "text/html",
  htm: "text/html",
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  jar: "application/java-archive",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  txt: "text/plain"
};

const TRANSCODED_IMAGE_EXTENSIONS = new Set(["tif", "tiff", "heic", "heif", "bmp"]);
const LEGACY_OFFICE_EXTENSIONS = new Set(["doc", "xls", "ppt"]);

const SHIKI_LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  jsonl: "json",
  ndjson: "json",
  py: "python",
  pyi: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "fish",
  ps1: "powershell",
  bat: "bat",
  cmd: "bat",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  sass: "sass",
  less: "less",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  env: "dotenv",
  sql: "sql",
  graphql: "graphql",
  gql: "graphql",
  prisma: "prisma",
  proto: "proto",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  lua: "lua",
  r: "r",
  pl: "perl",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  clj: "clojure",
  hs: "haskell",
  zig: "zig",
  scala: "scala",
  dart: "dart",
  dockerfile: "dockerfile",
  makefile: "makefile",
  mk: "makefile",
  cmake: "cmake",
  diff: "diff",
  patch: "diff",
  tex: "latex",
  tf: "hcl",
  hcl: "hcl",
  nix: "nix",
  csv: "csv",
  tsv: "tsv",
  log: "log"
};

const SHIKI_LANGUAGE_BY_FILENAME: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  "cmakelists.txt": "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  ".env": "dotenv",
  ".env.local": "dotenv",
  ".env.example": "dotenv",
  ".env.development": "dotenv",
  ".env.production": "dotenv",
  ".gitignore": "ini",
  ".editorconfig": "ini"
};

export function languageForFileName(fileName: string): string | null {
  const lower = (fileName.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (lower in SHIKI_LANGUAGE_BY_FILENAME) return SHIKI_LANGUAGE_BY_FILENAME[lower]!;
  const ext = extensionOf(fileName);
  if (ext && ext in SHIKI_LANGUAGE_BY_EXT) return SHIKI_LANGUAGE_BY_EXT[ext]!;
  return null;
}

export function mimeForFileName(fileName: string, fallbackMime = "application/octet-stream"): string {
  const ext = extensionOf(fileName);
  if (ext && ext in MIME_BY_EXTENSION) return MIME_BY_EXTENSION[ext]!;
  const clean = fallbackMime.split(";")[0]?.trim().toLowerCase();
  if (clean && clean !== "application/octet-stream") return clean;
  return "application/octet-stream";
}

export function isSafeInlineMediaMime(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_INLINE_MEDIA_MIMES.has(normalized);
}

export function needsImageTranscode(fileName: string, mimeType: string): boolean {
  const ext = extensionOf(fileName);
  if (TRANSCODED_IMAGE_EXTENSIONS.has(ext)) return true;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return normalized === "image/tiff" || normalized === "image/heic" || normalized === "image/heif" || normalized === "image/bmp";
}

export interface FileClassification {
  previewKind: FilePreviewKind;
  mimeType: string;
  extension: string;
  language: string | null;
  canPreview: boolean;
  canViewSource: boolean;
  tooLargeReason: string | null;
  transcodedImage: boolean;
  legacyOfficeFormat: boolean;
}

function formatLimit(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MiB`;
}

export function classifyFileForPreview(input: {
  fileName: string;
  declaredMime?: string;
  byteSize: number;
  sample: Uint8Array;
}): FileClassification {
  const ext = extensionOf(input.fileName);
  const declared = (input.declaredMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const mimeType = mimeForFileName(input.fileName, declared || "application/octet-stream");
  const language = languageForFileName(input.fileName);

  if (LEGACY_OFFICE_EXTENSIONS.has(ext)) {
    return {
      previewKind: "binary",
      mimeType,
      extension: ext,
      language: null,
      canPreview: false,
      canViewSource: false,
      tooLargeReason: null,
      transcodedImage: false,
      legacyOfficeFormat: true
    };
  }

  let kind = classifyKind(ext, mimeType, input.sample);

  // Enforce per-category size budgets cleanly
  let tooLargeReason: string | null = null;
  if (kind === "code" && input.byteSize > PREVIEW_LIMITS.codePlainBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.codePlainBytes);
  } else if (kind === "markdown" && input.byteSize > PREVIEW_LIMITS.markdownBytes) {
    if (input.byteSize <= PREVIEW_LIMITS.codePlainBytes) {
      kind = "code";
    } else {
      tooLargeReason = formatLimit(PREVIEW_LIMITS.codePlainBytes);
    }
  } else if ((kind === "html" || kind === "svg") && input.byteSize > PREVIEW_LIMITS.htmlSvgBytes) {
    if (input.byteSize <= PREVIEW_LIMITS.codePlainBytes) {
      kind = "code";
    } else {
      tooLargeReason = formatLimit(PREVIEW_LIMITS.codePlainBytes);
    }
  } else if (kind === "image" && input.byteSize > PREVIEW_LIMITS.imageBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.imageBytes);
  } else if ((kind === "spreadsheet" || kind === "json") && input.byteSize > PREVIEW_LIMITS.tableBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.tableBytes);
  } else if ((kind === "docx" || kind === "pptx") && input.byteSize > PREVIEW_LIMITS.officeBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.officeBytes);
  } else if (kind === "zip" && input.byteSize > PREVIEW_LIMITS.zipBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.zipBytes);
  } else if (kind === "pdf" && input.byteSize > PREVIEW_LIMITS.pdfBytes) {
    tooLargeReason = formatLimit(PREVIEW_LIMITS.pdfBytes);
  }

  const transcodedImage = kind === "image" && needsImageTranscode(input.fileName, mimeType);
  const canViewSource =
    kind === "code" ||
    kind === "markdown" ||
    kind === "html" ||
    kind === "svg" ||
    kind === "json" ||
    (kind === "spreadsheet" && (ext === "csv" || ext === "tsv" || ext === "jsonl" || ext === "ndjson"));

  return {
    previewKind: kind,
    mimeType: kind === "code" && mimeType === "application/octet-stream" ? "text/plain" : mimeType,
    extension: ext,
    language,
    canPreview: kind !== "binary" && tooLargeReason === null,
    canViewSource: canViewSource && input.byteSize <= PREVIEW_LIMITS.codePlainBytes,
    tooLargeReason,
    transcodedImage,
    legacyOfficeFormat: false
  };
}

function classifyKind(ext: string, mimeType: string, sample: Uint8Array): FilePreviewKind {
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (ext === "html" || ext === "htm" || mimeType === "text/html") return "html";
  if (ext === "svg" || mimeType === "image/svg+xml") return "svg";
  if (
    ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp" ||
    ext === "avif" || ext === "bmp" || ext === "ico" || ext === "tif" || ext === "tiff" ||
    ext === "heic" || ext === "heif" || (mimeType.startsWith("image/") && mimeType !== "image/svg+xml")
  ) {
    return "image";
  }
  if (ext === "mp4" || ext === "m4v" || ext === "mov" || ext === "webm" || mimeType.startsWith("video/")) {
    return "video";
  }
  if (ext === "mp3" || ext === "m4a" || ext === "wav" || ext === "flac" || ext === "ogg" || ext === "aac" || ext === "opus" || mimeType.startsWith("audio/")) {
    return "audio";
  }
  if (ext === "pdf" || mimeType === "application/pdf" || hasMagic(sample, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "pdf";
  }
  if (ext === "xlsx") return "spreadsheet";
  if (ext === "csv" || ext === "tsv" || ext === "jsonl" || ext === "ndjson") return "spreadsheet";
  if (ext === "json") return "json";
  if (ext === "docx") return "docx";
  if (ext === "pptx") return "pptx";
  if (ext === "zip" || ext === "jar") return "zip";

  // Unknown extension: sniff image magic bytes first, then UTF-8 text vs binary.
  if (
    hasMagic(sample, [0x89, 0x50, 0x4e, 0x47]) ||
    hasMagic(sample, [0xff, 0xd8, 0xff]) ||
    hasMagic(sample, [0x47, 0x49, 0x46, 0x38])
  ) {
    return "image";
  }
  if (!isBufferLikelyBinary(sample)) return "code";
  return "binary";
}

function hasMagic(sample: Uint8Array, prefix: number[]): boolean {
  if (sample.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (sample[i] !== prefix[i]) return false;
  }
  return true;
}
