import { cleanSettings, type AppSettings } from "../core/settings";
import type { FileIO } from "../core/store/productStore";

/** Provider, OpenRouter model id and the style defaults, in `settings.json`. No secret is ever stored here (keys are in keys.ts). */
export class SettingsStore {
  private value: AppSettings | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly io: FileIO) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<AppSettings> {
    if (this.value) return this.value;
    let raw: unknown;
    try {
      const text = await this.io.read();
      raw = text === null ? undefined : JSON.parse(text);
    } catch {
      raw = undefined; // unreadable: the defaults are used
    }
    return (this.value = cleanSettings(raw));
  }

  get(): Promise<AppSettings> {
    return this.serial(() => this.load());
  }

  /** The patch is cleaned like stored JSON (untrusted); memory changes only after the write worked. */
  update(patch: Partial<AppSettings> | ((cur: AppSettings) => Partial<AppSettings>)): Promise<AppSettings> {
    return this.serial(async () => {
      const cur = await this.load();
      const next = cleanSettings({ ...cur, ...(typeof patch === "function" ? patch(cur) : patch) });
      await this.io.write(JSON.stringify(next));
      return (this.value = next);
    });
  }
}
