import { describe, expect, it } from "vitest";
import { ImageError, MAX_IMAGES, createImageSource, fetchImage } from "../src/core/images";
import { PNG } from "./clip/fake";

const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP = new Uint8Array([...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")]);
const okUrl = "https://down-th.img.susercontent.com/file/a";

const recorder = (answer: (url: string) => Response | Promise<Response> = () => new Response(PNG)) => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return answer(String(input));
  }) as unknown as typeof fetch;
  return { f, calls };
};

describe("product picture download", () => {
  it("is a plain GET: no headers, no cookies, no redirects, no key", async () => {
    const { f, calls } = recorder();
    const img = await fetchImage(okUrl, f);
    expect(img).toEqual({ mimeType: "image/png", data: Buffer.from(PNG).toString("base64") });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(okUrl);
    expect(calls[0]!.init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
    expect(calls[0]!.init!.headers).toBeUndefined();
    expect(calls[0]!.init!.body).toBeUndefined();
  });

  it("only https *.susercontent.com: every other host is refused before any request", async () => {
    const { f, calls } = recorder();
    const bad = [
      "https://affiliate.shopee.co.th/api/v3/offer/product/list",
      "https://shopee.co.th/x.png",
      "https://susercontent.com.evil.example/a",
      "https://evil.example/a.susercontent.com",
      "http://down.susercontent.com/a",
      "https://down.susercontent.com:8443/a",
      "https://user:pw@down.susercontent.com/a",
      "https://susercontent.com/a",
      "ftp://down.susercontent.com/a",
      "not a url",
    ];
    for (const u of bad) await expect(fetchImage(u, f), u).rejects.toThrow(/host/);
    expect(calls).toHaveLength(0);
  });

  it("takes the type from the magic bytes, never from the server header", async () => {
    expect((await fetchImage(okUrl, recorder(() => new Response(JPG, { headers: { "content-type": "text/html" } })).f)).mimeType).toBe("image/jpeg");
    expect((await fetchImage(okUrl, recorder(() => new Response(WEBP)).f)).mimeType).toBe("image/webp");
    await expect(fetchImage(okUrl, recorder(() => new Response("<html>", { headers: { "content-type": "image/png" } })).f)).rejects.toThrow(/jpeg/);
  });

  it("refuses an oversize picture, by header or by body, and a failed answer", async () => {
    const big = recorder(() => new Response(PNG, { headers: { "content-length": String(11 * 1024 * 1024) } }));
    await expect(fetchImage(okUrl, big.f)).rejects.toThrow(/large/);
    await expect(fetchImage(okUrl, recorder(() => new Response(new Uint8Array(10 * 1024 * 1024 + 1))).f)).rejects.toThrow(/large/);
    await expect(fetchImage(okUrl, recorder(() => new Response("no", { status: 404 })).f)).rejects.toBeInstanceOf(ImageError);
    await expect(fetchImage(okUrl, (async () => { throw new TypeError("net"); }) as unknown as typeof fetch)).rejects.toBeInstanceOf(ImageError);
  });

  it("the source takes at most 4 pictures, skips broken ones, and fails when none is usable", async () => {
    const urls = Array.from({ length: 7 }, (_, i) => `https://down-th.img.susercontent.com/file/${i}`);
    const all = recorder();
    expect(await createImageSource(all.f)(urls)).toHaveLength(MAX_IMAGES);
    expect(all.calls).toHaveLength(4);

    const some = recorder((u) => (u.endsWith("/0") ? new Response("x") : new Response(PNG)));
    expect(await createImageSource(some.f)(urls.slice(0, 2))).toHaveLength(1);

    const none = recorder();
    await expect(createImageSource(none.f)(["https://evil.example/a", "http://down.susercontent.com/a"])).rejects.toThrow(/no usable product image/);
    expect(none.calls).toHaveLength(0);
  });
});
