import type { FilePreviewFrontmatterRowDto, FilePreviewTextDto, HighlightToken } from "@llm-chat/contracts";
import { createHighlighter, createJavaScriptRegexEngine, type BundledLanguage, type Highlighter } from "shiki";
import { parse as parseYaml } from "yaml";
import { PREVIEW_LIMITS } from "./classify";

const LIGHT_THEME = "github-light";
const DARK_THEME = "github-dark-dimmed";
const DEFAULT_LIGHT_FG = "#24292e";
const DEFAULT_DARK_FG = "#adbac7";
const MAX_HIGHLIGHT_LINES = 8_000;
const DEFAULT_PLAIN_PAGE_LINES = 500;

let highlighterPromise: Promise<Highlighter> | null = null;
const loadedLangs = new Set<string>();
const failedLangs = new Set<string>();

async function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: [LIGHT_THEME, DARK_THEME],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true })
    });
  }
  return highlighterPromise;
}

async function ensureLanguage(highlighter: Highlighter, language: string | null): Promise<string | null> {
  if (!language || failedLangs.has(language)) return null;
  if (loadedLangs.has(language)) return language;
  try {
    await highlighter.loadLanguage(language as Parameters<Highlighter["loadLanguage"]>[0]);
    loadedLangs.add(language);
    return language;
  } catch {
    failedLangs.add(language);
    return null;
  }
}

export function extractMarkdownFrontmatter(source: string): {
  frontmatter: FilePreviewFrontmatterRowDto[];
  body: string;
} {
  const normalized = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(normalized);
  if (!match) return { frontmatter: [], body: normalized };
  try {
    const parsed = parseYaml(match[1] ?? "");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { frontmatter: [], body: normalized };
    }
    const frontmatter: FilePreviewFrontmatterRowDto[] = [];
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === undefined) continue;
      const formatted = value === null
        ? "null"
        : typeof value === "string"
          ? value
          : typeof value === "number" || typeof value === "boolean"
            ? String(value)
            : value instanceof Date
              ? value.toISOString()
              : Array.isArray(value)
                ? value.map((item) => (typeof item === "object" && item !== null ? JSON.stringify(item) : String(item))).join(", ")
                : JSON.stringify(value);
      frontmatter.push({ key, value: formatted });
    }
    return { frontmatter, body: normalized.slice(match[0].length) };
  } catch {
    return { frontmatter: [], body: normalized };
  }
}

/**
 * Decodes UTF-8 text (stripping BOM) and produces either dual-theme Shiki
 * token tuples (for files <= 1 MiB) or paginated plain lines (up to 10 MiB).
 */
export async function renderTextPreview(input: {
  bytes: Uint8Array;
  revision: string;
  language: string | null;
  isMarkdown: boolean;
  mode?: "highlighted" | "plain" | undefined;
  lineOffset?: number | undefined;
  lineLimit?: number | undefined;
}): Promise<FilePreviewTextDto> {
  let raw = new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
  if (raw.startsWith("\uFEFF")) raw = raw.slice(1);
  // Normalize CRLF for consistent line indexing
  const normalized = raw.replace(/\r\n?/g, "\n");
  const allLines = normalized.split("\n");
  const totalLines = allLines.length;

  const frontmatterResult = input.isMarkdown ? extractMarkdownFrontmatter(normalized) : null;

  const allowHighlight =
    input.mode !== "plain" &&
    input.bytes.byteLength <= PREVIEW_LIMITS.codeHighlightedBytes &&
    totalLines <= MAX_HIGHLIGHT_LINES &&
    Boolean(input.language);

  if (allowHighlight) {
    const highlighter = await getHighlighter();
    const lang = await ensureLanguage(highlighter, input.language);
    if (lang) {
      const shikiLang = lang as BundledLanguage;
      const lightResult = highlighter.codeToTokens(normalized, {
        lang: shikiLang,
        theme: LIGHT_THEME
      });
      const darkResult = highlighter.codeToTokens(normalized, {
        lang: shikiLang,
        theme: DARK_THEME
      });

      const tokens: HighlightToken[][] = lightResult.tokens.map((lightLine, lineIdx) => {
        const darkLine = darkResult.tokens[lineIdx] ?? [];
        return mergeDualThemeTokens(lightLine, darkLine);
      });

      return {
        revision: input.revision,
        mode: "highlighted",
        language: lang,
        totalLines,
        lineOffset: 0,
        lines: allLines,
        tokens,
        ...(frontmatterResult ? { frontmatter: frontmatterResult.frontmatter, body: frontmatterResult.body } : {}),
        truncated: false
      };
    }
  }

  // Plain / paginated mode
  const start = Math.max(0, Math.min(totalLines, input.lineOffset ?? 0));
  const limit = Math.max(1, Math.min(5_000, input.lineLimit ?? (input.bytes.byteLength <= PREVIEW_LIMITS.codeHighlightedBytes ? totalLines : DEFAULT_PLAIN_PAGE_LINES)));
  const end = Math.min(totalLines, start + limit);
  const lines = allLines.slice(start, end);

  return {
    revision: input.revision,
    mode: "plain",
    language: input.language,
    totalLines,
    lineOffset: start,
    lines,
    ...(frontmatterResult ? { frontmatter: frontmatterResult.frontmatter, body: frontmatterResult.body } : {}),
    truncated: end < totalLines
  };
}

function mergeDualThemeTokens(
  lightTokens: Array<{ content: string; color?: string }>,
  darkTokens: Array<{ content: string; color?: string }>
): HighlightToken[] {
  if (lightTokens.length === 0) return [];
  // Fast path: identical token boundaries (true ~99% of lines between github themes)
  if (lightTokens.length === darkTokens.length) {
    let aligned = true;
    for (let i = 0; i < lightTokens.length; i += 1) {
      if (lightTokens[i]!.content.length !== darkTokens[i]!.content.length) {
        aligned = false;
        break;
      }
    }
    if (aligned) {
      return lightTokens.map((tok, i) => [
        tok.content,
        tok.color ?? DEFAULT_LIGHT_FG,
        darkTokens[i]?.color ?? DEFAULT_DARK_FG
      ]);
    }
  }

  // General split-merge when themes split scopes differently
  const merged: HighlightToken[] = [];
  let li = 0;
  let di = 0;
  let lo = 0;
  let doff = 0;

  while (li < lightTokens.length && di < darkTokens.length) {
    const l = lightTokens[li]!;
    const d = darkTokens[di]!;
    const lRem = l.content.length - lo;
    const dRem = d.content.length - doff;
    const take = Math.min(lRem, dRem);
    if (take > 0) {
      merged.push([
        l.content.slice(lo, lo + take),
        l.color ?? DEFAULT_LIGHT_FG,
        d.color ?? DEFAULT_DARK_FG
      ]);
      lo += take;
      doff += take;
    }
    if (lo >= l.content.length) { li += 1; lo = 0; }
    if (doff >= d.content.length) { di += 1; doff = 0; }
  }
  return merged;
}

export function disposeHighlighter(): void {
  if (highlighterPromise) {
    void highlighterPromise.then((h) => h.dispose()).catch(() => {});
    highlighterPromise = null;
    loadedLangs.clear();
  }
}
