import { createClipController, type ClipController } from "../core/clip/controller";
import { isSafeVideoId, type ClipDb } from "../core/clip/db";
import { cleanItems, type QueueArea, type QueueItem } from "../core/clip/queue";
import type { ClipDeps } from "../core/clip/run";
import type { ClipsSnapshot, ConfirmClipRequest, KeyKind, ModelsResult, SettingsView } from "../core/ipc";
import type { ImageSource } from "../core/images";
import { createOpenRouterClient } from "../core/openrouter/http";
import { listVideoModels, selectableDurations, selectableModels, type VideoModelInfo } from "../core/openrouter/video";
import type { OverlayRenderer } from "../core/overlay/render";
import type { Product } from "../core/research/shopee";
import { testGeminiKey, type KeyTestResult } from "../core/gemini/keytest";
import { cleanClipDefaults, cleanModelId, cleanProvider, cleanStyleOverride, type Provider } from "../core/settings";
import { CLIP_SECONDS, type ClipDefaults } from "../core/style/catalog";
import { resolveStyle } from "../core/style/resolve";
import { isKeyKind, KeyStore, KeyStoreError } from "./keys";
import type { SettingsStore } from "./settings";

export interface ClipServiceDeps {
  keys: KeyStore;
  settings: SettingsStore;
  products: () => Promise<Product[]>;
  db: ClipDb;
  queueArea: QueueArea;
  renderOverlay: OverlayRenderer;
  images?: ImageSource;
  /** Tests only; the app uses the global fetch inside the provider clients. */
  fetchImpl?: typeof fetch;
  engine?: Partial<ClipDeps>;
  rng?: () => number;
  /** A fresh snapshot, after every change. */
  onChange: (s: ClipsSnapshot) => void;
  /** A clip finished: the product ranking changed. */
  onClipped: () => void;
  /** Shows a finished clip's file in Finder. */
  reveal: (videoId: string) => void;
}

const KEY_ERROR = "บันทึก key ไม่สำเร็จ";

/** Applies `fn` to every string inside a JSON-like value. */
function mapStrings<T>(v: T, fn: (s: string) => string): T {
  if (typeof v === "string") return fn(v) as T;
  if (Array.isArray(v)) return v.map((x) => mapStrings(x, fn)) as T;
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, fn)])) as T;
  return v;
}

/**
 * Everything the screen can ask of the clip side. Every argument is untrusted (it came over IPC) and is checked here.
 * The API keys are read from the KeyStore at the moment a request is built and go nowhere else; the snapshots and results that
 * leave this object are scrubbed of any key anyway.
 */
