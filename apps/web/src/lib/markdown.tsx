import { t, useLocale } from "./i18n";
import { OfflineAwareImage } from "../components/chat/atoms";
import { createContext, memo, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import type { WorkspaceFileScope } from "@llm-chat/contracts";
import { Streamdown, type Components, type StreamdownProps } from "streamdown";
import { cjk } from "@streamdown/cjk";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { harden } from "rehype-harden";
import rehypeKatex from "rehype-katex";
import "katex/dist/katex.min.css";
import "streamdown/styles.css";
import { RichPreview } from "../components/RichPreview";
import { splitRichContent } from "./rich-content";
import { MarkdownTable } from "../components/MarkdownTable";
import { previewRawUrl } from "./api";
import { openFilePreview, openWorkspaceFilePreview, usePreviewMediaUrl } from "./file-preview";
import { assetUrl } from "./server-channel";
import { openImagePreview } from "./image-preview";

export interface MarkdownWorkspaceContextValue {
  conversationId: string;
  scope: WorkspaceFileScope;
  filePath: string;
}

const MarkdownWorkspaceContext = createContext<MarkdownWorkspaceContextValue | null>(null);
export const MarkdownWorkspaceProvider = MarkdownWorkspaceContext.Provider;

const WORKSPACE_LINK_PREFIX = "/__workspace_file__/";
const WORKSPACE_IMAGE_PREFIX = "/__workspace_img__/";

function resolveRelativeWorkspaceHref(baseFilePath: string, rawHref: string): string | null {
  const cleaned = rawHref.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (!cleaned || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith("//") || cleaned.startsWith("/")) {
    return null;
  }
  const baseParts = baseFilePath.split("/").slice(0, -1);
  for (const segment of cleaned.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (baseParts.length === 0) return null;
      baseParts.pop();
    } else {
      baseParts.push(segment);
    }
  }
  return baseParts.length > 0 ? baseParts.join("/") : null;
}

function rehypeResolveWorkspaceLinks(wsContext: MarkdownWorkspaceContextValue) {
  return (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const current = node as { tagName?: string; properties?: Record<string, unknown>; children?: unknown[] };
      if (current.tagName === "a" && typeof current.properties?.href === "string") {
        const href = current.properties.href;
        if (!href.startsWith("#")) {
          const resolved = resolveRelativeWorkspaceHref(wsContext.filePath, href);
          if (resolved) {
            current.properties.href = `${WORKSPACE_LINK_PREFIX}${encodeURIComponent(resolved)}`;
          }
        }
      } else if (current.tagName === "img" && typeof current.properties?.src === "string") {
        const resolved = resolveRelativeWorkspaceHref(wsContext.filePath, current.properties.src);
        if (resolved) {
          current.properties.src = `${WORKSPACE_IMAGE_PREFIX}${encodeURIComponent(resolved)}`;
        }
      }
      current.children?.forEach(visit);
    };
    visit(tree);
  };
}

const INLINE_MATH = /\\\((.+?)\\\)/g;
const BLOCK_MATH = /\\\[(.+?)\\\]/gs;
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** Normalizes common model-produced LaTeX delimiters without touching code. */
export function normalizeMarkdown(value: string): string {
  const codeRanges: Array<[number, number]> = [];
  for (const match of value.matchAll(CODE)) {
    codeRanges.push([match.index, match.index + match[0].length]);
  }
  const insideCode = (offset: number) => codeRanges.some(([start, end]) => offset >= start && offset < end);
  return value
    .replace(INLINE_MATH, (source, body: string, offset: number) => insideCode(offset) ? source : `$${body}$`)
    .replace(BLOCK_MATH, (source, body: string, offset: number) => insideCode(offset) ? source : `$$${body}$$`);
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) {
    return textOf((node as { props: { children?: ReactNode } }).props.children);
  }
  return "";
}

