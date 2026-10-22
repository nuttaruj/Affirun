import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

// The built renderer loads only its own files. The dev server needs inline scripts and a websocket, so the policy is build-only.
const csp = {
  name: "affirun-csp",
  apply: "build" as const,
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; media-src blob:" },
      injectTo: "head-prepend" as const,
    },
  ],
};

export default defineConfig({
  main: { build: { rollupOptions: { input: { index: resolve("src/main/index.ts") } } } },
  preload: { build: { rollupOptions: { input: { index: resolve("src/preload/index.ts") } } } },
  renderer: {
    root: resolve("src/renderer"),
    build: { rollupOptions: { input: { index: resolve("src/renderer/index.html") } } },
    plugins: [react(), csp],
  },
});
