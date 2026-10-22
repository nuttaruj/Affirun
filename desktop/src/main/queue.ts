import type { QueueArea } from "../core/clip/queue";
import type { FileIO } from "../core/store/productStore";

/** The clip queue's storage area as one JSON object in `queue.json`. Every call re-reads the file; writes go one at a time. */
export function fileQueueArea(io: FileIO): QueueArea {
  let chain: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<Record<string, unknown>> => {
    const text = await io.read();
    if (text === null) return {};
    try {
      const v = JSON.parse(text) as unknown;
      return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {}; // a broken file is an empty queue
    }
  };
  const write = (fn: (cur: Record<string, unknown>) => Record<string, unknown>): Promise<void> => {
    const run = chain.then(async () => io.write(JSON.stringify(fn(await read()))));
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    async get(key) {
      await chain.catch(() => undefined);
      const cur = await read();
      return key in cur ? { [key]: cur[key] } : {};
    },
    set: (items) => write((cur) => ({ ...cur, ...items })),
    remove: (key) =>
      write((cur) => {
        const { [key]: _gone, ...rest } = cur;
        return rest;
      }),
  };
}
