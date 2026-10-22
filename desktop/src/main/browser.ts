import { BrowserWindow, WebContentsView, session, type Session } from "electron";
import { planViews, type Page } from "../core/layout";
import { PLATFORMS, START_URL, partitionFor, type Platform } from "../core/platforms";
import { logoutPlatform } from "./logout";

const isHttps = (url: string) => /^https:\/\//i.test(url);

/** Camera, microphone, notifications, geolocation and the rest: asked or checked, the answer is no. */
export function denyPermissions(ses: Session): void {
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
}

/**
 * One WebContentsView per platform, each with its own persistent session.
 * No user agent override, no injected scripts, no bridge into the page: it runs exactly as in a normal browser.
 */
export class EmbeddedBrowser {
  readonly views = new Map<Platform, WebContentsView>();
  active: Platform = "shopee";
  page: Page = "products";

  constructor(private readonly win: BrowserWindow) {
    for (const platform of PLATFORMS) {
      const ses = session.fromPartition(partitionFor(platform));
      denyPermissions(ses);
      const view = new WebContentsView({
        webPreferences: { partition: partitionFor(platform), sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const wc = view.webContents;
      wc.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) wc.loadURL(url).catch(() => undefined);
        return { action: "deny" };
      });
      wc.on("will-navigate", (e, url) => {
        if (!isHttps(url)) e.preventDefault();
      });
      wc.on("will-redirect", (e, url) => {
        if (!isHttps(url)) e.preventDefault();
      });
      this.views.set(platform, view);
      wc.loadURL(START_URL[platform]).catch(() => undefined);
    }
    this.select(this.active);
    win.on("resize", () => this.layout());
  }

  view(platform: Platform): WebContentsView {
    const v = this.views.get(platform);
    if (!v) throw new Error(`unknown platform ${platform}`);
    return v;
  }

  select(platform: Platform): void {
    this.active = platform;
    for (const [p, v] of this.views) {
      if (p === platform) {
        if (!this.win.contentView.children.includes(v)) this.win.contentView.addChildView(v);
      } else if (this.win.contentView.children.includes(v)) {
        this.win.contentView.removeChildView(v);
      }
    }
    this.layout();
  }

  /** The page the renderer shows; only "account" makes the browser visible. */
  setPage(page: Page): void {
    this.page = page;
    this.layout();
  }

  layout(): void {
    const { width, height } = this.win.getContentBounds();
    for (const plan of planViews(this.page, this.active, { width, height })) {
      if (plan.attached) this.view(plan.platform).setBounds(plan.bounds);
    }
  }

  logout(platform: Platform): Promise<void> {
    return logoutPlatform(platform, (p) => session.fromPartition(p), (url) => this.view(platform).webContents.loadURL(url));
  }
}
