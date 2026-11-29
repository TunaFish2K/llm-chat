import { t, useLocale } from "../lib/i18n";
import { memo, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { useBackLayer } from "../lib/mobile-navigation";
import { toastError } from "../lib/app-state";
import type { RichPart } from "../lib/rich-content";

export const RichPreview = memo(function RichPreview({ part }: { part: RichPart }) {
  useLocale();
  const frame = useRef<HTMLIFrameElement>(null);
  const initializedFrame = useRef<HTMLIFrameElement | null>(null);
  const channel = useRef<MessageChannel | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revision, setRevision] = useState(0);
  const [height, setHeight] = useState(180);
  const [ready, setReady] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (ready) { setLoadFailed(false); return; }
    const timer = setTimeout(() => setLoadFailed(true), 10_000);
    return () => clearTimeout(timer);
  }, [ready, revision]);
  useBackLayer(expanded, () => setExpanded(false), 30);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setExpanded(false); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);
  useEffect(() => () => {
    channel.current?.port1.close(); channel.current?.port2.close();
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);
  const title = part.kind === "svg" ? t("RichPreview.svg_preview") : t("RichPreview.html_preview");
  const initialize = () => {
    if (!frame.current || initializedFrame.current === frame.current) return;
    initializedFrame.current = frame.current;
    channel.current?.port1.close(); channel.current?.port2.close();
    const next = new MessageChannel(); channel.current = next;
    next.port1.onmessage = (event) => {
      if (event.data?.type === "ready") setReady(true);
      if (event.data?.type === "height" && Number.isFinite(event.data.height)) setHeight(Math.max(64, Math.min(720, event.data.height + 16)));
    };
    const content = part.source;
    const defaults = '<meta name="viewport" content="width=device-width,initial-scale=1"><style>html{color-scheme:light}body{margin:8px;font-family:system-ui,"Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif}img,svg,canvas{max-width:100%}svg{height:auto}</style>';
    const html = /<head\b[^>]*>/i.test(content) ? content.replace(/<head\b[^>]*>/i, (head) => head + defaults)
      : /<html\b[^>]*>/i.test(content) ? content.replace(/<html\b[^>]*>/i, (root) => root + '<head>' + defaults + '</head>')
      : '<!doctype html><html><head><meta charset="utf-8">' + defaults + '</head><body>' + content + '</body></html>';
    frame.current?.contentWindow?.postMessage({ type: "llm-chat:render", html }, "*", [next.port2]);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(part.source);
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      toastError(error);
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([part.source], { type: part.kind === "svg" ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8" }));
    const link = document.createElement("a"); link.href = url; link.download = `preview.${part.kind === "svg" ? "svg" : "html"}`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <>
    {expanded ? <div className="rich-preview-backdrop" onClick={() => setExpanded(false)} aria-hidden="true" /> : null}
    <section className="rich-preview" data-expanded={expanded || undefined} aria-label={title}>
      <div className="rich-preview-toolbar">
        <span>{title}</span>
        <button type="button" aria-expanded={sourceOpen} onClick={() => setSourceOpen(!sourceOpen)}>{sourceOpen ? t("RichPreview.hide_source") : t("RichPreview.view_source")}</button>
        <button type="button" onClick={() => void copy()}>
          {copied ? <><Check size={13} aria-hidden="true" />{t("MessageStream.copied_status")}</> : t("RichPreview.copy")}
        </button>
        <button type="button" onClick={download}>{t("RichPreview.download")}</button>
        <button type="button" onClick={() => { setReady(false); setLoadFailed(false); setRevision((value) => value + 1); }}>{t("RichPreview.run_again")}</button>
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t("RichPreview.collapse") : t("RichPreview.expand")}</button>
      </div>
      <iframe key={`${part.source}:${revision}`} ref={frame} title={title} src="/render-frame.html" sandbox="allow-scripts allow-same-origin" referrerPolicy="no-referrer" onLoad={initialize} style={expanded ? undefined : { height }} />
      {!ready ? <span className="hint rich-preview-status">{loadFailed ? t("RichPreview.preview_could_not_load_run_it_again_or_view_the") : t("RichPreview.loading_preview")}</span> : null}
      {sourceOpen ? <pre className="rich-preview-source"><code>{part.source}</code></pre> : null}
    </section>
  </>;
});
