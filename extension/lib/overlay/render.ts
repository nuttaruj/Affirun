import { BlobSource, BufferTarget, Conversion, Input, MP4, Mp4OutputFormat, Output, canEncodeVideo } from "mediabunny";
import latinUrl from "../../assets/fonts/noto-sans-thai-latin-700-normal.woff2?url";
import thaiUrl from "../../assets/fonts/noto-sans-thai-thai-700-normal.woff2?url";
import type { Overlay } from "../plan/schema";
import type { TextStyle } from "../style/catalog";
import { assertHasVideo, assertWholeClip } from "./guard";
import { activeLabel, boxX, fitFontSize, layoutOverlay, type Label } from "./layout";
import { lookOf } from "./styles";

export interface OverlayRequest {
  /** The raw MP4 as stored. */
  blob: Blob;
  overlay: Overlay;
  textStyle: TextStyle;
}

/** Burns the overlay into the clip and returns the new MP4. Throws when it cannot; sends nothing over the network. */
export type OverlayRenderer = (req: OverlayRequest) => Promise<Blob>;

const FAMILY = "AffirunThai";
const THAI_RANGE = "U+0E01-0E5B,U+200C-200D,U+25CC";
const LATIN_RANGE = "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";

let fontReady: Promise<void> | undefined;

/** The packaged font, loaded and registered before the first frame is drawn. Files come from the extension itself. */
function loadFont(): Promise<void> {
  fontReady ??= (async () => {
    const faces = [new FontFace(FAMILY, `url(${thaiUrl})`, { weight: "700", unicodeRange: THAI_RANGE }), new FontFace(FAMILY, `url(${latinUrl})`, { weight: "700", unicodeRange: LATIN_RANGE })];
    await Promise.all(faces.map((f) => f.load()));
    for (const f of faces) document.fonts.add(f);
  })().catch((e) => {
    fontReady = undefined;
    throw e;
  });
  return fontReady;
}

export const renderOverlay: OverlayRenderer = async ({ blob, overlay, textStyle }) => {
  const look = lookOf(textStyle);
  if (!look) throw new Error("ไม่มีสไตล์ตัวหนังสือ");
  await loadFont();

  const input = new Input({ source: new BlobSource(blob), formats: [MP4] });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("ไม่พบภาพในคลิป");
    // The real size: an encoder can accept 1280x720 and still refuse this clip's size.
    if (!(await canEncodeVideo("avc", { width: track.displayWidth, height: track.displayHeight }))) throw new Error("เครื่องนี้เข้ารหัสวิดีโอ H.264 ไม่ได้");
    const labels = layoutOverlay(await input.computeDuration(), overlay);
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    let ctx: OffscreenCanvasRenderingContext2D | null = null;
    /** Timestamp of the first frame: label times are measured from it, so a clip that does not start at 0 still lines up. */
    let t0: number | undefined;
    /** Font size and text width of a label, measured once (the text and the canvas size do not change). */
    const fits = new Map<Label, { size: number; textW: number }>();
    const font = (px: number) => `700 ${px}px "${FAMILY}", sans-serif`;

    // Audio is left alone: no option that forces a transcode is set on it, so it is copied.
    const conversion = await Conversion.init({
      input,
      output,
      video: {
        codec: "avc",
        process: (sample) => {
          if (!ctx) {
            const c = new OffscreenCanvas(sample.displayWidth, sample.displayHeight).getContext("2d");
            if (!c) throw new Error("canvas ไม่พร้อมใช้งาน");
            ctx = c;
          }
          const g = ctx;
          const w = g.canvas.width;
          sample.draw(g, 0, 0);
          t0 ??= sample.timestamp;
          const label = activeLabel(labels, sample.timestamp - t0);
          if (!label) return g.canvas;

          const base = (label.kind === "title" ? look.titleSize : look.calloutSize) * w;
          const pad = base * 0.45;
          let fit = fits.get(label);
          if (!fit) {
            const size = fitFontSize(
              (px) => {
                g.font = font(px);
                return g.measureText(label.text).width;
              },
              base,
              Math.round(base * 0.4),
              w * 0.86 - pad * 2,
            );
            g.font = font(size);
            fit = { size, textW: g.measureText(label.text).width };
            fits.set(label, fit);
          }
          const { size, textW } = fit;
          g.font = font(size);
          g.textBaseline = "middle";
          g.textAlign = "left";
          g.lineJoin = "round";
          const boxW = textW + pad * 2;
          const boxH = size + pad * 1.2;
          const x = boxX(label.side, w, boxW, w * 0.05);
          const y = label.yFrac * g.canvas.height - boxH / 2;

          g.save();
          if (look.box) {
            g.fillStyle = look.box;
            g.beginPath();
            g.roundRect(x, y, boxW, boxH, look.boxRadius * w);
            g.fill();
          }
          if (look.glow) {
            g.shadowColor = look.glow;
            g.shadowBlur = size * 0.35;
          }
          if (look.stroke) {
            g.strokeStyle = look.stroke;
            g.lineWidth = Math.max(2, size * 0.12);
            g.strokeText(label.text, x + pad, y + boxH / 2);
          }
          g.fillStyle = look.fill;
          g.fillText(label.text, x + pad, y + boxH / 2);
          g.restore();
          return g.canvas;
        },
      },
    });
    assertWholeClip(conversion);
    await conversion.execute();
    const buf = output.target.buffer;
    if (!buf) throw new Error("ไม่ได้ไฟล์ผลลัพธ์");
    const result = new Blob([buf], { type: "video/mp4" });
    const check = new Input({ source: new BlobSource(result), formats: [MP4] });
    try {
      assertHasVideo((await check.getPrimaryVideoTrack()) ? 1 : 0);
    } finally {
      check.dispose();
    }
    return result;
  } finally {
    input.dispose();
  }
};
