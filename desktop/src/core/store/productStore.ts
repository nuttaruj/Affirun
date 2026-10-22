import type { Product } from "../research/shopee";
import { select, type Ranked } from "../research/score";

/**
 * UNTRUSTED: productUrl, affiliateLink and images[] are strings copied from the page's response, and this file is
 * read back with a cast. Validate them (https, expected host; see isShopeeImageUrl) at the point of use,
 * before any href, openExternal, <img> or request.
 */
export type StoredProduct = Product & { firstSeenAt: string; lastSeenAt: string; clippedAt: string | null };

/** The one place bytes touch disk; tests pass an in-memory one. */
export interface FileIO {
  read(): Promise<string | null>;
  /** Must replace the file atomically. */
  write(text: string): Promise<void>;
}

export interface ProductRow {
  rank: number;
  score: number;
  reason: string;
  /** When the product was last turned into a clip, or null. */
  clippedAt: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  product: Product;
}

export interface ProductsSnapshot {
  rows: ProductRow[];
  /** Products seen since the round started (app launch, or the last reset). */
  roundCount: number;
  total: number;
  lastAt: string | null;
}

const FILE_VERSION = 1;

/** JSON file under userData: one object keyed by product id. Chosen over SQLite because a few hundred small records need no engine or native module. */
export class ProductStore {
  private items = new Map<string, StoredProduct>();
  private readonly roundStart: string;
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly io: FileIO,
    now: Date = new Date(),
  ) {
    this.roundStart = now.toISOString();
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    const text = await this.io.read();
    if (text !== null) {
      const parsed = JSON.parse(text) as { version?: unknown; products?: unknown };
      if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.products)) throw new Error("product store file has an unknown format");
      for (const p of parsed.products as StoredProduct[]) this.items.set(p.id, p);
    }
    this.loaded = true;
  }

  /** Calls run one at a time so two captures never interleave their read-modify-write. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Same id updates in place and keeps firstSeenAt and clippedAt. Memory changes only after the write succeeded. */
  upsert(products: Product[], now: Date = new Date()): Promise<{ added: number; updated: number }> {
    return this.serial(async () => {
      await this.load();
      const at = now.toISOString();
      const next = new Map(this.items);
      let added = 0;
      let updated = 0;
      for (const p of products) {
        const old = next.get(p.id);
        next.set(p.id, { ...p, firstSeenAt: old?.firstSeenAt ?? at, lastSeenAt: at, clippedAt: old?.clippedAt ?? null });
        if (old) updated++;
        else added++;
      }
      await this.io.write(JSON.stringify({ version: FILE_VERSION, products: [...next.values()] }));
      this.items = next;
      return { added, updated };
    });
  }

  /** Every stored product without the bookkeeping fields (the clip engine's view). */
  list(): Promise<Product[]> {
    return this.serial(async () => {
      await this.load();
      return [...this.items.values()].map(stripStored);
    });
  }

  /**
   * `cooldowns` (product id -> when it was last made into a clip) replaces the stored `clippedAt`: the clip jobs are the source of truth,
   * so deleting a clip clears the flag. Without it the stored value is used.
   */
  snapshot(cooldowns?: ReadonlyMap<string, string>): Promise<ProductsSnapshot> {
    return this.serial(async () => {
      await this.load();
      const all = [...this.items.values()].map((p) => (cooldowns ? { ...p, clippedAt: cooldowns.get(p.id) ?? null } : p));
      const inRound = all.filter((p) => p.lastSeenAt >= this.roundStart);
      const lastAt = inRound.reduce<string | null>((m, p) => (m === null || p.lastSeenAt > m ? p.lastSeenAt : m), null);
      // cooldownDays 0: a clipped product stays in the list (flagged by clippedAt) so the screen can filter on it.
      const ranked: Ranked[] = select(all, { perShop: Infinity, cooldownDays: 0 });
      const rows = ranked.map((r, i): ProductRow => {
        const stored = r.product as StoredProduct;
        return { rank: i + 1, score: r.score, reason: r.reason, clippedAt: stored.clippedAt ?? null, firstSeenAt: stored.firstSeenAt, lastSeenAt: stored.lastSeenAt, product: stripStored(stored) };
      });
      return { rows, roundCount: inRound.length, total: all.length, lastAt };
    });
  }
}

function stripStored(p: StoredProduct): Product {
  const { firstSeenAt: _a, lastSeenAt: _b, clippedAt: _c, ...product } = p;
  return product;
}
