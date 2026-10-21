import { normalize } from "./research/shopee";
import type { Product } from "./research/shopee";
import type { CapturedMessage } from "./messages";
import { SHOPEE_ORIGIN } from "./capture";

export const ROUND_KEY = "affirun:roundStart";

export interface KeyValueStore {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export async function getRoundStart(store: KeyValueStore): Promise<string | null> {
  const v = (await store.get(ROUND_KEY))[ROUND_KEY];
  return typeof v === "string" ? v : null;
}

export const resetRound = (store: KeyValueStore, now: Date = new Date()) => store.set({ [ROUND_KEY]: now.toISOString() });

export const BATCH_KEY = "affirun:batches";

/** The products of the latest list response seen on one tab. `batchId` grows by 1 per response on that tab. */
export interface Batch {
  batchId: number;
  itemIds: string[];
}

export async function getBatches(store: KeyValueStore): Promise<Record<string, Batch>> {
  const v = (await store.get(BATCH_KEY))[BATCH_KEY];
  return v && typeof v === "object" ? (v as Record<string, Batch>) : {};
}

export async function getBatch(store: KeyValueStore, tabId: number): Promise<Batch | null> {
  return (await getBatches(store))[String(tabId)] ?? null;
}

export async function recordBatch(store: KeyValueStore, tabId: number, itemIds: string[]): Promise<Batch> {
  const all = await getBatches(store);
  const batch = { batchId: (all[String(tabId)]?.batchId ?? 0) + 1, itemIds };
  await store.set({ [BATCH_KEY]: { ...all, [String(tabId)]: batch } });
  return batch;
}

export const clearBatches = (store: KeyValueStore) => store.set({ [BATCH_KEY]: {} });

/** Confirmed "clear all" (runs in the panel, outside the background capture queue): products first, then the round counter and page batches, then reload the (validated) tab. */
export async function clearAll(d: {
  clearProducts: () => Promise<void>;
  store: KeyValueStore;
  reload: (tabId: number) => Promise<unknown>;
  tabId: number | null;
  now?: Date;
}): Promise<{ reloaded: boolean; resetFailed: boolean }> {
  await d.clearProducts(); // a rejection here propagates: nothing else ran, nothing is reloaded
  let resetFailed = false;
  try {
    await resetRound(d.store, d.now);
    await clearBatches(d.store);
  } catch {
    resetFailed = true; // the products are already gone, so the tab still reloads
  }
  return { reloaded: await refreshTab(d.reload, d.tabId), resetFailed };
}

/** A closed tab's batch is dead weight. */
export async function pruneBatch(store: KeyValueStore, tabId: number): Promise<void> {
  const all = await getBatches(store);
  if (!(String(tabId) in all)) return;
  const { [String(tabId)]: _gone, ...rest } = all;
  await store.set({ [BATCH_KEY]: rest });
}

export type ViewMode = "page" | "all";

/** "page" keeps only the latest batch of the tab (none yet -> empty); "all" keeps every stored product. */
export function viewCandidates<T extends { id: string }>(all: T[], mode: ViewMode, batch: Batch | null): T[] {
  if (mode === "all") return all;
  const ids = new Set(batch?.itemIds ?? []);
  return all.filter((p) => ids.has(p.id));
}

const AFFILIATE_PREFIX = `${SHOPEE_ORIGIN}/`;
export const isAffiliateUrl = (url: string | undefined): boolean => typeof url === "string" && url.startsWith(AFFILIATE_PREFIX);

export interface SidePanelApi {
  setOptions(o: { tabId?: number; path?: string; enabled: boolean }): Promise<unknown> | void;
}

/** The panel is available only on affiliate tabs. A url the extension cannot read (other hosts) means disabled. */
export async function syncPanelForTab(api: SidePanelApi, tabId: number, url: string | undefined): Promise<void> {
  if (isAffiliateUrl(url)) await api.setOptions({ tabId, path: "sidepanel.html", enabled: true });
  else await api.setOptions({ tabId, enabled: false });
}

/** Refresh is a tab reload, never a request of our own: the page then refetches and the capture hears it. */
export async function refreshTab(reload: (tabId: number) => Promise<unknown>, tabId: number | null): Promise<boolean> {
  if (tabId === null) return false;
  await reload(tabId);
  return true;
}

type Listeners<A extends unknown[]> = { addListener(cb: (...a: A) => void): void };
export interface PanelWiringApi {
  sidePanel: SidePanelApi;
  store: KeyValueStore;
  tabs: {
    query(q: object): Promise<Array<{ id?: number; url?: string }>>;
    get(id: number): Promise<{ url?: string }>;
    onUpdated: Listeners<[number, unknown, { url?: string }]>;
    onActivated: Listeners<[{ tabId: number }]>;
    onRemoved: Listeners<[number]>;
  };
}

/** Keeps the side panel enabled only on affiliate tabs and drops a closed tab's batch. Returns the full resync. */
export function wirePanel(api: PanelWiringApi): () => void {
  const sync = (tabId: number, url: string | undefined) => void Promise.resolve(syncPanelForTab(api.sidePanel, tabId, url)).catch(() => undefined);
  const syncAll = () =>
    void api.tabs.query({}).then(
      (tabs) => {
        for (const t of tabs) if (t.id !== undefined) sync(t.id, t.url);
      },
      () => undefined,
    );
  api.tabs.onUpdated.addListener((tabId, _change, tab) => sync(tabId, tab.url));
  api.tabs.onActivated.addListener(({ tabId }) => void api.tabs.get(tabId).then((t) => sync(tabId, t.url), () => undefined));
  api.tabs.onRemoved.addListener((tabId) => void pruneBatch(api.store, tabId).catch(() => undefined));
  return syncAll;
}

export interface CaptureDeps {
  selfId: string;
  save: (products: Product[], now: Date) => Promise<{ added: number; updated: number }>;
  notify: (m: CapturedMessage) => Promise<unknown> | void;
  store: KeyValueStore;
  now?: () => Date;
}

/** Returns a handler for runtime messages: only our own extension's script on the affiliate tab is accepted. */
export function createCaptureHandler(deps: CaptureDeps) {
  // Batch ids are read-modify-write in the store, so captures are handled one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const run = async (msg: unknown, sender: { id?: string; tab?: { id?: number; url?: string } }): Promise<boolean> => {
    if (sender.id !== deps.selfId) return false;
    const tabId = sender.tab?.id;
    if (typeof tabId !== "number") return false;
    let origin = "";
    try {
      origin = new URL(sender.tab?.url ?? "").origin;
    } catch {
      return false;
    }
    if (origin !== SHOPEE_ORIGIN) return false;
    const m = msg as { type?: unknown; items?: unknown } | null;
    if (!m || m.type !== "capture" || !Array.isArray(m.items)) return false;
    const now = (deps.now ?? (() => new Date()))();
    const { products, skipped } = normalize(m.items, now);
    const { added, updated } = await deps.save(products, now);
    if ((await getRoundStart(deps.store)) === null) await resetRound(deps.store, now);
    // An empty or all-invalid response keeps the previous batch instead of blanking the page view.
    const batch =
      products.length > 0
        ? await recordBatch(
            deps.store,
            tabId,
            products.map((p) => p.id),
          )
        : ((await getBatch(deps.store, tabId)) ?? { batchId: 0, itemIds: [] });
    try {
      await deps.notify({ type: "captured", added, updated, skipped, tabId, batchId: batch.batchId, itemIds: batch.itemIds });
    } catch {
      /* the panel is closed */
    }
    return true;
  };
  return (msg: unknown, sender: { id?: string; tab?: { id?: number; url?: string } }): Promise<boolean> => {
    const result = queue.then(() => run(msg, sender));
    queue = result.catch(() => undefined);
    return result;
  };
}
