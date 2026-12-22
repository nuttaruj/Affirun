import type { AutopilotSettings, AutopilotView } from "./autopilot";
import type { ClipView, QueueView } from "./clip/controller";
import type { QueueItem } from "./clip/queue";
import type { VideoModelInfo } from "./openrouter/video";
import type { Page } from "./layout";
import type { Overlay } from "./plan/schema";
import type { Platform } from "./platforms";
import type { KeyTestResult } from "./gemini/keytest";
import type { Provider } from "./settings";
import type { ProductsSnapshot } from "./store/productStore";
import type { ClipDefaults, StyleOverride, TextStyle } from "./style/catalog";

export const CH = {
  productsList: "products:list",
  productsChanged: "products:changed",
  sessionLogout: "session:logout",
  tabSelect: "tab:select",
  tabsState: "tabs:state",
  pageSet: "page:set",
  scanStart: "scan:start",
  scanStop: "scan:stop",
  scanState: "scan:state",
  settingsGet: "settings:get",
  settingsProvider: "settings:provider",
  settingsModel: "settings:model",
  settingsDefaults: "settings:defaults",
  keySet: "key:set",
  keyClear: "key:clear",
  keyTest: "key:test",
  modelsLoad: "models:load",
  clipsMount: "clips:mount",
  clipsState: "clips:state",
  clipsChanged: "clips:changed",
  clipsConfirm: "clips:confirm",
  clipsStartQueue: "clips:startQueue",
  clipsResumeQueue: "clips:resumeQueue",
  clipsStopQueue: "clips:stopQueue",
  clipsClearQueue: "clips:clearQueue",
  clipsDismissSummary: "clips:dismissSummary",
  clipsResume: "clips:resume",
  clipsRemove: "clips:remove",
  clipsRead: "clips:read",
  clipsReveal: "clips:reveal",
  autopilotGet: "autopilot:get",
  autopilotSet: "autopilot:set",
  autopilotChanged: "autopilot:changed",
  overlayRequest: "overlay:request",
  overlayResult: "overlay:result",
} as const;

export interface TabsState {
  active: Platform;
  /** Last captured-response problem or session event, as plain text. Never a body or a cookie. */
  notice: string | null;
}

/** Progress of the automatic page-through ("สแกน"). `reason` is plain text, set when a round ends. */
export interface ScanState {
  running: boolean;
  page: number;
  /** Distinct products read this round, old or new. The round stops at `target` of these. */
  seenCount: number;
  /** Of those, how many were not in the store before the round. */
  newCount: number;
  target: number;
  reason: string | null;
}

export type KeyKind = "gemini" | "openrouter";

/** What the screen may know about settings. A key is never in here: only whether one is set. */
export interface SettingsView {
  provider: Provider;
  openrouterModel: string;
  clipDefaults: ClipDefaults;
  keys: Record<KeyKind, boolean>;
  /** false when the OS keychain is unavailable: keys cannot be saved then. */
  keyStorageAvailable: boolean;
}

export interface ClipsSnapshot {
  views: ClipView[];
  notice: string;
  queue: QueueView;
  resuming: boolean;
  queueRunning: boolean;
  /** Of that, the autopilot: the owner's own buttons wait. */
  autoRunning: boolean;
  /** Products whose own clip is in flight or unfinished. */
  busy: string[];
  totalCostUsd: number;
}

/** One paid clip from the dialog. `override` is the per-product tweak; the length, the character and every other default are read in main. */
export interface ConfirmClipRequest {
  productId: string;
  seconds: number;
  override?: StyleOverride;
}

export type ModelsResult = { ok: true; models: VideoModelInfo[] } | { ok: false; error: string };

/** Main -> renderer: burn this text into this clip. */
export interface OverlayJob {
  id: number;
  bytes: Uint8Array;
  overlay: Overlay;
  textStyle: TextStyle;
}
/** Renderer -> main: the finished bytes, or a failure (no detail crosses back). */
export type OverlayOutcome = { id: number; bytes: Uint8Array } | { id: number; error: true };

/**
 * What the preload exposes to the renderer. Nothing here carries a cookie, a raw response body or an API key:
 * `setKey` sends a key to main once and nothing ever returns it.
 */
export interface AffirunApi {
  listProducts(): Promise<ProductsSnapshot>;
  onProductsChanged(cb: (s: ProductsSnapshot) => void): () => void;
  logout(platform: Platform): Promise<void>;
  selectTab(platform: Platform): Promise<void>;
  tabsState(): Promise<TabsState>;
  /** Tells main which page is shown: main shows the embedded browser on "account" only and hides it everywhere else. */
  setPage(page: Page): Promise<void>;
  /** Opens the Shopee offer page and pages through it. Returns at once; progress arrives through onScanState. */
  startScan(): Promise<void>;
  stopScan(): Promise<void>;
  scanState(): Promise<ScanState>;
  onScanState(cb: (s: ScanState) => void): () => void;
  onTabsState(cb: (s: TabsState) => void): () => void;

  getSettings(): Promise<SettingsView>;
  setProvider(p: Provider): Promise<SettingsView>;
  setOpenRouterModel(id: string): Promise<SettingsView>;
  setClipDefaults(d: ClipDefaults): Promise<SettingsView>;
  setKey(kind: KeyKind, value: string): Promise<SettingsView>;
  clearKey(kind: KeyKind): Promise<SettingsView>;
  /** Tests the stored Gemini key with one free GET. */
  testGeminiKey(): Promise<KeyTestResult>;
  /** Loads the OpenRouter video catalog (one free GET with the stored key); only models that can be used are returned. */
  loadModels(): Promise<ModelsResult>;

  /** Call once the overlay listener is registered: shows the saved clips (no network). */
  clipsMount(): Promise<void>;
  clipsState(): Promise<ClipsSnapshot>;
  onClipsChanged(cb: (s: ClipsSnapshot) => void): () => void;
  /** The owner's confirm click for one clip. Returns at once; progress arrives through onClipsChanged. */
  confirmClip(req: ConfirmClipRequest): Promise<void>;
  /** The owner's start click for a round. Resolves true when the round was accepted. */
  startQueue(items: QueueItem[]): Promise<boolean>;
  resumeQueue(): Promise<void>;
  stopQueue(): Promise<void>;
  clearQueue(): Promise<void>;
  dismissQueueSummary(): Promise<void>;
  /** "ทำต่อ" on paused clips. */
  resumeClips(): Promise<void>;
  removeClip(productId: string): Promise<void>;
  /** The bytes of a finished clip (`<jobId>` or `<jobId>.overlay`), for the player. */
  readClip(videoId: string): Promise<Uint8Array | null>;
  /** Shows the clip's file in Finder. */
  revealClip(productId: string): Promise<void>;

  autopilot(): Promise<AutopilotView>;
  /** `enabled: true` is the owner's standing consent to paid clips within the daily limits. */
  setAutopilot(patch: Partial<AutopilotSettings>): Promise<AutopilotView>;
  onAutopilotChanged(cb: (v: AutopilotView) => void): () => void;

  onOverlayRequest(cb: (job: OverlayJob) => void): () => void;
  sendOverlayResult(outcome: OverlayOutcome): Promise<void>;
}
