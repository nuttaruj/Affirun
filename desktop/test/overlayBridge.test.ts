import { describe, expect, it, vi } from "vitest";
import type { OverlayJob, OverlayOutcome } from "../src/core/ipc";
import { MAX_OVERLAY_BYTES, OverlayBridge } from "../src/main/overlayBridge";
import { listenForOverlay } from "../src/renderer/overlayHost";
import { flush } from "./helpers";
import { MP4 } from "./clip/fake";

const req = { blob: new Blob([MP4]), overlay: { title: "ชื่อ", callouts: ["หนึ่ง"] }, textStyle: "promo" as const };

describe("OverlayBridge (main side of the renderer round trip)", () => {
  it("sends the clip bytes with the text and resolves with the bytes that come back", async () => {
    const sent: OverlayJob[] = [];
    const bridge = new OverlayBridge((j) => (sent.push(j), true));
    const p = bridge.render(req);
    await flush();
    expect(sent).toHaveLength(1);
    expect([...sent[0]!.bytes]).toEqual([...MP4]);
    expect(sent[0]).toMatchObject({ overlay: req.overlay, textStyle: "promo" });
    bridge.receive({ id: sent[0]!.id, bytes: new Uint8Array([1, 2, 3]) });
    const out = await p;
    expect(out.type).toBe("video/mp4");
    expect(out.size).toBe(3);
  });

  it("answers match by id, so two calls never swap results", async () => {
    const sent: OverlayJob[] = [];
    const bridge = new OverlayBridge((j) => (sent.push(j), true));
    const a = bridge.render(req);
    const b = bridge.render(req);
    await flush();
    bridge.receive({ id: sent[1]!.id, bytes: new Uint8Array([2, 2]) });
    bridge.receive({ id: sent[0]!.id, bytes: new Uint8Array([1]) });
    expect((await a).size).toBe(1);
    expect((await b).size).toBe(2);
  });

  it("no renderer to receive it: the call fails at once", async () => {
    const bridge = new OverlayBridge(() => false);
    await expect(bridge.render(req)).rejects.toThrow("unavailable");
  });

  it("a failure, a wrong shape, an empty or oversized result all end the call as a failure", async () => {
    const bad: unknown[] = [{ error: true }, { bytes: "text" }, { bytes: new Uint8Array(0) }, { bytes: { length: 3 } }, { bytes: new Uint8Array(MAX_OVERLAY_BYTES + 1) }];
    for (const b of bad) {
      const sent: OverlayJob[] = [];
      const bridge = new OverlayBridge((j) => (sent.push(j), true));
      const p = bridge.render(req);
      await flush();
      bridge.receive({ id: sent[0]!.id, ...(b as object) });
      await expect(p).rejects.toThrow();
    }
  });

  it("ignores answers it did not ask for", async () => {
    const sent: OverlayJob[] = [];
    const bridge = new OverlayBridge((j) => (sent.push(j), true));
    const p = bridge.render(req);
    await flush();
    for (const junk of [null, undefined, 5, "x", {}, { id: "1", bytes: new Uint8Array([1]) }, { id: 999, bytes: new Uint8Array([1]) }]) bridge.receive(junk);
    bridge.receive({ id: sent[0]!.id, bytes: new Uint8Array([9]) });
    expect((await p).size).toBe(1);
    bridge.receive({ id: sent[0]!.id, bytes: new Uint8Array([9]) }); // a second answer for the same id does nothing
  });

  it("times out when the renderer never answers, and failAll ends what is pending", async () => {
    vi.useFakeTimers();
    try {
      const slow = new OverlayBridge(() => true, 1000);
      const p = slow.render(req);
      const caught = p.catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await caught).toContain("timed out");

      const closing = new OverlayBridge(() => true, 60_000);
      const q = closing.render(req).catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(1);
      closing.failAll();
      expect(await q).toContain("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listenForOverlay (renderer side)", () => {
  const fakeApi = () => {
    let handler!: (j: OverlayJob) => void;
    const results: OverlayOutcome[] = [];
    return {
      api: {
        onOverlayRequest: (cb: (j: OverlayJob) => void) => ((handler = cb), () => undefined),
        sendOverlayResult: async (o: OverlayOutcome) => void results.push(o),
      },
      fire: (j: OverlayJob) => handler(j),
      results,
    };
  };
  const job: OverlayJob = { id: 7, bytes: new Uint8Array(MP4), overlay: { title: "ชื่อ", callouts: [] }, textStyle: "neon" };

  it("renders the received bytes with the given text and sends the result back by id", async () => {
    const f = fakeApi();
    const render = vi.fn(async () => new Blob([new Uint8Array([4, 5, 6, 7])]));
    listenForOverlay(f.api, render);
    f.fire(job);
    await vi.waitFor(() => expect(f.results).toHaveLength(1));
    expect(render).toHaveBeenCalledWith(expect.objectContaining({ overlay: job.overlay, textStyle: "neon" }));
    expect(await (render.mock.calls[0] as unknown as [{ blob: Blob }])[0].blob.arrayBuffer()).toEqual(new Uint8Array(MP4).buffer);
    expect(f.results[0]).toEqual({ id: 7, bytes: new Uint8Array([4, 5, 6, 7]) });
  });

  it("a render error sends back a bare error flag, nothing about the error", async () => {
    const f = fakeApi();
    listenForOverlay(f.api, async () => {
      throw new Error("secret detail /Users/me/clip.mp4");
    });
    f.fire(job);
    await vi.waitFor(() => expect(f.results).toHaveLength(1));
    expect(f.results[0]).toEqual({ id: 7, error: true });
  });
});
