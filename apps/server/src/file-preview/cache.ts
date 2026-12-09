import { createHash } from "node:crypto";

interface CacheEntry<T> {
  value: T;
  bytes: number;
}

/**
 * Bounded in-memory LRU cache keyed by immutable asset SHA-256 or workspace
 * file revision. Keeps preview parsing snappy without leaking heap.
 */
export class ByteLruCache<T = unknown> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private totalBytes = 0;

  constructor(private readonly maxBytes: number, private readonly maxItems = 512) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Refresh recency
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, bytes: number): void {
    const size = Math.max(64, bytes);
    if (size > this.maxBytes) return;
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxItems || this.totalBytes + size > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.entries.delete(oldestKey);
    }
    this.entries.set(key, { value, bytes: size });
    this.totalBytes += size;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

export interface EmbeddedPreviewImage {
  bytes: Uint8Array;
  mimeType: string;
}

/**
 * Stores images extracted from DOCX/PPTX documents keyed by deterministic
 * hash of (sourceRevision + internal path) so clients fetch them cleanly
 * via /api/preview/embedded/:key without bloating JSON payloads.
 */
export class PreviewAssetCache {
  readonly parsed = new ByteLruCache<unknown>(96 * 1024 * 1024, 256);
  readonly embeddedImages = new ByteLruCache<EmbeddedPreviewImage>(48 * 1024 * 1024, 512);
  readonly transcodedImages = new ByteLruCache<EmbeddedPreviewImage>(48 * 1024 * 1024, 128);

  putEmbeddedImage(namespace: string, bytes: Uint8Array, mimeType: string): string {
    const key = createHash("sha256").update(namespace).update(bytes).digest("hex").slice(0, 32);
    this.embeddedImages.set(key, { bytes, mimeType }, bytes.byteLength);
    return key;
  }

  getEmbeddedImage(key: string): EmbeddedPreviewImage | undefined {
    return this.embeddedImages.get(key);
  }

  clear(): void {
    this.parsed.clear();
    this.embeddedImages.clear();
    this.transcodedImages.clear();
  }
}