function SafeLink({ href, children, ...props }: ComponentProps<"a">) {
  useLocale();
  const wsContext = useContext(MarkdownWorkspaceContext);
  const localMatch = href ? /^\/api\/files\/([0-9a-f-]{36})\?v=[a-f0-9]{64}$/i.exec(href) : null;
  const localFile = Boolean(localMatch);
  if (localMatch && href) {
    const label = textOf(children).trim() || "file";
    return (
      <a
        {...props}
        href={assetUrl(href)}
        target="_blank"
        rel="noopener noreferrer"
        title={label}
        download
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          openFilePreview([
            {
              source: { kind: "asset", assetId: localMatch[1]! },
              fileName: label,
              assetUrl: href
            }
          ]);
        }}
      >
        {children}
      </a>
    );
  }
  if (href && wsContext && !href.startsWith("#")) {
    const resolvedPath = href.startsWith(WORKSPACE_LINK_PREFIX)
      ? decodeURIComponent(href.slice(WORKSPACE_LINK_PREFIX.length))
      : resolveRelativeWorkspaceHref(wsContext.filePath, href);
    if (resolvedPath) {
      return (
        <button
          type="button"
          className="link-button"
          title={resolvedPath}
          onClick={() => openWorkspaceFilePreview(wsContext.conversationId, resolvedPath, { scope: wsContext.scope })}
        >
          {children}
        </button>
      );
    }
  }
  if (!href || (!localFile && !href.startsWith("http://") && !href.startsWith("https://") && !href.startsWith("mailto:"))) {
    return <span>{children}</span>;
  }
  return (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer" title={textOf(children)}>
      {children}
    </a>
  );
}

function imageSource(src: string | undefined, wsContext: MarkdownWorkspaceContextValue | null = null): string | null {
  if (!src) return null;
  if (/^\/api\/(?:images|files)\/[0-9a-f-]{36}\?v=[a-f0-9]{64}$/i.test(src)) return src;
  if (wsContext) {
    const rel = resolveRelativeWorkspaceHref(wsContext.filePath, src);
    if (rel) {
      return previewRawUrl({
        kind: "workspace",
        conversationId: wsContext.conversationId,
        scope: wsContext.scope,
        path: rel
      });
    }
  }
  try {
    const url = new URL(src);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `/api/image-proxy?url=${encodeURIComponent(url.toString())}`;
  } catch {
    return null;
  }
}

/** A download name for a markdown image that has no alt text. */
function imageFileName(src: string | undefined): string {
  try { return decodeURIComponent(new URL(src ?? "", location.href).pathname.split("/").pop() || "image"); } catch { return "image"; }
}

function WorkspaceMarkdownImage({
  wsContext,
  relativePath,
  alt,
  props
}: {
  wsContext: MarkdownWorkspaceContextValue;
  relativePath: string;
  alt: string;
  props: ComponentProps<"img">;
}) {
  const source = useMemo(
    () => ({
      kind: "workspace" as const,
      conversationId: wsContext.conversationId,
      scope: wsContext.scope,
      path: relativePath
    }),
    [wsContext.conversationId, wsContext.scope, relativePath]
  );
  const { url } = usePreviewMediaUrl(source);
  if (!url) return null;
  const fileName = alt || relativePath.split("/").pop() || "image";
  return (
    <button
      type="button"
      className="markdown-image-link"
      aria-label={t("ImagePreview.open", { value1: alt || t("ImagePreview.title") })}
      onClick={() => openImagePreview([{ url, fileName }])}
    >
      <img {...props} src={url} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
    </button>
  );
}

function SafeImage({ src, alt = "", ...props }: ComponentProps<"img">) {
  useLocale();
  const wsContext = useContext(MarkdownWorkspaceContext);
  if (wsContext && src?.startsWith(WORKSPACE_IMAGE_PREFIX)) {
    const relativePath = decodeURIComponent(src.slice(WORKSPACE_IMAGE_PREFIX.length));
    return <WorkspaceMarkdownImage wsContext={wsContext} relativePath={relativePath} alt={alt} props={props} />;
  }
  const safe = imageSource(src, wsContext);
  if (!safe) return alt ? <span className="image-unavailable">{t("markdown.image", { value1: (alt) })}</span> : null;
  return (
    <button type="button" className="markdown-image-link" aria-label={t("ImagePreview.open", { value1: alt || t("ImagePreview.title") })}
      onClick={() => openImagePreview([{ url: safe, fileName: alt || imageFileName(src) }])}>
      <OfflineAwareImage {...props} src={safe} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" />
    </button>
  );
}

const SAFE_TAGS = ["div", "span", "small", "details", "summary"];
type SanitizeSchema = NonNullable<Parameters<typeof rehypeSanitize>[0]>;

const safeHtmlSchema: SanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), ...SAFE_TAGS],
  attributes: {
    ...defaultSchema.attributes,
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "style"],
    div: [...(defaultSchema.attributes?.div ?? []), "dataLlmSection"],
    details: [...(defaultSchema.attributes?.details ?? []), "open"]
  }
};

