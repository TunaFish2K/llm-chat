import { constants } from "node:fs";
import { lstat, open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import type {
  FilePreviewKind,
  WorkspaceFileEntryDto,
  WorkspaceFileScope,
  WorkspaceFileSearchDto,
  WorkspaceFileSort,
  WorkspaceFileTreeDto
} from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { StoreError } from "./errors";

const READ_FILE_OPEN_FLAGS =
  process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;

const SEARCH_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache"
]);

const SEARCH_MAX_ENTRIES = 20_000;
const SEARCH_MAX_DEPTH = 12;
const SEARCH_MAX_DIR_ENTRIES = 5_000;
const SEARCH_MAX_RESULTS = 200;
const SNIFF_SAMPLE_BYTES = 8192;

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const EXTENSION_PREVIEW_MAP: Record<string, FilePreviewKind> = {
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
  opus: "audio",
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

const KNOWN_TEXT_EXTENSIONS = new Set([
  "txt", "log", "env", "ini", "cfg", "conf", "toml", "yaml", "yml", "xml", "plist",
  "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "d.ts",
  "py", "pyi", "rb", "php", "go", "rs", "java", "kt", "kts", "scala", "swift", "dart",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "m", "mm",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "css", "scss", "sass", "less", "styl",
  "sql", "graphql", "gql", "prisma", "proto", "thrift",
  "vue", "svelte", "astro", "lua", "r", "pl", "pm", "ex", "exs", "erl", "clj", "hs", "zig", "nim",
  "dockerfile", "makefile", "cmake", "gradle", "properties", "gitignore", "gitattributes", "editorconfig",
  "diff", "patch", "rst", "tex", "bib", "org", "adoc", "nfo", "srt", "vtt", "sub", "tf", "hcl", "nix"
]);

const KNOWN_TEXT_FILENAMES = new Set([
  "dockerfile", "makefile", "gnumakefile", "cmakelists.txt", "gemfile", "rakefile",
  "procfile", "vagrantfile", "justfile", "license", "readme", "changelog", "authors",
  ".gitignore", ".gitattributes", ".editorconfig", ".npmrc", ".nvmrc", ".prettierrc",
  ".eslintrc", ".env", ".env.local", ".env.example", ".env.development", ".env.production",
  ".dockerignore", ".browserslistrc"
]);

export function previewKindHintForName(fileName: string): FilePreviewKind {
  const lower = fileName.toLowerCase();
  const ext = extensionOf(fileName);
  if (ext && ext in EXTENSION_PREVIEW_MAP) return EXTENSION_PREVIEW_MAP[ext]!;
  if ((ext && KNOWN_TEXT_EXTENSIONS.has(ext)) || KNOWN_TEXT_FILENAMES.has(lower)) return "code";
  return "binary";
}

export function extensionOf(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function normalizeRelativeWorkspacePath(inputPath: string | undefined): string {
  const raw = (inputPath ?? ".").trim().replaceAll("\\", "/");
  if (!raw || raw === ".") return ".";
  if (raw.includes("\0")) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }
  if (isAbsolute(raw) || raw.startsWith("/")) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }
  const normalized = posix.normalize(raw).replace(/\/+$/, "");
  if (!normalized || normalized === ".") return ".";
  if (normalized === ".." || normalized.startsWith("../")) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }
  return normalized;
}

export interface ScopedWorkspaceTarget {
  canonicalRoot: string;
  relativePath: string;
  resolvedPath: string;
}

/**
 * Resolves a relative path inside `workspaceRoot`, rejecting traversal and
 * any symlink whose canonical target escapes the workspace root.
 */
export async function resolveScopedWorkspaceTarget(
  workspaceRoot: string,
  relativeInput: string | undefined
): Promise<ScopedWorkspaceTarget> {
  const rel = normalizeRelativeWorkspacePath(relativeInput);
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(workspaceRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw withMessage(new StoreError("preview_file_not_found", "文件不存在或已被移除"), "error.preview_file_not_found");
    }
    throw error;
  }

  const candidate = rel === "." ? canonicalRoot : resolve(canonicalRoot, rel);
  if (candidate !== canonicalRoot && !candidate.startsWith(`${canonicalRoot}${sep}`)) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }

  let resolvedPath: string;
  try {
    resolvedPath = await realpath(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw withMessage(new StoreError("preview_file_not_found", "文件不存在或已被移除"), "error.preview_file_not_found");
    }
    throw error;
  }

  if (resolvedPath !== canonicalRoot && !resolvedPath.startsWith(`${canonicalRoot}${sep}`)) {
    throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
  }

  const canonicalRel = resolvedPath === canonicalRoot
    ? "."
    : relative(canonicalRoot, resolvedPath).split(sep).join("/");

  return { canonicalRoot, relativePath: rel === "." ? "." : canonicalRel, resolvedPath };
}

