import { afterEach, expect, it, vi } from "vitest";
import { httpRequest, requestBudget, uploadFileHttp } from "./http-client";
import { saveRequestRetries } from "./request-preferences";
import { channelToken, SERVER_CHANNELS_KEY, setChannelToken } from "./server-channel";

afterEach(() => vi.useRealTimers());

it.each(["headers", "body"])("bounds a hung %s phase with the caller's deadline", async phase => {
  const controller = new AbortController();
  vi.stubGlobal("fetch", vi.fn(() => phase === "headers" ? new Promise(() => {}) : Promise.resolve({ status: 200, ok: true, headers: new Headers(), text: () => new Promise(() => {}) })));
  const result = httpRequest("POST", "/api/test", {}, controller.signal);
  const check = expect(result).rejects.toMatchObject({ code: "request_timeout", status: 0 });
  await Promise.resolve(); controller.abort(new DOMException("deadline", "TimeoutError"));
  await check;
});

it("reports a lost response body as a network error", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ status: 200, ok: true, headers: new Headers(), text: async () => { throw new TypeError("connection lost"); } })));
  await expect(httpRequest("POST", "/api/test", {}, new AbortController().signal)).rejects.toMatchObject({ code: "network_error" });
});

function useChannel(boundServerId: string | null) {
  localStorage.setItem(SERVER_CHANNELS_KEY, JSON.stringify({ channels: [CHANNEL], active: CHANNEL, boundServerId }));
  window.dispatchEvent(new StorageEvent("storage", { key: SERVER_CHANNELS_KEY }));
}
const CHANNEL = "http://localhost:4000";
const identified = (id: string, body: unknown = {}) => Response.json(body, { headers: { "x-llm-chat-server-id": id } });

it("sends requests and uploads through the active channel with its own credentials", async () => {
  useChannel("server");
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("/api/identity") ? Response.json({ id: "server" }) : identified("server", { ok: true }));
  vi.stubGlobal("fetch", fetcher);
  await expect(httpRequest("GET", "/api/settings", undefined, new AbortController().signal)).resolves.toMatchObject({ data: { ok: true } });
  await uploadFileHttp(new File(["x"], "x.txt"));
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.credentials])).toEqual([
    [`${CHANNEL}/api/identity`, "include"], [`${CHANNEL}/api/settings`, "include"], [`${CHANNEL}/api/files`, "include"]
  ]);
});

it("attaches the active channel bearer token and clears it on authentication_required", async () => {
  useChannel("server");
  setChannelToken("cross-site-tok", CHANNEL);
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/api/identity")) return Response.json({ id: "server" });
    if (url.endsWith("/api/settings")) return identified("server", { ok: true });
    return new Response(JSON.stringify({ error: { code: "authentication_required", message: "auth" } }), {
      status: 401, headers: { "x-llm-chat-server-id": "server" }
    });
  });
  vi.stubGlobal("fetch", fetcher);
  await expect(httpRequest("GET", "/api/settings", undefined, new AbortController().signal)).resolves.toMatchObject({ data: { ok: true } });
  expect((fetcher.mock.calls[1]![1] as RequestInit).headers).toMatchObject({ authorization: "Bearer cross-site-tok" });
  await expect(httpRequest("GET", "/api/bootstrap", undefined, new AbortController().signal)).rejects.toMatchObject({ status: 401, code: "authentication_required" });
  expect(channelToken(CHANNEL)).toBeNull();
});

it("refuses a channel or response that reports another server without retrying", async () => {
  saveRequestRetries(2);
  useChannel("server");
  const fetcher = vi.fn(async (_url: string) => Response.json({ id: "other" }));
  vi.stubGlobal("fetch", fetcher);
  await expect(httpRequest("GET", "/api/settings", undefined, new AbortController().signal)).rejects.toMatchObject({ status: 409, code: "server_channel_mismatch" });
  await expect(uploadFileHttp(new File(["x"], "x.txt"))).rejects.toMatchObject({ code: "server_channel_mismatch" });
  // The identity check runs once per page; a mismatch sends nothing else.
  expect(fetcher).toHaveBeenCalledOnce();

  useChannel("server");
  fetcher.mockImplementation(async (url: string) => url.endsWith("/api/identity") ? Response.json({ id: "server" }) : identified("other"));
  await expect(httpRequest("POST", "/api/conversations", {}, new AbortController().signal)).rejects.toMatchObject({ code: "server_channel_mismatch" });
});

it("reports an unreachable channel as a retryable network error", async () => {
  useChannel("server");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("offline"); }));
  await expect(httpRequest("GET", "/api/settings", undefined, new AbortController().signal)).rejects.toMatchObject({ status: 0, code: "network_error" });
});

it("supports custom per-request timeouts and long raw file uploads", async () => {
  expect(requestBudget("GET", 0)).toBe(31_000);
  expect(requestBudget("POST", 0)).toBe(61_000);
  expect(requestBudget("POST", 0, 600_000)).toBe(601_000);

  vi.useFakeTimers();
  let resolveSlow!: (value: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolveSlow = resolve; })));
  const slow = httpRequest("POST", "/api/conversations/c/context/compact", {}, new AbortController().signal, { timeoutMs: 120_000, retries: 0 });
  await vi.advanceTimersByTimeAsync(90_000);
  resolveSlow(Response.json({ ok: true }));
  await expect(slow).resolves.toMatchObject({ data: { ok: true } });

  let resolveUpload!: (value: Response) => void;
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { resolveUpload = resolve; })));
  const upload = uploadFileHttp(new File(["img"], "large.png", { type: "image/png" }));
  await vi.advanceTimersByTimeAsync(120_000);
  resolveUpload(Response.json({ id: "asset-1" }));
  await expect(upload).resolves.toMatchObject({ id: "asset-1" });
});
