import { join } from "node:path";
import { BrowserWindow, app, ipcMain, powerSaveBlocker, safeStorage, session, shell, type IpcMainInvokeEvent } from "electron";
import { clipCooldowns } from "../core/clip/cooldown";
import { isSafeVideoId } from "../core/clip/db";
import { CH, type TabsState } from "../core/ipc";
import { isPage } from "../core/layout";
import { isPlatform } from "../core/platforms";
import { ProductStore } from "../core/store/productStore";
import { EmbeddedBrowser, denyPermissions } from "./browser";
import { ListCapture } from "./capture";
import { createFileClipDb } from "./clips";
import { createClipService } from "./clipService";
import { createImageSource } from "../core/images";
import { applyDevCsp } from "./csp";
import { nodeFileIO } from "./fileStore";
import { KeyStore } from "./keys";
import { STOP_TEXT, Scanner } from "./scan";
import { createPageDriver } from "./scanDriver";
import { OverlayBridge } from "./overlayBridge";
import { fileQueueArea } from "./queue";
import { SettingsStore } from "./settings";

/** Longer than any normal round: a page that never answers must not hold the autopilot for ever. */
const SCAN_LIMIT_MS = 10 * 60_000;
const CAPTURE_FAILED = "เชื่อมการอ่านข้อมูลหน้า Shopee ไม่สำเร็จ";
let win: BrowserWindow | null = null;

