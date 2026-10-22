import type { AffirunApi } from "../core/ipc";
import { renderOverlay } from "../core/overlay/render";

/**
 * Answers the main process's "put this text on this clip" requests. WebCodecs (mediabunny) only exists here, in Chromium's renderer;
 * the clip's bytes arrive over IPC and the finished bytes go back the same way. No network is used, and no key is involved.
 * A failure sends back a bare error flag: nothing about the clip or the error crosses back.
 */
export function listenForOverlay(api: Pick<AffirunApi, "onOverlayRequest" | "sendOverlayResult">, render = renderOverlay): () => void {
  return api.onOverlayRequest((job) => {
    void (async () => {
      try {
        const out = await render({ blob: new Blob([new Uint8Array(job.bytes)], { type: "video/mp4" }), overlay: job.overlay, textStyle: job.textStyle });
        await api.sendOverlayResult({ id: job.id, bytes: new Uint8Array(await out.arrayBuffer()) });
      } catch {
        await api.sendOverlayResult({ id: job.id, error: true }).catch(() => undefined);
      }
    })();
  });
}
