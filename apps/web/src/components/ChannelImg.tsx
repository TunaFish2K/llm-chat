import { useEffect, useState, type ComponentProps } from "react";
import { apiCredentials, assetUrl, channelToken } from "../lib/server-channel";

const MAX_BLOB_CACHE = 200;
const blobCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | undefined>>();

function rememberBlob(key: string, objectUrl: string): void {
  if (blobCache.has(key)) return;
  if (blobCache.size >= MAX_BLOB_CACHE) {
    const oldest = blobCache.keys().next().value;
    if (oldest !== undefined) {
      const previous = blobCache.get(oldest);
      blobCache.delete(oldest);
      if (previous) URL.revokeObjectURL(previous);
    }
  }
  blobCache.set(key, objectUrl);
}

function loadBlobUrl(resolved: string, token: string): Promise<string | undefined> {
  const key = `${token}\0${resolved}`;
  const cached = blobCache.get(key);
  if (cached) return Promise.resolve(cached);
  let pending = inflight.get(key);
  if (!pending) {
    pending = fetch(resolved, { credentials: apiCredentials(), headers: { authorization: `Bearer ${token}` } })
      .then((response) => (response.ok ? response.blob() : undefined))
      .then((blob) => {
        if (!blob) return undefined;
        const objectUrl = URL.createObjectURL(blob);
        rememberBlob(key, objectUrl);
        return objectUrl;
      })
      .catch(() => undefined)
      .finally(() => { inflight.delete(key); });
    inflight.set(key, pending);
  }
  return pending;
}

/**
 * Resolves a server asset URL for <img>/<image> elements. Same-origin and
 * same-site channels return the direct URL synchronously; cross-site channels
 * authenticated by bearer token fetch the asset and expose an object URL.
 */
export function useChannelAssetUrl(url: string | undefined): string | undefined {
  const resolved = assetUrl(url);
  const token = url?.startsWith("/api/") ? channelToken() : null;
  const cacheKey = token && resolved ? `${token}\0${resolved}` : null;
  const cached = cacheKey ? blobCache.get(cacheKey) : undefined;
  const [blobUrl, setBlobUrl] = useState<string | undefined>(cached);

  useEffect(() => {
    if (!token || !resolved) { setBlobUrl(undefined); return; }
    const hit = blobCache.get(`${token}\0${resolved}`);
    if (hit) { setBlobUrl(hit); return; }
    let active = true;
    setBlobUrl(undefined);
    void loadBlobUrl(resolved, token).then((next) => { if (active) setBlobUrl(next); });
    return () => { active = false; };
  }, [resolved, token]);

  return token ? (cached ?? blobUrl) : resolved;
}

export function ChannelImg({ src, ...props }: ComponentProps<"img">) {
  const resolved = useChannelAssetUrl(src);
  return <img {...props} src={resolved} />;
}
