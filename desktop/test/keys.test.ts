import { describe, expect, it } from "vitest";
import { KEY_INVALID_TEXT, KEY_UNAVAILABLE_TEXT, KeyStore, KeyStoreError } from "../src/main/keys";
import { fakeCodec, memoryIO } from "./helpers";

const GEMINI = "AIzaSyFAKE-test-key-0123456789";
const OR = "sk-or-v1-FAKE-test-key-0123456789";

describe("KeyStore", () => {
  it("stores ciphertext only: the file never holds the key in plain text", async () => {
    const io = memoryIO();
    const keys = new KeyStore(io, fakeCodec());
    await keys.set("gemini", ` ${GEMINI} `);
    await keys.set("openrouter", OR);
    expect(io.text).not.toContain(GEMINI);
    expect(io.text).not.toContain(OR);
    expect(io.text).not.toContain(Buffer.from(GEMINI).toString("base64"));
    expect(JSON.parse(io.text!)).toMatchObject({ version: 1 });
    expect(await keys.get("gemini")).toBe(GEMINI);
    expect(await keys.get("openrouter")).toBe(OR);
  });

  it("a new process reads the same keys back from the file", async () => {
    const io = memoryIO();
    await new KeyStore(io, fakeCodec()).set("gemini", GEMINI);
    const again = new KeyStore(io, fakeCodec());
    expect(await again.get("gemini")).toBe(GEMINI);
    expect(await again.get("openrouter")).toBe("");
  });

  it("status says which keys are set and nothing else", async () => {
    const keys = new KeyStore(memoryIO(), fakeCodec());
    expect(await keys.status()).toEqual({ gemini: false, openrouter: false });
    await keys.set("gemini", GEMINI);
    const st = await keys.status();
    expect(st).toEqual({ gemini: true, openrouter: false });
    expect(JSON.stringify(st)).not.toContain(GEMINI);
  });

  it("refuses to store when the keychain is unavailable: no file is written, there is no plain-text fallback", async () => {
    const io = memoryIO();
    const keys = new KeyStore(io, fakeCodec(false));
    await expect(keys.set("gemini", GEMINI)).rejects.toMatchObject({ code: "unavailable", message: KEY_UNAVAILABLE_TEXT });
    expect(io.writes).toBe(0);
    expect(io.text).toBeNull();
    expect(await keys.get("gemini")).toBe("");
  });

  it("refuses keys that are not one printable token (they would go into an HTTP header)", async () => {
    const io = memoryIO();
    const keys = new KeyStore(io, fakeCodec());
    for (const bad of ["", "short", "has space inside-key", "line\nbreak-key-0123", "ก".repeat(20), "x".repeat(600)]) {
      await expect(keys.set("gemini", bad)).rejects.toBeInstanceOf(KeyStoreError);
    }
    await expect(keys.set("gemini", "bad key value")).rejects.toMatchObject({ message: KEY_INVALID_TEXT });
    expect(io.writes).toBe(0);
  });

  it("a failed write leaves the old key in place", async () => {
    const io = memoryIO();
    const keys = new KeyStore(io, fakeCodec());
    await keys.set("gemini", GEMINI);
    io.failNext = true;
    await expect(keys.set("gemini", "AIzaSyOTHER-key-0123456789")).rejects.toThrow("disk full");
    expect(await keys.get("gemini")).toBe(GEMINI);
  });

  it("clear removes the key from the file and from memory", async () => {
    const io = memoryIO();
    const keys = new KeyStore(io, fakeCodec());
    await keys.set("gemini", GEMINI);
    await keys.clear("gemini");
    expect(await keys.get("gemini")).toBe("");
    expect(JSON.parse(io.text!).gemini).toBeUndefined();
  });

  it("an unreadable or foreign file means no keys, never a crash or a plain-text read", async () => {
    expect(await new KeyStore(memoryIO("not json"), fakeCodec()).get("gemini")).toBe("");
    expect(await new KeyStore(memoryIO(JSON.stringify({ version: 1, gemini: "!!!" })), { ...fakeCodec(), decrypt: () => { throw new Error("bad"); } }).get("gemini")).toBe("");
    expect(await new KeyStore(memoryIO(JSON.stringify({ version: 1, gemini: GEMINI })), fakeCodec()).get("gemini")).not.toBe(GEMINI);
  });

  it("scrub masks every key it has handled, in any text", async () => {
    const keys = new KeyStore(memoryIO(), fakeCodec());
    await keys.set("gemini", GEMINI);
    await keys.set("openrouter", OR);
    const text = `HTTP 400: bad ${GEMINI} and ${OR} twice ${GEMINI}`;
    const out = keys.scrub(text);
    expect(out).not.toContain(GEMINI);
    expect(out).not.toContain(OR);
    expect(out).toContain("[redacted]");
  });
});
