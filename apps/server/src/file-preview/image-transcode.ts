import sharp from "sharp";
import type { EmbeddedPreviewImage, PreviewAssetCache } from "./cache";

const MAX_INPUT_PIXELS = 40_000_000;
const MAX_TRANSCODE_EDGE = 4096;

export async function inspectImageDimensions(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (meta.width && meta.height) {
      return { width: meta.width, height: meta.height };
    }
    return null;
  } catch {
    return null;
  }
}

export async function transcodeImageForPreview(
  bytes: Uint8Array,
  cacheKey: string,
  cache: PreviewAssetCache
): Promise<EmbeddedPreviewImage> {
  const hit = cache.transcodedImages.get(cacheKey);
  if (hit) return hit;

  const out = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
    .rotate()
    .resize({ width: MAX_TRANSCODE_EDGE, height: MAX_TRANSCODE_EDGE, fit: "inside", withoutEnlargement: true })
    .webp({ quality: 90 })
    .toBuffer();

  const result: EmbeddedPreviewImage = {
    bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength),
    mimeType: "image/webp"
  };
  cache.transcodedImages.set(cacheKey, result, result.bytes.byteLength);
  return result;
}