export function createClipService(d: ClipServiceDeps) {
  /** The OpenRouter models the owner may pick, from the last catalog load. */
  let catalog: VideoModelInfo[] = [];

  const settingsView = async (): Promise<SettingsView> => {
    const s = await d.settings.get();
    return { provider: s.provider, openrouterModel: s.openrouterModel, clipDefaults: s.clipDefaults, keys: await d.keys.status(), keyStorageAvailable: d.keys.available };
  };

  const ctrl: ClipController = createClipController({
    db: d.db,
    getKey: () => d.keys.get("gemini"),
    getOpenRouter: async () => {
      const s = await d.settings.get();
      return { provider: s.provider, key: await d.keys.get("openrouter"), model: s.openrouterModel };
    },
    fetchImpl: d.fetchImpl,
    images: d.images,
    engine: d.engine,
    renderOverlay: d.renderOverlay,
    queueArea: d.queueArea,
    getSeconds: async () => (await d.settings.get()).clipDefaults.seconds,
    checkSeconds: async (s) => {
      const st = await d.settings.get();
      if (st.provider !== "openrouter") return null;
      const info = catalog.find((m) => m.id === st.openrouterModel);
      return info && selectableDurations(info).includes(s) ? null : `โมเดลนี้ไม่รองรับความยาว ${s} วินาที เปลี่ยนความยาวในสไตล์ก่อน`;
    },
    rng: d.rng,
    onClipped: d.onClipped,
    onChange: () => d.onChange(snapshot()),
  });

  function snapshot(): ClipsSnapshot {
    const raw: ClipsSnapshot = {
      views: [...ctrl.views.values()],
      notice: ctrl.notice,
      queue: ctrl.queue,
      resuming: ctrl.resuming,
      queueRunning: ctrl.queueRunning,
      busy: ctrl.busyIds(),
      totalCostUsd: ctrl.totalCostUsd(),
    };
    return mapStrings(raw, (s) => d.keys.scrub(s));
  }

  const product = async (id: unknown): Promise<Product | undefined> => (typeof id === "string" ? (await d.products()).find((p) => p.id === id) : undefined);

  return {
    settingsView,
    snapshot,

    async setProvider(p: unknown): Promise<SettingsView> {
      await d.settings.update({ provider: cleanProvider(p) as Provider });
      return settingsView();
    },
    async setOpenRouterModel(id: unknown): Promise<SettingsView> {
      await d.settings.update({ openrouterModel: cleanModelId(id) });
      return settingsView();
    },
    async setClipDefaults(v: unknown): Promise<SettingsView> {
      await d.settings.update({ clipDefaults: cleanClipDefaults(v) });
      void ctrl.refreshSeconds();
      return settingsView();
    },
    async setKey(kind: unknown, value: unknown): Promise<SettingsView> {
      if (!isKeyKind(kind) || typeof value !== "string") throw new Error("rejected");
      try {
        await d.keys.set(kind as KeyKind, value);
      } catch (e) {
        // The text of a KeyStoreError is fixed; anything else (a disk error) is not echoed.
        throw new Error(e instanceof KeyStoreError ? e.message : KEY_ERROR);
      }
      return settingsView();
    },
    async clearKey(kind: unknown): Promise<SettingsView> {
      if (!isKeyKind(kind)) throw new Error("rejected");
      await d.keys.clear(kind);
      return settingsView();
    },
    async testGeminiKey(): Promise<KeyTestResult> {
      return testGeminiKey(await d.keys.get("gemini"), d.fetchImpl);
    },
    async loadModels(): Promise<ModelsResult> {
      const key = await d.keys.get("openrouter");
      if (!key) return { ok: false, error: "ยังไม่ได้ตั้ง OpenRouter API key" };
      try {
        catalog = selectableModels(await listVideoModels(createOpenRouterClient({ apiKey: key, fetchImpl: d.fetchImpl })));
      } catch {
        return { ok: false, error: "โหลดรายการโมเดลไม่สำเร็จ ตรวจ key และอินเทอร์เน็ต" };
      }
      const st = await d.settings.get();
      if (st.openrouterModel && !catalog.some((m) => m.id === st.openrouterModel)) await d.settings.update({ openrouterModel: "" });
      return { ok: true, models: catalog };
    },

    /** The renderer is ready (its overlay listener is registered): show saved clips. No request is made. */
    mount: () => ctrl.mount({ resume: false }),

    /** The owner's confirm click for one clip: the one place a single paid clip starts. Returns at once. */
    async confirm(req: unknown): Promise<void> {
      const r = req as Partial<ConfirmClipRequest> | null;
      const p = await product(r?.productId);
      if (!p || typeof r?.seconds !== "number" || !(CLIP_SECONDS as readonly number[]).includes(r.seconds)) throw new Error("rejected");
      const defaults: ClipDefaults = (await d.settings.get()).clipDefaults;
      const style = resolveStyle(defaults, cleanStyleOverride(r.override), d.rng ?? Math.random);
      void ctrl.confirm(p, r.seconds, style).catch(() => undefined);
    },
    /** The owner's start click for a round (one confirmation for every clip in it). */
    async startQueue(items: unknown): Promise<boolean> {
      const clean: QueueItem[] = cleanItems(items);
      if (clean.length === 0) return false;
      const defaults = (await d.settings.get()).clipDefaults;
      return new Promise<boolean>((resolve) => {
        ctrl.startQueue(clean, defaults, () => resolve(true)).then(resolve, () => resolve(false));
      });
    },
    async resumeQueue(): Promise<void> {
      void ctrl.resumeQueue().catch(() => undefined);
    },
    async stopQueue(): Promise<void> {
      ctrl.stopQueue();
    },
    clearQueue: () => ctrl.clearQueue(),
    async dismissQueueSummary(): Promise<void> {
      ctrl.dismissQueueSummary();
    },
    async resumeClips(): Promise<void> {
      void ctrl.resume().catch(() => undefined);
    },
    async removeClip(productId: unknown): Promise<void> {
      if (typeof productId === "string") await ctrl.remove(productId);
    },
    async readClip(videoId: unknown): Promise<Uint8Array | null> {
      if (!isSafeVideoId(videoId)) return null;
      const v = await d.db.getVideo(videoId);
      return v ? new Uint8Array(await v.blob.arrayBuffer()) : null;
    },
    async revealClip(productId: unknown): Promise<void> {
      const v = typeof productId === "string" ? ctrl.views.get(productId) : undefined;
      if (v?.videoId) d.reveal(v.videoId);
    },
    dispose: () => ctrl.dispose(),
  };
}

export type ClipService = ReturnType<typeof createClipService>;
