import type { AffirunApi } from "../core/ipc";

declare global {
  interface Window {
    affirun: AffirunApi;
  }
}
