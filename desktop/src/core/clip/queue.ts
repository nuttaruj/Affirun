import { cleanClipDefaults, cleanStyleOverride } from "../settings";
import type { ClipDefaults, StyleOverride } from "../style/catalog";

export const QUEUE_FIELD = "clipQueue";
/** A round never holds more than this many products (storage is untrusted; every clip costs money). */
export const MAX_QUEUE_ITEMS = 200;

/** One product of a round. `override` is the per-product tweak; the character and the length are not here (one each per round). */
export interface QueueItem {
  productId: string;
  override?: StyleOverride;
}

/** What is stored: the products still to start, and the round's defaults as they were when the round began. */
export interface QueueState {
  items: QueueItem[];
  defaults: ClipDefaults;
}

/** A tiny key-value store with the shape of a storage area: the app keeps it in a JSON file (main/queue.ts), tests in memory. */
export interface QueueArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Stored JSON is untrusted: an item with no product id is dropped, a product with no row (`known`) is dropped,
 * an invalid style choice is dropped, an old per-item `seconds` is ignored, a product appears once, and at most MAX_QUEUE_ITEMS are kept.
 */
export function cleanItems(v: unknown, known?: ReadonlySet<string>): QueueItem[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: QueueItem[] = [];
  for (const x of v) {
    if (out.length >= MAX_QUEUE_ITEMS) break;
    if (!isObj(x) || typeof x.productId !== "string" || x.productId === "" || seen.has(x.productId)) continue;
    if (known && !known.has(x.productId)) continue;
    seen.add(x.productId);
    const override = cleanStyleOverride(x.override);
    const item: QueueItem = { productId: x.productId };
    if (Object.keys(override).length > 0) item.override = override;
    out.push(item);
  }
  return out;
}

/**
 * The list of clips still to start, kept in storage so a closed panel does not lose it.
 * Storage is the truth, shared by every window: `next()` re-reads it, takes the head and writes the rest back before the item is handed out,
 * so a clip is started at most once and a stale copy in another panel can never start it again.
 * `start`, `next`, `putBack` and `clear` must run while the caller holds the queue lock (see QUEUE_LOCK); `load` only reads.
 * The queue never starts anything by itself; the caller loops on `next()` after a user click.
 */
export function createQueue(area: QueueArea) {
  let state: QueueState | null = null;
  let stopped = false;
  let chain: Promise<unknown> = Promise.resolve();
  const persist = (s: QueueState | null): Promise<void> => {
    const run = chain.then(() => (s && s.items.length > 0 ? area.set({ [QUEUE_FIELD]: s }) : area.remove(QUEUE_FIELD)));
    chain = run.catch(() => undefined);
    return run as Promise<void>;
  };
  const read = async (known?: ReadonlySet<string>): Promise<QueueState | null> => {
    const raw = (await area.get(QUEUE_FIELD))[QUEUE_FIELD];
    const items = isObj(raw) ? cleanItems(raw.items, known) : [];
    return items.length > 0 && isObj(raw) ? { items, defaults: cleanClipDefaults(raw.defaults) } : null;
  };

  return {
    /** Refreshes the view of storage. A missing, empty or broken value is an empty queue. Does not touch the stop flag. */
    async load(known?: ReadonlySet<string>): Promise<void> {
      state = await read(known);
    },
    /**
     * Writes back the stored queue without the items whose product is gone (`known` = products that exist). Call under the queue lock.
     * A queue left with nothing is removed.
     */
    async prune(known: ReadonlySet<string>): Promise<void> {
      const raw = (await area.get(QUEUE_FIELD))[QUEUE_FIELD];
      if (!isObj(raw)) return;
      const all = cleanItems(raw.items);
      const kept = cleanItems(raw.items, known);
      if (kept.length === all.length && all.length > 0) return;
      state = kept.length > 0 ? { items: kept, defaults: cleanClipDefaults(raw.defaults) } : null;
      await persist(state);
    },
    /**
     * Stores a new round. Refuses (false) when a queue is already stored: it is never overwritten.
     * With `known`, a stored queue whose products are all gone counts as empty.
     */
    async start(items: QueueItem[], defaults: ClipDefaults, known?: ReadonlySet<string>): Promise<boolean> {
      if (await read(known)) return false;
      const clean = cleanItems(items);
      state = clean.length > 0 ? { items: clean, defaults: cleanClipDefaults(defaults) } : null;
      stopped = false;
      await persist(state);
      return true;
    },
    /** The next item and the round's defaults, or null when stopped or empty. The item is already gone from storage when this returns. */
    async next(known?: ReadonlySet<string>): Promise<{ item: QueueItem; defaults: ClipDefaults } | null> {
      if (stopped) return null;
      const cur = await read(known);
      if (!cur) {
        state = null;
        return null;
      }
      const item = cur.items.shift()!;
      state = cur.items.length > 0 ? cur : null;
      await persist(state);
      return { item, defaults: cur.defaults };
    },
    /** Gives an item back to the front (stop was pressed after it was taken and before its send). */
    async putBack(item: QueueItem, defaults: ClipDefaults): Promise<void> {
      const cur = await read();
      state = { items: cleanItems([item, ...(cur?.items ?? [])]), defaults: cur?.defaults ?? cleanClipDefaults(defaults) };
      await persist(state);
    },
    /** No further item is handed out; what is left stays stored. */
    stop(): void {
      stopped = true;
    },
    /** Lets `next()` hand out again after a stop (the "ทำต่อ" click). */
    resume(): void {
      stopped = false;
    },
    async clear(): Promise<void> {
      state = null;
      await persist(null);
    },
    pending(): QueueItem[] {
      return state ? state.items.map((i) => ({ ...i })) : [];
    },
    /** The round's defaults of what is stored (for the resume bar), or null. */
    roundDefaults(): ClipDefaults | null {
      return state ? state.defaults : null;
    },
    get stopped() {
      return stopped;
    },
  };
}

export type ClipQueue = ReturnType<typeof createQueue>;
