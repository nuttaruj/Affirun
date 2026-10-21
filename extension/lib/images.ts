import type { InlineImage } from "./gemini/chat";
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

function sniff(b: Uint8Array): string | null {
  const at = (i: number, s: string) => [...s].every((c, j) => b[i + j] === c.charCodeAt(0));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  return null;
}

export function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** One product image: https *.susercontent.com only, no redirects, <=10MB, mime from magic bytes (never from the server's header). */
export async function fetchImage(url: string, fetchImpl: typeof fetch = (...a) => fetch(...a), timeoutMs = IMAGE_TIMEOUT_MS): Promise<InlineImage> {
  if (!isShopeeImageUrl(url)) throw new ImageError("image host not allowed");
  const res = await fetchImpl(url, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new ImageError(`image HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw new ImageError("image too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageError("image too large");
  const mimeType = sniff(bytes);
  if (!mimeType) throw new ImageError("not a jpeg/png/webp image");
  return { mimeType, data: bytesToBase64(bytes) };
}

/** Up to 4 usable images; a disallowed or broken URL is skipped. None usable -> ImageError. */
export async function fetchProductImages(urls: string[], fetchImpl?: typeof fetch): Promise<InlineImage[]> {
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
}
