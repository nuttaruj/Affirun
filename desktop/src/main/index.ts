import { join } from "node:path";
import { BrowserWindow, app, ipcMain, session, type IpcMainInvokeEvent } from "electron";
import { CH, type TabsState } from "../core/ipc";
import { isPlatform } from "../core/platforms";
import { ProductStore } from "../core/store/productStore";
import { EmbeddedBrowser, denyPermissions } from "./browser";
import { ListCapture } from "./capture";
import { applyDevCsp } from "./csp";
import { nodeFileIO } from "./fileStore";

let win: BrowserWindow | null = null;

async function createWindow(): Promise<void> {
  denyPermissions(session.defaultSession);
  if (process.env["ELECTRON_RENDERER_URL"]) applyDevCsp(session.defaultSession);
  const store = new ProductStore(nodeFileIO(join(app.getPath("userData"), "products.json")));
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    webPreferences: { preload: join(__dirname, "../preload/index.js"), contextIsolation: true, nodeIntegration: false, sandbox: true },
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
  const pushProducts = async () => wc.send(CH.productsChanged, await store.snapshot());
  const setNotice = (t: string | null) => {
    notice = t;
    pushTabs();
  };

  const trusted = (e: IpcMainInvokeEvent) => e.sender === wc;
  ipcMain.handle(CH.productsList, (e) => {
    if (!trusted(e)) throw new Error("untrusted sender");
    return store.snapshot();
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
  ipcMain.handle(CH.sessionLogout, async (e, platform: unknown) => {
    if (!trusted(e) || !isPlatform(platform)) throw new Error("rejected");
    await browser.logout(platform);
    setNotice(`ออกจากระบบ ${platform} แล้ว`);
  });

  const shopee = browser.view("shopee").webContents;
  const capture = new ListCapture({
    debugger: shopee.debugger,
    onProducts: async (products) => {
      await store.upsert(products);
      await pushProducts();
    },
    onNotice: (t) => setNotice(t),
  });
  // A detach (renderer crash, DevTools) leaves capture off; every finished load re-attaches if needed, so a reload brings it back.
  const ensureCapture = () => {
    if (shopee.isDestroyed()) return;
    capture.start().then(
      () => undefined,
      () => setNotice("เชื่อมการอ่านข้อมูลหน้า Shopee ไม่สำเร็จ"),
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