const SAFE_STYLE_PROPERTIES = new Set([
  "color", "background-color", "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-color", "border-style", "border-width", "border-radius", "padding", "padding-top", "padding-right",
  "padding-bottom", "padding-left", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
  "font-family", "font-size", "font-weight", "font-style", "text-align", "text-decoration", "list-style-type"
]);

function safeStyleValue(property: string, value: string): boolean {
  if (!value || value.length > 120 || /url\s*\(|expression\s*\(|var\s*\(|javascript:|@import|[{}\\]/i.test(value)) return false;
  if (!/^[\w\s#(),.%'"+\-\/]+$/.test(value)) return false;
  if (property === "text-align") return ["left", "right", "center", "justify", "start", "end"].includes(value);
  if (property === "font-style") return ["normal", "italic", "oblique"].includes(value);
  if (property === "font-weight") return /^(normal|bold|[1-9]00)$/.test(value);
  if (property === "list-style-type") return /^(disc|circle|square|decimal|lower-alpha|upper-alpha|none)$/.test(value);
  if (property === "font-size") {
    const match = /^(\d+(?:\.\d+)?)(px|em|rem|%)$/.exec(value);
    if (!match) return false;
    const amount = Number(match[1]);
    return match[2] === "px" ? amount >= 10 && amount <= 32
      : match[2] === "%" ? amount >= 60 && amount <= 200
      : amount >= 0.6 && amount <= 2;
  }
  for (const match of value.matchAll(/(-?\d+(?:\.\d+)?)(px|em|rem|%)/g)) {
    const amount = Math.abs(Number(match[1]));
    if ((match[2] === "px" && amount > 64) || ((match[2] === "em" || match[2] === "rem") && amount > 4) ||
      (match[2] === "%" && amount > 100)) return false;
  }
  return true;
}

export function sanitizeInlineStyle(value: string): string {
  return value.split(";").flatMap((declaration) => {
    const separator = declaration.indexOf(":");
    if (separator < 1) return [];
    const property = declaration.slice(0, separator).trim().toLowerCase();
    const candidate = declaration.slice(separator + 1).trim();
    return SAFE_STYLE_PROPERTIES.has(property) && safeStyleValue(property, candidate)
      ? [`${property}: ${candidate}`]
      : [];
  }).join("; ");
}

function rehypeSafeInlineStyles() {
  return (tree: unknown) => {
    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      const current = node as { properties?: Record<string, unknown>; children?: unknown[] };
      if (current.properties && typeof current.properties.style === "string") {
        const style = sanitizeInlineStyle(current.properties.style);
        if (style) current.properties.style = style;
        else delete current.properties.style;
      }
      current.children?.forEach(visit);
    };
    visit(tree);
  };
}

const markdownComponents = {
  table: MarkdownTable,
  a: SafeLink,
  img: SafeImage
} as unknown as Components;

const inlineComponents: Components = {
  ...markdownComponents,
  p: "span", div: "span", h1: "span", h2: "span", h3: "span", h4: "span", h5: "span", h6: "span",
  pre: "span", blockquote: "span", ul: "span", ol: "span", li: "span", br: () => <span> </span>,
  img: ({ alt }) => <span>{alt}</span>, table: () => null, hr: () => null,
  details: "span", summary: "span"
};
const remarkPlugins = [remarkGfm, remarkMath];
const plugins = { cjk };
const blockControls = { code: true, mermaid: false, table: false };
const inlineControls = { code: false, mermaid: false, table: false };

/** Converts common Character Card wrappers into block elements before HTML parsing. */
export function normalizeRichHtmlTags(value: string): string {
  const transform = (source: string) => source
    .replace(/<\s*content\s*>/gi, '<div data-llm-section="content">')
    .replace(/<\s*\/\s*content\s*>/gi, "</div>")
    .replace(/<\s*statusblock\s*>/gi, '<div data-llm-section="status">')
    .replace(/<\s*\/\s*statusblock\s*>/gi, "</div>");
  let result = "";
  let cursor = 0;
  for (const match of value.matchAll(CODE)) {
    result += transform(value.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return result + transform(value.slice(cursor));
}

const richHtmlPlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
  rehypeRaw,
  rehypeSafeInlineStyles,
  [rehypeSanitize, safeHtmlSchema],
  [harden, {
    allowedImagePrefixes: ["*"],
    allowedLinkPrefixes: ["*"],
    allowedProtocols: ["http", "https", "mailto"],
    allowDataImages: false
  }],
  [rehypeKatex, { strict: false, trust: false }]
];

/** Streaming-safe GFM, math, highlighted code, and sanitized model-authored HTML. */
const MarkdownChunk = memo(function MarkdownChunk({ text, streaming = false, inline = false }: { text: string; streaming?: boolean; inline?: boolean }) {
  useLocale();
  const wsContext = useContext(MarkdownWorkspaceContext);
  const content = useMemo(() => normalizeRichHtmlTags(normalizeMarkdown(text)), [text]);
  const rehypePlugins = useMemo<NonNullable<StreamdownProps["rehypePlugins"]>>(() => {
    if (!wsContext) return richHtmlPlugins;
    return [
      rehypeRaw,
      rehypeSafeInlineStyles,
      [rehypeSanitize, safeHtmlSchema],
      () => rehypeResolveWorkspaceLinks(wsContext),
      [harden, {
        allowedImagePrefixes: ["*"],
        allowedLinkPrefixes: ["*"],
        allowedProtocols: ["http", "https", "mailto"],
        allowDataImages: false
      }],
      [rehypeKatex, { strict: false, trust: false }]
    ];
  }, [wsContext]);
  return (
    <div className={`markdown${inline ? " markdown-inline" : ""}`} data-streaming={streaming || undefined}>
      <Streamdown
        translations={{ close: t("markdownControls.close"), copied: t("markdownControls.copied"), copyCode: t("markdownControls.copyCode"), copyLink: t("markdownControls.copyLink"), copyTable: t("markdownControls.copyTable"), copyTableAsCsv: t("markdownControls.copyTableAsCsv"), copyTableAsMarkdown: t("markdownControls.copyTableAsMarkdown"), copyTableAsTsv: t("markdownControls.copyTableAsTsv"), downloadDiagram: t("markdownControls.downloadDiagram"), downloadDiagramAsMmd: t("markdownControls.downloadDiagramAsMmd"), downloadDiagramAsPng: t("markdownControls.downloadDiagramAsPng"), downloadDiagramAsSvg: t("markdownControls.downloadDiagramAsSvg"), downloadFile: t("markdownControls.downloadFile"), downloadImage: t("markdownControls.downloadImage"), downloadTable: t("markdownControls.downloadTable"), downloadTableAsCsv: t("markdownControls.downloadTableAsCsv"), downloadTableAsMarkdown: t("markdownControls.downloadTableAsMarkdown"), exitFullscreen: t("markdownControls.exitFullscreen"), externalLinkWarning: t("markdownControls.externalLinkWarning"), imageNotAvailable: t("markdownControls.imageNotAvailable"), mermaidFormatMmd: t("markdownControls.mermaidFormatMmd"), mermaidFormatPng: t("markdownControls.mermaidFormatPng"), mermaidFormatSvg: t("markdownControls.mermaidFormatSvg"), openExternalLink: t("markdownControls.openExternalLink"), openLink: t("markdownControls.openLink"), resetView: t("markdownControls.resetView"), tableFormatCsv: t("markdownControls.tableFormatCsv"), tableFormatMarkdown: t("markdownControls.tableFormatMarkdown"), tableFormatTsv: t("markdownControls.tableFormatTsv"), viewFullscreen: t("markdownControls.viewFullscreen"), zoomIn: t("markdownControls.zoomIn"), zoomOut: t("markdownControls.zoomOut") }}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        plugins={plugins}
        controls={inline ? inlineControls : blockControls}
        isAnimating={streaming}
        normalizeHtmlIndentation
        components={inline ? inlineComponents : markdownComponents}
      >
        {content}
      </Streamdown>
    </div>
  );
});

export const Markdown = memo(function Markdown({ text, streaming = false, inline = false }: { text: string; streaming?: boolean; inline?: boolean }) {
  useLocale();
  const parts = useMemo(() => inline ? [{ start: 0, source: text, kind: "markdown" as const }] : splitRichContent(text, streaming), [text, streaming, inline]);
  return <>{parts.map((part) => part.kind === "markdown"
    ? <MarkdownChunk key={part.start} text={part.source} streaming={streaming} inline={inline} />
    : <RichPreview key={part.start} part={part} />)}</>;
});
