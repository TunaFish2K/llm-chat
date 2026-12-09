import { useEffect, useState } from "react";
import type { FileAssetDto, FilePreviewKind, FilePreviewSource, WorkspaceFileScope } from "@llm-chat/contracts";
import { endpoints, previewRawUrl } from "./api";
import { assetUrl, channelToken } from "./server-channel";
import { createStore } from "./store";

export interface FilePreviewItem {
  source: FilePreviewSource;
  fileName: string;
  mimeType?: string;
  byteSize?: number;
  previewKind?: FilePreviewKind | null;
  /** Optional 1-based line number to jump to when opening code/text. */
  line?: number;
  /** Original asset URL when opened from a chat FileAssetDto. */
  assetUrl?: string;
}

export interface FilePreviewState {
  open: boolean;
  fullscreen: boolean;
  items: FilePreviewItem[];
  index: number;
  /** Navigation stack when drilling into ZIP entries. */
  zipStack: FilePreviewItem[];
  revision: number;
}

const INITIAL_STATE: FilePreviewState = {
  open: false,
  fullscreen: false,
  items: [],
  index: 0,
  zipStack: [],
  revision: 0
};

export const filePreviewStore = createStore<FilePreviewState>(INITIAL_STATE);

export function activePreviewItem(state: FilePreviewState): FilePreviewItem | null {
  if (!state.open) return null;
  if (state.zipStack.length > 0) return state.zipStack[state.zipStack.length - 1] ?? null;
  return state.items[state.index] ?? null;
}

export function openFilePreview(
  items: FilePreviewItem[],
  index = 0,
  options: { fullscreen?: boolean } = {}
): void {
  if (!items.length) return;
  const clamped = Math.min(Math.max(index, 0), items.length - 1);
  const current = filePreviewStore.get();
  filePreviewStore.set({
    open: true,
    fullscreen: options.fullscreen ?? current.fullscreen,
    items,
    index: clamped,
    zipStack: [],
    revision: current.revision + 1
  });
}

export function openAssetFilePreview(
  asset: Pick<FileAssetDto, "id" | "fileName" | "mimeType" | "byteSize" | "url">,
  siblings?: Array<Pick<FileAssetDto, "id" | "fileName" | "mimeType" | "byteSize" | "url">>,
  options: { fullscreen?: boolean } = {}
): void {
  const list = siblings && siblings.length > 0 ? siblings : [asset];
  const items: FilePreviewItem[] = list.map((item) => ({
    source: { kind: "asset", assetId: item.id },
    fileName: item.fileName,
    mimeType: item.mimeType,
    byteSize: item.byteSize,
    assetUrl: item.url
  }));
  const idx = Math.max(0, list.findIndex((item) => item.id === asset.id));
  openFilePreview(items, idx, options);
}

export function openWorkspaceFilePreview(
  conversationId: string,
  path: string,
  options: {
    scope?: WorkspaceFileScope;
    line?: number;
    siblings?: Array<{ path: string; name: string; size?: number; previewKind?: FilePreviewKind | null }>;
    fullscreen?: boolean;
  } = {}
): void {
  const scope = options.scope ?? "project";
  const name = path.split("/").pop() || path;
  const siblings = options.siblings && options.siblings.length > 0
    ? options.siblings
    : [{ path, name }];
  const items: FilePreviewItem[] = siblings.map((entry) => ({
    source: { kind: "workspace", conversationId, path: entry.path, scope },
    fileName: entry.name,
    ...(entry.size !== undefined ? { byteSize: entry.size } : {}),
    ...(entry.previewKind !== undefined ? { previewKind: entry.previewKind } : {}),
    ...(entry.path === path && options.line ? { line: options.line } : {})
  }));
  const idx = Math.max(0, siblings.findIndex((entry) => entry.path === path));
  openFilePreview(items, idx, options);
}

export function openZipEntryPreview(entryPath: string, entryName: string, size?: number, previewKind?: FilePreviewKind | null): void {
  const state = filePreviewStore.get();
  const base = state.items[state.index];
  if (!base) return;
  const nextItem: FilePreviewItem = {
    source: { ...base.source, zipEntry: entryPath },
    fileName: entryName,
    ...(size !== undefined ? { byteSize: size } : {}),
    ...(previewKind !== undefined ? { previewKind } : {})
  };
  filePreviewStore.set({
    zipStack: [nextItem],
    revision: state.revision + 1
  });
}

export function popZipEntryPreview(): void {
  const state = filePreviewStore.get();
  if (state.zipStack.length === 0) return;
  filePreviewStore.set({
    zipStack: [],
    revision: state.revision + 1
  });
}

export function stepFilePreview(delta: number): void {
  const state = filePreviewStore.get();
  if (state.items.length <= 1) return;
  const nextIndex = (state.index + delta + state.items.length) % state.items.length;
  filePreviewStore.set({
    index: nextIndex,
    zipStack: [],
    revision: state.revision + 1
  });
}

export function setFilePreviewFullscreen(fullscreen: boolean): void {
  filePreviewStore.set({ fullscreen });
}

export function closeFilePreview(): void {
  filePreviewStore.set({ open: false, fullscreen: false, zipStack: [] });
}

export function resetFilePreviewOnRouteChange(conversationId: string | null): void {
  const state = filePreviewStore.get();
  if (!state.open) return;
  const active = activePreviewItem(state);
  if (active?.source.kind === "workspace" && active.source.conversationId !== conversationId) {
    closeFilePreview();
  }
}

export function filePreviewSourceKey(source: FilePreviewSource): string {
  const zip = source.zipEntry ? `::${source.zipEntry}` : "";
  if (source.kind === "asset") return `asset:${source.assetId}${zip}`;
  return `ws:${source.conversationId}:${source.scope}:${source.path}${zip}`;
}

/**
 * Resolves a streamable media URL (<video>/<audio>) that supports HTTP Range 206.
 * Same-origin/same-site channels use session cookies directly; cross-site Bearer
 * channels mint a short-lived single-file ticket so native media Range requests work.
 */
export function usePreviewMediaUrl(
  source: FilePreviewSource | null,
  options: { transcodeImage?: boolean } = {}
): { url: string | null; loading: boolean; error: string | null } {
  const token = channelToken();
  const key = source ? filePreviewSourceKey(source) : "";
  const directUrl = source ? assetUrl(previewRawUrl(source, options)) : null;
  const [ticketUrl, setTicketUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(source && token));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!source) {
      setTicketUrl(null);
      setLoading(false);
      setError(null);
      return;
    }
    if (!token) {
      setTicketUrl(null);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void endpoints
      .createMediaTicket(source, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setTicketUrl(assetUrl(previewRawUrl(source, { ...options, ticket: res.ticket })));
          setLoading(false);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [key, token, options.transcodeImage]);

  return {
    url: token ? ticketUrl : directUrl,
    loading,
    error
  };
}
