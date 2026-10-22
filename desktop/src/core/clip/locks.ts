/** Mutual exclusion for the clip engine. The engine runs in the one main process, so a set of held names is the whole lock. */
export type LockResult<T> = { ran: true; value: T } | { ran: false };

const held = new Set<string>();

/**
 * Runs `fn` while holding the named lock, or returns `{ran:false}` at once when it is held
 * (never queues: a queued second send would be a second paid request).
 */
export async function tryLock<T>(name: string, fn: () => Promise<T>): Promise<LockResult<T>> {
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
/** Held for a whole queue run and for a dialog clip: only one clip is being made at a time. */
export const QUEUE_LOCK = "affirun-queue";
