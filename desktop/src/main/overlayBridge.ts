import type { OverlayOutcome, OverlayJob } from "../core/ipc";
import type { OverlayRenderer } from "../core/overlay/render";

export const OVERLAY_TIMEOUT_MS = 10 * 60_000;
export const MAX_OVERLAY_BYTES = 256 * 1024 * 1024;

/**
 * Burning text into a clip needs WebCodecs, which only the renderer (Chromium) has. This is the main-process side of that call:
 * the raw clip's bytes go to the renderer, the finished bytes come back. Nothing here touches the network, and no key is involved.
 * A renderer that is gone, slow or wrong makes the call throw; the controller then keeps the raw clip and says the text failed.
 */
export class OverlayBridge {
  private next = 0;
  private pending = new Map<number, { resolve: (b: Uint8Array) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  /** `send` returns false when there is no renderer to receive the job. */
  constructor(
    private readonly send: (job: OverlayJob) => boolean,
    private readonly timeoutMs: number = OVERLAY_TIMEOUT_MS,
  ) {}

  readonly render: OverlayRenderer = async ({ blob, overlay, textStyle }) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const id = ++this.next;
    const done = new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("overlay renderer timed out"));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    if (!this.send({ id, bytes, overlay, textStyle })) {
      this.settle(id)?.reject(new Error("overlay renderer unavailable"));
    }
    return new Blob([new Uint8Array(await done)], { type: "video/mp4" });
  };

  private settle(id: number) {
    const p = this.pending.get(id);
    if (!p) return undefined;
    clearTimeout(p.timer);
    this.pending.delete(id);
    return p;
  }

  /** The renderer's answer. An unknown id, a wrong shape or an empty or oversized result is ignored or turned into a failure. */
  receive(outcome: unknown): void {
    if (typeof outcome !== "object" || outcome === null) return;
    const o = outcome as Partial<OverlayOutcome> & { bytes?: unknown; error?: unknown };
    if (typeof o.id !== "number") return;
    const p = this.settle(o.id);
    if (!p) return;
    if (o.bytes instanceof Uint8Array && o.bytes.length > 0 && o.bytes.length <= MAX_OVERLAY_BYTES) p.resolve(o.bytes);
    else p.reject(new Error("overlay renderer failed"));
  }

  /** The window closed: nothing will answer. */
  failAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id)?.reject(new Error("overlay renderer unavailable"));
  }
}
