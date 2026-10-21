import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../lib/api";
import { createPageSink } from "../lib/sink";

const cfg = { baseUrl: "http://127.0.0.1:8787", token: "t" };

describe("page sink", () => {
  it("posts every page on its own and sums the counts", async () => {
    const post = vi.fn(async () => ({ upserted: 20, skipped: 1 }));
    const sink = createPageSink(cfg, post);
    expect(await sink.push(1, [1])).toBe(true);
    expect(await sink.push(2, [2])).toBe(true);
    expect(sink.result).toEqual({ saved: 40, skipped: 2, pagesSaved: 2 });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("keeps earlier pages, names the failed page and refuses later ones", async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ upserted: 20, skipped: 0 })
      .mockRejectedValueOnce(new ApiError(413, "too large"));
    const sink = createPageSink(cfg, post);
    expect(await sink.push(1, [])).toBe(true);
    expect(await sink.push(2, [])).toBe(false);
    expect(await sink.push(3, [])).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    expect(sink.result).toMatchObject({ saved: 20, pagesSaved: 1, failed: { page: 2 } });
    expect((sink.result.failed!.error as ApiError).status).toBe(413);
  });
});
