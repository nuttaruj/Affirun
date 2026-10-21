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

export interface CaptureDeps {
  selfId: string;
  save: (products: Product[], now: Date) => Promise<{ added: number; updated: number }>;
  notify: (m: CapturedMessage) => Promise<unknown> | void;
  store: KeyValueStore;
  now?: () => Date;
}

/** Returns a handler for runtime messages: only our own extension's script on the affiliate tab is accepted. */
export function createCaptureHandler(deps: CaptureDeps) {
  return async (msg: unknown, sender: { id?: string; tab?: { url?: string } }): Promise<boolean> => {
    if (sender.id !== deps.selfId) return false;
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
    try {
      await deps.notify({ type: "captured", added, updated, skipped });
    } catch {
      /* the panel is closed */
    }
    return true;
  };
}