/**
 * Opens a workspace regular file strictly read-only with O_NOFOLLOW after
 * validating containment, preventing TOCTOU symlink escapes and non-file opens.
 */
export async function openScopedWorkspaceFile(
  workspaceRoot: string,
  relativeInput: string
): Promise<{ handle: FileHandle; target: ScopedWorkspaceTarget; size: number; modifiedAt: number; revision: string }> {
  const target = await resolveScopedWorkspaceTarget(workspaceRoot, relativeInput);
  let handle: FileHandle;
  try {
    handle = await open(target.resolvedPath, READ_FILE_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw withMessage(new StoreError("preview_file_not_found", "文件不存在或已被移除"), "error.preview_file_not_found");
    }
    if (code === "ELOOP") {
      throw withMessage(new StoreError("preview_outside_workspace", "禁止访问工作区之外的路径"), "error.preview_outside_workspace");
    }
    throw error;
  }

  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      await handle.close();
      throw withMessage(new StoreError("preview_not_file", "目标路径不是普通文件"), "error.preview_not_file");
    }
    const size = Number(info.size);
    const modifiedAt = Number(info.mtimeMs);
    const revision = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}`;
    return { handle, target, size, modifiedAt, revision };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function listWorkspaceDirectory(
  workspaceRoot: string,
  options: {
    relativePath?: string | undefined;
    scope: WorkspaceFileScope;
    includeHidden?: boolean | undefined;
    sort?: WorkspaceFileSort | undefined;
  }
): Promise<WorkspaceFileTreeDto> {
  const target = await resolveScopedWorkspaceTarget(workspaceRoot, options.relativePath);
  const rootInfo = await stat(target.resolvedPath);
  if (!rootInfo.isDirectory()) {
    throw withMessage(new StoreError("preview_not_file", "目标路径不是目录"), "error.the_path_is_not_a_directory");
  }

  const dirents = await readdir(target.resolvedPath, { withFileTypes: true });
  const includeHidden = Boolean(options.includeHidden);
  const sort = options.sort ?? "name";
  const entries: WorkspaceFileEntryDto[] = [];

  await Promise.all(
    dirents.map(async (dirent) => {
      const hidden = dirent.name.startsWith(".");
      if (hidden && !includeHidden) return;
      const candidatePath = resolve(target.resolvedPath, dirent.name);
      try {
        // Resolve symlinks and drop anything pointing outside workspace or dangling.
        const entryReal = await realpath(candidatePath);
        if (entryReal !== target.canonicalRoot && !entryReal.startsWith(`${target.canonicalRoot}${sep}`)) return;
        const info = await stat(entryReal);
        if (!info.isFile() && !info.isDirectory()) return;
        const relPath = target.relativePath === "."
          ? dirent.name
          : `${target.relativePath}/${dirent.name}`;
        const isDir = info.isDirectory();
        entries.push({
          name: dirent.name,
          path: relPath,
          kind: isDir ? "directory" : "file",
          size: isDir ? 0 : info.size,
          modifiedAt: Math.round(info.mtimeMs),
          hidden,
          extension: isDir ? "" : extensionOf(dirent.name),
          previewKind: isDir ? null : previewKindHintForName(dirent.name)
        });
      } catch {
        // Ignore dangling symlinks or entries that vanished mid-scan.
      }
    })
  );

  sortWorkspaceEntries(entries, sort);

  return {
    scope: options.scope,
    rootLabel: basename(target.canonicalRoot) || target.canonicalRoot,
    path: target.relativePath,
    entries
  };
}

export async function searchWorkspaceFiles(
  workspaceRoot: string,
  options: {
    query: string;
    scope: WorkspaceFileScope;
    includeHidden?: boolean;
  }
): Promise<WorkspaceFileSearchDto> {
  const query = options.query.trim();
  const includeHidden = Boolean(options.includeHidden);
  if (!query) {
    return { scope: options.scope, query: "", entries: [], truncated: false };
  }

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const target = await resolveScopedWorkspaceTarget(workspaceRoot, ".");
  const rootInfo = await stat(target.resolvedPath);
  if (!rootInfo.isDirectory()) {
    return { scope: options.scope, query, entries: [], truncated: false };
  }

  const matches: WorkspaceFileEntryDto[] = [];
  const visitedDirs = new Set<string>([target.canonicalRoot]);
  const queue: Array<{ absPath: string; relPath: string; depth: number }> = [
    { absPath: target.canonicalRoot, relPath: ".", depth: 0 }
  ];
  let scanned = 0;
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(current.absPath, { withFileTypes: true });
    } catch {
      continue;
    }

    let dirCount = 0;
    for (const dirent of dirents) {
      if (scanned >= SEARCH_MAX_ENTRIES || dirCount >= SEARCH_MAX_DIR_ENTRIES) {
        truncated = true;
        break;
      }
      scanned += 1;
      dirCount += 1;

      const hidden = dirent.name.startsWith(".");
      if (hidden && !includeHidden) continue;

      const candidate = resolve(current.absPath, dirent.name);
      let entryReal: string;
      let info;
      try {
        const linfo = await lstat(candidate);
        if (linfo.isSymbolicLink()) {
          entryReal = await realpath(candidate);
          if (entryReal !== target.canonicalRoot && !entryReal.startsWith(`${target.canonicalRoot}${sep}`)) continue;
          info = await stat(entryReal);
        } else {
          entryReal = candidate;
          info = linfo;
        }
      } catch {
        continue;
      }

      const relPath = current.relPath === "." ? dirent.name : `${current.relPath}/${dirent.name}`;
      if (info.isDirectory()) {
        if (SEARCH_SKIP_DIRS.has(dirent.name)) continue;
        if (current.depth < SEARCH_MAX_DEPTH && !visitedDirs.has(entryReal)) {
          visitedDirs.add(entryReal);
          queue.push({ absPath: entryReal, relPath, depth: current.depth + 1 });
        }
        continue;
      }

      if (!info.isFile()) continue;
      const haystack = relPath.toLowerCase();
      if (terms.every((term) => haystack.includes(term))) {
        matches.push({
          name: dirent.name,
          path: relPath,
          kind: "file",
          size: info.size,
          modifiedAt: Math.round(info.mtimeMs),
          hidden,
          extension: extensionOf(dirent.name),
          previewKind: previewKindHintForName(dirent.name)
        });
        if (matches.length >= SEARCH_MAX_RESULTS) {
          truncated = true;
          break;
        }
      }
    }
  }

  sortWorkspaceEntries(matches, "name");
  return { scope: options.scope, query, entries: matches, truncated };
}

function sortWorkspaceEntries(entries: WorkspaceFileEntryDto[], sort: WorkspaceFileSort): void {
  entries.sort((a, b) => {
    // Directories always stay grouped above files, matching IDE / Paseo explorers.
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    if (sort === "modified" && b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt;
    if (sort === "size" && b.size !== a.size) return b.size - a.size;
    return naturalCollator.compare(a.name, b.name);
  });
}

/**
 * Inspects up to 8 KiB of bytes to decide if an unknown extension is valid UTF-8 text
 * rather than binary data (NUL bytes, invalid UTF-8 sequences, or >30% control chars).
 */
export function isBufferLikelyBinary(sample: Uint8Array): boolean {
  if (sample.byteLength === 0) return false;
  const slice = sample.byteLength > SNIFF_SAMPLE_BYTES ? sample.subarray(0, SNIFF_SAMPLE_BYTES) : sample;
  let suspicious = 0;
  for (let i = 0; i < slice.byteLength; i += 1) {
    const byte = slice[i]!;
    if (byte === 0) return true;
    const isControl = byte < 32 && byte !== 9 && byte !== 10 && byte !== 13 && byte !== 12;
    if (isControl || byte === 127) suspicious += 1;
  }
  if (suspicious / slice.byteLength > 0.3) return true;

  // Trim up to 3 trailing bytes in case the sample cut a multi-byte UTF-8 rune in half.
  let end = slice.byteLength;
  if (sample.byteLength > SNIFF_SAMPLE_BYTES) {
    let trailing = 0;
    while (end > 0 && trailing < 4 && (slice[end - 1]! & 0b1100_0000) === 0b1000_0000) {
      end -= 1;
      trailing += 1;
    }
    if (end > 0 && (slice[end - 1]! & 0b1100_0000) === 0b1100_0000) {
      end -= 1;
    }
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(slice.subarray(0, end));
    return false;
  } catch {
    return true;
  }
}

export async function readFileSample(handle: FileHandle, size: number, maxBytes = SNIFF_SAMPLE_BYTES): Promise<Uint8Array> {
  const len = Math.min(size, maxBytes);
  if (len <= 0) return new Uint8Array(0);
  const buf = Buffer.allocUnsafe(len);
  const { bytesRead } = await handle.read(buf, 0, len, 0);
  return buf.subarray(0, bytesRead);
}

export function extFromPath(filePath: string): string {
  const raw = extname(filePath);
  return raw.startsWith(".") ? raw.slice(1).toLowerCase() : raw.toLowerCase();
}
