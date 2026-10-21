import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { writeAtomic } from "../pipeline/job.js";
import type { Product } from "./shopee.js";

export type StoredProduct = Product & { firstSeenAt: string; lastSeenAt: string; exportedAt: string | null };

const nStr = z.string().nullable();
const nNum = z.number().nullable();
const StoredSchema = z.object({
  id: z.string().regex(/^shopee:\d+$/),
  platform: z.literal("shopee"),
  itemId: z.string().regex(/^\d+$/),
  shopId: nStr,
  title: z.string(),
  priceTHB: nNum,
  priceBeforeTHB: nNum,
  commissionRate: nNum,
  commissionTHB: nNum,
  sold: nNum,
  historicalSold: nNum,
  stock: nNum,
  rating: nNum,
  ratingCount: nNum,
  shopName: nStr,
  shopRating: nNum,
  catId: nNum,
  images: z.array(z.string()),
  productUrl: nStr,
  affiliateLink: nStr,
  isAdult: z.boolean(),
  collectedAt: z.string(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
  exportedAt: nStr,
});
const StoreFile = z.record(z.string(), StoredSchema);

export const DEFAULT_STORE = join(fileURLToPath(new URL("../..", import.meta.url)), "data", "products.json");

export async function loadStore(path: string = DEFAULT_STORE): Promise<Record<string, StoredProduct>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw e;
  }
  const data = StoreFile.safeParse(JSON.parse(text));
  if (!data.success) throw new Error(`${path} is not a valid product map: ${data.error.issues[0]?.path.join(".") ?? "?"}`);
  return data.data as Record<string, StoredProduct>;
}

const save = (path: string, map: Record<string, StoredProduct>) => writeAtomic(path, JSON.stringify(map, null, 2) + "\n");

/** Same id updates the record in place and keeps firstSeenAt and exportedAt. */
export async function upsert(products: Product[], path: string = DEFAULT_STORE, now: Date = new Date()): Promise<{ added: number; updated: number }> {
  const map = await loadStore(path);
  const at = now.toISOString();
  let added = 0;
  let updated = 0;
  for (const p of products) {
    const old = map[p.id];
    map[p.id] = { ...p, firstSeenAt: old?.firstSeenAt ?? at, lastSeenAt: at, exportedAt: old?.exportedAt ?? null };
    if (old) updated++;
    else added++;
  }
  await save(path, map);
  return { added, updated };
}

export async function markExported(id: string, path: string = DEFAULT_STORE, now: Date = new Date()): Promise<void> {
  const map = await loadStore(path);
  const p = map[id];
  if (!p) throw new Error(`unknown product ${id}`);
  p.exportedAt = now.toISOString();
  await save(path, map);
}
