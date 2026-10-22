import { contextBridge, ipcRenderer } from "electron";
import { CH, type AffirunApi } from "../core/ipc";

const subscribe =
  <T>(channel: string) =>
  (cb: (v: T) => void) => {
    const h = (_e: unknown, v: T) => cb(v);
    ipcRenderer.on(channel, h);
    return () => {
      ipcRenderer.removeListener(channel, h);
    };
  };

const api: AffirunApi = {
  listProducts: () => ipcRenderer.invoke(CH.productsList),
  onProductsChanged: subscribe(CH.productsChanged),
  logout: (platform) => ipcRenderer.invoke(CH.sessionLogout, platform),
  selectTab: (platform) => ipcRenderer.invoke(CH.tabSelect, platform),
  tabsState: () => ipcRenderer.invoke(CH.tabsState),
  onTabsState: subscribe(CH.tabsState),
};

contextBridge.exposeInMainWorld("affirun", api);