async function createWindow(): Promise<void> {
  denyPermissions(session.defaultSession);
  if (process.env["ELECTRON_RENDERER_URL"]) applyDevCsp(session.defaultSession);
  const userData = app.getPath("userData");
  const store = new ProductStore(nodeFileIO(join(userData, "products.json")));
  // API keys live in main only: encrypted with the macOS Keychain (safeStorage), never in a plain file, never sent to the renderer.
  const keys = new KeyStore(nodeFileIO(join(userData, "keys.json")), {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain),
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher)),
  });
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    webPreferences: { preload: join(__dirname, "../preload/index.js"), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  const main = win;
  const wc = main.webContents;
  // The Affirun UI never loads or navigates to an external URL.
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (e) => e.preventDefault());

  const browser = new EmbeddedBrowser(main);
  let notice: string | null = null;
  const tabsState = (): TabsState => ({ active: browser.active, notice });
  const pushTabs = () => wc.send(CH.tabsState, tabsState());
  const clipDb = createFileClipDb({ root: userData, products: () => store.list(), scrub: (t) => keys.scrub(t) });
  /** Ranked products; a product made into a clip stays in the list, flagged with the time from the clip jobs. */
  const rankedProducts = async () => store.snapshot(await clipCooldowns(clipDb).catch(() => undefined));
  const pushProducts = async () => wc.send(CH.productsChanged, await rankedProducts());
  const setNotice = (t: string | null) => {
    notice = t;
    pushTabs();
  };

  const trusted = (e: IpcMainInvokeEvent) => e.sender === wc;
  ipcMain.handle(CH.productsList, (e) => {
    if (!trusted(e)) throw new Error("untrusted sender");
    return rankedProducts();
  });
  ipcMain.handle(CH.tabsState, (e) => {
    if (!trusted(e)) throw new Error("untrusted sender");
    return tabsState();
  });
  ipcMain.handle(CH.tabSelect, (e, platform: unknown) => {
    if (!trusted(e) || !isPlatform(platform)) throw new Error("rejected");
    browser.select(platform);
    pushTabs();
  });
  ipcMain.handle(CH.pageSet, (e, page: unknown) => {
    if (!trusted(e) || !isPage(page)) throw new Error("rejected");
    browser.setPage(page);
  });
  ipcMain.handle(CH.sessionLogout, async (e, platform: unknown) => {
    if (!trusted(e) || !isPlatform(platform)) throw new Error("rejected");
    await browser.logout(platform);
    setNotice(`ออกจากระบบ ${platform} แล้ว`);
  });

  // Clips: the engine and every paid request run here; WebCodecs (the text on the clip) runs in the renderer, over IPC.
  const bridge = new OverlayBridge((job) => {
    if (wc.isDestroyed() || wc.isLoading()) return false;
    wc.send(CH.overlayRequest, job);
    return true;
  });
  /** Keeps the Mac from sleeping while the autopilot is on (the screen may still turn off). */
  let awake: number | null = null;
  const keepAwake = (on: boolean) => {
    if (on && awake === null) awake = powerSaveBlocker.start("prevent-app-suspension");
    else if (!on && awake !== null) {
      powerSaveBlocker.stop(awake);
      awake = null;
    }
  };
  /** One scan round, start to end; resolves with why it ended. */
  const runScan = async (): Promise<string | null> => {
    browser.select("shopee");
    pushTabs();
    try {
      await capture.start();
    } catch {
      setNotice(CAPTURE_FAILED);
      return CAPTURE_FAILED;
    }
    await scanner.start();
    return scanner.snapshot().reason;
  };
  const clips = createClipService({
    keys,
    settings: new SettingsStore(nodeFileIO(join(userData, "settings.json"))),
    products: () => store.list(),
    db: clipDb,
    queueArea: fileQueueArea(nodeFileIO(join(userData, "queue.json"))),
    renderOverlay: bridge.render,
    images: createImageSource(),
    onChange: (s) => {
      if (!wc.isDestroyed()) wc.send(CH.clipsChanged, s);
    },
    rows: async () => (await rankedProducts()).rows,
    scan: async () => {
      // Never takes the page away from the owner, who may be in the middle of a login.
      if (scanner.snapshot().running || browser.page === "account") return null;
      const limit = setTimeout(() => scanner.stop(), SCAN_LIMIT_MS);
      const reason = await Promise.race([runScan(), new Promise<string>((r) => setTimeout(() => r(STOP_TEXT.timeout!), SCAN_LIMIT_MS + 5000))]).finally(() => clearTimeout(limit));
      return { reason, needsOwner: reason === STOP_TEXT.login || reason === STOP_TEXT.captcha || reason === CAPTURE_FAILED };
    },
    onAutopilot: (v) => {
      keepAwake(v.enabled);
      if (!wc.isDestroyed()) wc.send(CH.autopilotChanged, v);
    },
    onClipped: () => void pushProducts().catch(() => undefined),
    reveal: (videoId) => {
      if (isSafeVideoId(videoId)) shell.showItemInFolder(join(userData, "clips", `${videoId}.mp4`));
    },
  });
  main.on("closed", () => {
    scanner.stop();
    bridge.failAll();
    clips.dispose();
    keepAwake(false);
  });
  // One handler per channel; each checks the sender, and the service checks every argument.
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!trusted(e)) throw new Error("untrusted sender");
      return fn(...args);
    });
  handle(CH.settingsGet, () => clips.settingsView());
  handle(CH.settingsProvider, (p) => clips.setProvider(p));
  handle(CH.settingsModel, (id) => clips.setOpenRouterModel(id));
  handle(CH.settingsDefaults, (d) => clips.setClipDefaults(d));
  handle(CH.keySet, (kind, value) => clips.setKey(kind, value));
  handle(CH.keyClear, (kind) => clips.clearKey(kind));
  handle(CH.keyTest, () => clips.testGeminiKey());
  handle(CH.modelsLoad, () => clips.loadModels());
  handle(CH.clipsMount, () => clips.mount());
  handle(CH.clipsState, () => clips.snapshot());
  handle(CH.clipsConfirm, (req) => clips.confirm(req));
  handle(CH.clipsStartQueue, (items) => clips.startQueue(items));
  handle(CH.clipsResumeQueue, () => clips.resumeQueue());
  handle(CH.clipsStopQueue, () => clips.stopQueue());
  handle(CH.clipsClearQueue, () => clips.clearQueue());
  handle(CH.clipsDismissSummary, () => clips.dismissQueueSummary());
  handle(CH.clipsResume, () => clips.resumeClips());
  handle(CH.clipsRemove, (productId) => clips.removeClip(productId));
  handle(CH.clipsRead, (videoId) => clips.readClip(videoId));
  handle(CH.clipsReveal, (productId) => clips.revealClip(productId));
  handle(CH.scanState, () => scanner.snapshot());
  handle(CH.autopilotGet, () => clips.autopilotView());
  handle(CH.autopilotSet, (patch) => clips.setAutopilot(patch));
  handle(CH.scanStart, () => {
    void runScan();
  });
  handle(CH.scanStop, () => scanner.stop());
  handle(CH.overlayResult, (outcome) => bridge.receive(outcome));

  const shopee = browser.view("shopee").webContents;
  const scanner = new Scanner({
    driver: createPageDriver(shopee),
    knownIds: async () => new Set((await store.list()).map((p) => p.id)),
    onState: (s) => {
      if (!wc.isDestroyed()) wc.send(CH.scanState, s);
    },
  });
  const capture = new ListCapture({
    debugger: shopee.debugger,
    onProducts: async (products) => {
      await store.upsert(products);
      await pushProducts();
    },
    onList: (products, rawCount) => scanner.onList(products, rawCount),
    onNotice: (t) => setNotice(t),
  });
  // A detach (renderer crash, DevTools) leaves capture off; every finished load re-attaches if needed, so a reload brings it back.
  const ensureCapture = () => {
    if (shopee.isDestroyed()) return;
    capture.start().then(
      () => undefined,
      () => setNotice(CAPTURE_FAILED),
    );
  };
  shopee.on("did-finish-load", ensureCapture);
  shopee.on("render-process-gone", () => setNotice("หน้า Shopee หยุดทำงาน โหลดหน้าใหม่เพื่ออ่านข้อมูลต่อ"));
  ensureCapture();

  if (process.env["ELECTRON_RENDERER_URL"]) await main.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  else await main.loadFile(join(__dirname, "../renderer/index.html"));
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
