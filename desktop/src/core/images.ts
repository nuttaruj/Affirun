import type { InlineImage } from "./gemini/chat";
import { getBytes, type FetchLike } from "./http/core";
import { isShopeeImageUrl } from "./research/shopee";

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 20_000;

export class ImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageError";
  }
}

/** Where a clip gets its product pictures: up to 4 usable images, or a thrown ImageError. */
export type ImageSource = (urls: string[]) => Promise<InlineImage[]>;

export const NO_IMAGE_TEXT = "ไม่มีรูปสินค้าให้ใช้";

/** Used when no source is wired: the clip stops before any paid request. */
export const noImages: ImageSource = async () => {
  throw new ImageError(NO_IMAGE_TEXT);
};

function sniff(b: Uint8Array): string | null {
  const at = (i: number, s: string) => [...s].every((c, j) => b[i + j] === c.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  return null;
}

/**
 * One product image: https *.susercontent.com only (the picture CDN, never an API or affiliate host), GET, no redirects, no cookies,
 * no key, <=10MB, mime from the magic bytes (never from the server header).
 */
export async function fetchImage(url: string, fetchImpl?: FetchLike, timeoutMs = IMAGE_TIMEOUT_MS): Promise<InlineImage> {
  if (!isShopeeImageUrl(url)) throw new ImageError("image host not allowed");
  let bytes: Uint8Array;
  try {
    bytes = await getBytes(url, { maxBytes: MAX_IMAGE_BYTES, timeoutMs, fetchImpl });
  } catch (e) {
    throw new ImageError(e instanceof Error && e.message === "too large" ? "image too large" : "image download failed");
  }
  const mimeType = sniff(bytes);
  if (!mimeType) throw new ImageError("not a jpeg/png/webp image");
  return { mimeType, data: Buffer.from(bytes).toString("base64") };
}

/** The app image source: a disallowed or broken URL is skipped; none usable -> ImageError. */
export function createImageSource(fetchImpl?: FetchLike): ImageSource {
  return async (urls) => {
    const out: InlineImage[] = [];
    for (const u of urls.slice(0, MAX_IMAGES)) {
      try {
        out.push(await fetchImage(u, fetchImpl));
      } catch {
        /* skipped */
      }
    }
    if (!out.length) throw new ImageError("no usable product image (https *.susercontent.com, jpeg/png/webp, <=10MB)");
    return out;
  };
}
