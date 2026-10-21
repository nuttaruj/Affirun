import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchLike } from "../openrouter/http.js";
import { mimeFromMagic } from "../openrouter/video.js";
import type { Product } from "./shopee.js";

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_SAMPLES_DIR = join(fileURLToPath(new URL("../..", import.meta.url)), "samples");

export interface ExportOptions {
  samplesDir?: string;
  fetchImpl?: FetchLike;
  force?: boolean;
  timeoutMs?: number;
}

export interface ExportResult {
  dir: string;
  images: string[];
  /** Image URLs that were refused or failed, with the reason. */
  skipped: string[];
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** The target folder already exists; the caller maps this to 409 without parsing a message. */
export class ExportExistsError extends Error {
  readonly code = "EXPORT_EXISTS";
  constructor(dir: string) {
    super(`${dir} already exists; not overwriting (use --force)`);
  }
}

export const slugFor = (p: Pick<Product, "itemId">) => {
  if (!/^\d+$/.test(p.itemId)) throw new Error("itemId must be digits only");
  return `shopee-${p.itemId}`;
};

export function isAllowedImageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.port === "" && !u.username && !u.password && u.hostname.endsWith(".susercontent.com");
  } catch {
    return false;
  }
}

async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new Error(`image larger than ${max} bytes`);
  if (!res.body) throw new Error("empty response body");
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`image larger than ${max} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/** Summarises only the fields the product has; nothing is invented. */
export function detailsOf(p: Product): string {
  const parts: string[] = [];
  if (p.shopName) parts.push(`ร้าน ${p.shopName}`);
  if (p.priceBeforeTHB !== null && p.priceTHB !== null && p.priceBeforeTHB > p.priceTHB) parts.push(`ราคาเดิม ฿${p.priceBeforeTHB}`);
  if (p.rating !== null) parts.push(`คะแนน ${p.rating} (${p.ratingCount ?? 0} รีวิว)`);
  if (p.sold !== null) parts.push(`ขายแล้ว ${p.sold} ชิ้น`);
  return parts.join(" · ");
}

export async function exportProduct(p: Product, opts: ExportOptions = {}): Promise<ExportResult> {
  const samplesDir = opts.samplesDir ?? DEFAULT_SAMPLES_DIR;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const dir = join(samplesDir, slugFor(p));
  if (existsSync(dir) && !opts.force) throw new ExportExistsError(dir);

  await mkdir(samplesDir, { recursive: true });
  const stage = await mkdtemp(join(samplesDir, `.${slugFor(p)}-`));
  try {
    const images: string[] = [];
    const skipped: string[] = [];
    for (const url of p.images) {
      if (images.length >= MAX_IMAGES) break;
      if (!isAllowedImageUrl(url)) {
        skipped.push(`${url}: host not allowed`);
        continue;
      }
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await readCapped(res, MAX_IMAGE_BYTES);
        const name = `${images.length + 1}.${EXT[mimeFromMagic(buf)]}`;
        await writeFile(join(stage, name), buf);
        images.push(name);
      } catch (e) {
        skipped.push(`${url}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!images.length) throw new Error(`no usable image for ${p.id}${skipped.length ? ` (${skipped.join("; ")})` : ""}`);

    const product = {
      title: p.title,
      price: p.priceTHB ?? "",
      details: detailsOf(p),
      sourceUrl: p.productUrl,
      affiliateLink: p.affiliateLink,
      productId: p.id,
    };
    await writeFile(join(stage, "product.json"), JSON.stringify(product, null, 2) + "\n");
    // --force: move the old folder aside first so a failed write never loses it.
    const aside = opts.force && existsSync(dir) ? `${dir}.old-${process.pid}-${randomBytes(4).toString("hex")}` : null;
    if (aside) await rename(dir, aside);
    try {
      await rename(stage, dir);
    } catch (e) {
      if (aside) await rename(aside, dir).catch(() => undefined);
      // Two exports racing for the same folder: the loser sees a non-empty target.
      if (["EEXIST", "ENOTEMPTY"].includes((e as NodeJS.ErrnoException).code ?? "")) throw new ExportExistsError(dir);
      throw e;
    }
    if (aside) await rm(aside, { recursive: true, force: true });
    return { dir, images, skipped };
  } catch (e) {
    await rm(stage, { recursive: true, force: true });
    throw e;
  }
}
