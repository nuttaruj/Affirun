/** Cross-window mutual exclusion for the clip engine (two side panels share one IndexedDB). */
export type LockResult<T> = { ran: true; value: T } | { ran: false };

const held = new Set<string>();

/**
 * Runs `fn` while holding the named lock, or returns `{ran:false}` at once when another context holds it (never queues:
 * a queued second send would be a second paid request). Uses navigator.locks; where it is missing, an in-process set stands in.
 */
export async function tryLock<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T>> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (locks) {
    return locks.request(name, { ifAvailable: true }, async (lock): Promise<LockResult<T>> => (lock ? { ran: true, value: await fn() } : { ran: false }));
  }
  if (held.has(name)) return { ran: false };
  held.add(name);
  try {
    return { ran: true, value: await fn() };
  } finally {
    held.delete(name);
  }
}

export const itemLock = (itemId: string) => `affirun-job-${itemId}`;
export const RESUME_LOCK = "affirun-resume";
/** Held for a whole queue run and for a dialog clip: across windows, only one clip is being made at a time. */
export const QUEUE_LOCK = "affirun-queue";
