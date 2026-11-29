import type { AppEvent, GenerationEvent } from "@llm-chat/contracts";
import { apiBase, apiUrl, channelToken, ensureChannelReady } from "./server-channel";

export interface Subscription {
  close(): void;
}

interface StreamSource {
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

/**
 * Streams open only after the active channel proved its server identity; the
 * page origin opens synchronously. A mismatch never opens: HTTP requests
 * report it. Other failures go to `retry`.
 */
function whenChannelReady(open: () => void, retry: () => void): void {
  if (!apiBase()) { open(); return; }
  ensureChannelReady().then((matches) => { if (matches) open(); }, retry);
}

/**
 * Native EventSource cannot attach Authorization headers, so cross-site
 * channels with a bearer token read the SSE stream through fetch().
 */
function fetchEventSource(url: string, token: string, autoReconnect: boolean): StreamSource {
  let closed = false;
  let abort: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastEventId = "";
  const listeners = new Map<string, Array<(event: Event) => void>>();
  const source: StreamSource = {
    onopen: null,
    onerror: null,
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    close() {
      closed = true;
      clearTimeout(retryTimer);
      abort?.abort();
    }
  };
  const dispatch = (eventType: string, dataLines: string[], id: string) => {
    if (id) lastEventId = id;
    if (!dataLines.length || closed) return;
    const message = new MessageEvent(eventType || "message", { data: dataLines.join("\n") });
    for (const listener of listeners.get(eventType || "message") ?? []) listener(message);
  };
  const connect = async () => {
    if (closed) return;
    const controller = new AbortController();
    abort = controller;
    try {
      const response = await fetch(url, {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${token}`,
          ...(lastEventId ? { "last-event-id": lastEventId } : {})
        },
        credentials: "include",
        signal: controller.signal
      });
      if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
      if (closed) return;
      source.onopen?.(new Event("open"));
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventType = "";
      let dataLines: string[] = [];
      let eventId = "";
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) { dispatch(eventType, dataLines, eventId); eventType = ""; dataLines = []; eventId = ""; continue; }
          if (line.startsWith(":")) continue;
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          const raw = colon === -1 ? "" : line.slice(colon + 1);
          const val = raw.startsWith(" ") ? raw.slice(1) : raw;
          if (field === "event") eventType = val;
          else if (field === "data") dataLines.push(val);
          else if (field === "id") eventId = val;
        }
      }
      if (!closed) throw new Error("SSE stream closed");
    } catch {
      if (closed) return;
      source.onerror?.(new Event("error"));
      if (autoReconnect && !closed) retryTimer = setTimeout(() => { void connect(); }, 3_000);
    }
  };
  queueMicrotask(() => { void connect(); });
  return source;
}

function eventSource(path: string, autoReconnect: boolean): StreamSource {
  const token = channelToken();
  if (token) return fetchEventSource(apiUrl(path), token, autoReconnect);
  return apiBase() ? new EventSource(apiUrl(path), { withCredentials: true }) : new EventSource(path);
}

/**
 * Subscribes to a generation's SSE stream. The server sends a full snapshot
 * first, then deltas, and closes the stream when the generation reaches a
 * terminal state. Automatically reconnects while the generation is active.
 */
export function subscribeGeneration(
  generationId: string,
  onEvent: (event: GenerationEvent) => void,
  onDisconnect?: () => void
): Subscription {
  let closed = false;
  let source: StreamSource | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const reconnect = () => {
    onDisconnect?.();
    const delay = Math.min(8_000, 500 * 2 ** attempts);
    attempts += 1;
    reconnectTimer = setTimeout(connect, delay);
  };
  const connect = () => {
    if (!closed) whenChannelReady(open, () => { if (!closed) reconnect(); });
  };
  const open = () => {
    if (closed) return;
    const current = eventSource(`/api/generations/${generationId}/events`, false);
    source = current;
    let terminal = false;
    const types = ["snapshot", "block-delta", "block-append", "usage", "context", "tool-call", "vision-analysis", "status", "error"] as const;
    for (const type of types) {
      source.addEventListener(type, (raw) => {
        // Native connection errors have no data; only named SSE messages carry JSON.
        if (closed || source !== current || !(raw instanceof MessageEvent)) return;
        const event = JSON.parse((raw as MessageEvent).data as string) as GenerationEvent;
        const status = event.type === "status" ? event.status : event.type === "snapshot" ? event.generation.status : undefined;
        if (status && ["waiting-approval", "waiting-continue", "completed", "stopped", "failed", "interrupted"].includes(status)) {
          terminal = true;
        }
        onEvent(event);
      });
    }
    source.onopen = () => {
      if (closed || source !== current) return;
      attempts = 0;
    };
    source.onerror = () => {
      if (closed || source !== current) return;
      source?.close();
      source = null;
      if (closed || terminal) return;
      reconnect();
    };
  };
  connect();

  return {
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      source?.close();
      source = null;
    }
  };
}

/**
 * Subscribes to the app-wide event stream (background tasks, plugins, skills).
 * The native EventSource auto-reconnects and replays from the browser-managed
 * Last-Event-ID, preserving the server's event replay semantics; we never
 * close/recreate the source on transient errors.
 */
export function subscribeAppEvents(
  onEvent: (event: AppEvent) => void,
  onStateChange?: (connected: boolean) => void
): Subscription {
  let closed = false;
  let source: StreamSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const types = ["submission-accepted", "container-resource", "resync", "task", "task-output", "plugin", "skill", "resource-changed", "image-generation", "image-session-generation", "message-queue", "generation-state", "generation-snapshot"] as const;
  const open = () => {
    if (closed) return;
    const current = eventSource("/api/events", true);
    source = current;
    for (const type of types) {
      current.addEventListener(type, (raw) => {
        if (closed) return;
        const message = raw as MessageEvent;
        onEvent(JSON.parse(message.data as string) as AppEvent);
      });
    }
    current.onopen = () => { if (!closed) onStateChange?.(true); };
    current.onerror = () => {
      // The browser retries automatically with the last received event id.
      if (!closed) onStateChange?.(false);
    };
  };
  const connect = () => whenChannelReady(open, () => {
    if (closed) return;
    onStateChange?.(false);
    retryTimer = setTimeout(connect, 3_000);
  });
  connect();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(retryTimer);
      source?.close();
    }
  };
}
