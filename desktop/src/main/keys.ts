import type { FileIO } from "../core/store/productStore";

export type KeyKind = "gemini" | "openrouter";
export const KEY_KINDS: readonly KeyKind[] = ["gemini", "openrouter"];
export const isKeyKind = (v: unknown): v is KeyKind => v === "gemini" || v === "openrouter";

/** The encryption behind the store: Electron `safeStorage` in the app (Keychain), a fake in tests. */
export interface SecretCodec {
  isAvailable(): boolean;
  encrypt(plain: string): Uint8Array;
  decrypt(cipher: Uint8Array): string;
}

export class KeyStoreError extends Error {
  constructor(readonly code: "unavailable" | "invalid", message: string) {
    super(message);
    this.name = "KeyStoreError";
  }
}

export const KEY_UNAVAILABLE_TEXT = "เครื่องนี้เข้ารหัส key ด้วย Keychain ไม่ได้ จึงไม่บันทึก key";
export const KEY_INVALID_TEXT = "key ไม่ถูกต้อง (ต้องเป็นตัวอักษรและตัวเลขล้วน ไม่มีช่องว่าง)";
/** API keys are printable ASCII without spaces. Anything else is refused: the value goes into an HTTP header. */
const KEY_SHAPE = /^[\x21-\x7e]{8,512}$/;

const FILE_VERSION = 1;
const MIN_REDACT_CHARS = 8;

/**
 * API keys, encrypted with the OS keychain and kept in `keys.json` as base64 ciphertext. Plain text never touches disk.
 * Main process only: nothing here is reachable from the renderer except "is a key set" (`status`).
 */
export class KeyStore {
  private cache = new Map<KeyKind, string>();
  private cipher: Partial<Record<KeyKind, string>> = {};
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly io: FileIO,
    private readonly codec: SecretCodec,
  ) {}

  private async load(): Promise<void> {
    if (this.loaded) return;
    const text = await this.io.read();
    if (text !== null) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // An unreadable file means no keys; the owner sets them again.
      }
      if (parsed.version === FILE_VERSION) for (const k of KEY_KINDS) if (typeof parsed[k] === "string") this.cipher[k] = parsed[k] as string;
    }
    this.loaded = true;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private persist(): Promise<void> {
    return this.io.write(JSON.stringify({ version: FILE_VERSION, ...this.cipher }));
  }

  get available(): boolean {
    return this.codec.isAvailable();
  }

  /** Which keys are set. Never the keys. */
  status(): Promise<Record<KeyKind, boolean>> {
    return this.serial(async () => {
      await this.load();
      return { gemini: this.cipher.gemini !== undefined, openrouter: this.cipher.openrouter !== undefined };
    });
  }

  /** The plain key, or "" when none is set or it cannot be decrypted. Only the code that is about to call the provider should ask. */
  get(kind: KeyKind): Promise<string> {
    return this.serial(async () => {
      await this.load();
      const hit = this.cache.get(kind);
      if (hit !== undefined) return hit;
      const c = this.cipher[kind];
      if (c === undefined || !this.codec.isAvailable()) return "";
      try {
        const plain = this.codec.decrypt(Buffer.from(c, "base64"));
        this.cache.set(kind, plain);
        return plain;
      } catch {
        return "";
      }
    });
  }

  async set(kind: KeyKind, value: string): Promise<void> {
    const key = value.trim();
    if (!KEY_SHAPE.test(key)) throw new KeyStoreError("invalid", KEY_INVALID_TEXT);
    if (!this.codec.isAvailable()) throw new KeyStoreError("unavailable", KEY_UNAVAILABLE_TEXT);
    await this.serial(async () => {
      await this.load();
      const before = this.cipher[kind];
      this.cipher[kind] = Buffer.from(this.codec.encrypt(key)).toString("base64");
      try {
        await this.persist();
      } catch (e) {
        if (before === undefined) delete this.cipher[kind];
        else this.cipher[kind] = before;
        throw e;
      }
      this.cache.set(kind, key);
    });
  }

  async clear(kind: KeyKind): Promise<void> {
    await this.serial(async () => {
      await this.load();
      const before = this.cipher[kind];
      delete this.cipher[kind];
      try {
        await this.persist();
      } catch (e) {
        if (before !== undefined) this.cipher[kind] = before;
        throw e;
      }
      this.cache.delete(kind);
    });
  }

  /**
   * Masks every key this process has handled in a text. For text that came from outside (provider answers, error messages) on its way to
   * the screen, a log or a file. Keys not yet decrypted cannot be in any text yet.
   */
  scrub(text: string): string {
    let out = text;
    for (const k of this.cache.values()) if (k.length >= MIN_REDACT_CHARS) out = out.split(k).join("[redacted]");
    return out;
  }
}
