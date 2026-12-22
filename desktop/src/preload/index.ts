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
  setPage: (page) => ipcRenderer.invoke(CH.pageSet, page),
  startScan: () => ipcRenderer.invoke(CH.scanStart),
  stopScan: () => ipcRenderer.invoke(CH.scanStop),
  scanState: () => ipcRenderer.invoke(CH.scanState),
  onScanState: subscribe(CH.scanState),

  getSettings: () => ipcRenderer.invoke(CH.settingsGet),
  setProvider: (p) => ipcRenderer.invoke(CH.settingsProvider, p),
  setOpenRouterModel: (id) => ipcRenderer.invoke(CH.settingsModel, id),
  setClipDefaults: (d) => ipcRenderer.invoke(CH.settingsDefaults, d),
  setKey: (kind, value) => ipcRenderer.invoke(CH.keySet, kind, value),
  clearKey: (kind) => ipcRenderer.invoke(CH.keyClear, kind),
  testGeminiKey: () => ipcRenderer.invoke(CH.keyTest),
  loadModels: () => ipcRenderer.invoke(CH.modelsLoad),

  clipsMount: () => ipcRenderer.invoke(CH.clipsMount),
  clipsState: () => ipcRenderer.invoke(CH.clipsState),
  onClipsChanged: subscribe(CH.clipsChanged),
  confirmClip: (req) => ipcRenderer.invoke(CH.clipsConfirm, req),
  startQueue: (items) => ipcRenderer.invoke(CH.clipsStartQueue, items),
  resumeQueue: () => ipcRenderer.invoke(CH.clipsResumeQueue),
  stopQueue: () => ipcRenderer.invoke(CH.clipsStopQueue),
  clearQueue: () => ipcRenderer.invoke(CH.clipsClearQueue),
  dismissQueueSummary: () => ipcRenderer.invoke(CH.clipsDismissSummary),
  resumeClips: () => ipcRenderer.invoke(CH.clipsResume),
  removeClip: (productId) => ipcRenderer.invoke(CH.clipsRemove, productId),
  readClip: (videoId) => ipcRenderer.invoke(CH.clipsRead, videoId),
  revealClip: (productId) => ipcRenderer.invoke(CH.clipsReveal, productId),

  autopilot: () => ipcRenderer.invoke(CH.autopilotGet),
  setAutopilot: (patch) => ipcRenderer.invoke(CH.autopilotSet, patch),
  onAutopilotChanged: subscribe(CH.autopilotChanged),

  onOverlayRequest: subscribe(CH.overlayRequest),
  sendOverlayResult: (outcome) => ipcRenderer.invoke(CH.overlayResult, outcome),
};

contextBridge.exposeInMainWorld("affirun", api);
