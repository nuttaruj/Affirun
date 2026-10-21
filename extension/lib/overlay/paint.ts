import { mixStep } from "./color";
import type { AnimState } from "./motion";
import type { LabelPlan } from "./plan";
import type { IconKind, OverlayLook } from "./styles";

export { mixHex, rgba } from "./color";

type Ctx = OffscreenCanvasRenderingContext2D;

const NO_DASH: number[] = [];
/** Arrow strokes: a dark underlay first, then the colour (null = the look's arrow colour). */
const ARROW_PASSES: readonly (readonly [string | null, number])[] = [["rgba(0,0,0,0.45)", 0.6], [null, 0]];

/** Colour pulse of the keyword, 0..1, one beat per 1.2 s. */
export const pulseOf = (localSec: number): number => 0.5 + 0.5 * Math.sin((2 * Math.PI * localSec) / 1.2);

function textShadow(g: Ctx, glow: string | null, size: number): void {
  g.shadowColor = glow ?? "rgba(0,0,0,0.5)";
  g.shadowBlur = glow ? size * 0.45 : size * 0.14;
  g.shadowOffsetY = glow ? 0 : size * 0.07;
}

function drawIcon(g: Ctx, kind: IconKind, x: number, y: number, s: number, badge: string): void {
  const u = s / 2;
  g.save();
  g.translate(x, y);
  g.fillStyle = badge;
  g.beginPath();
  g.arc(0, 0, u, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = "#ffffff";
  g.strokeStyle = "#ffffff";
  g.lineCap = "round";
  g.lineJoin = "round";
  if (kind === "check") {
    g.lineWidth = s * 0.13;
    g.beginPath();
    g.moveTo(-0.45 * u, 0.02 * u);
    g.lineTo(-0.12 * u, 0.36 * u);
    g.lineTo(0.5 * u, -0.34 * u);
    g.stroke();
  } else if (kind === "star") {
    g.beginPath();
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
      const r = (i % 2 === 0 ? 0.68 : 0.28) * u;
      if (i === 0) g.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      else g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
    }
    g.closePath();
    g.fill();
  } else {
    g.beginPath();
    g.moveTo(0.05 * u, -0.72 * u);
    g.bezierCurveTo(0.55 * u, -0.2 * u, 0.6 * u, 0.3 * u, 0, 0.62 * u);
    g.bezierCurveTo(-0.6 * u, 0.3 * u, -0.5 * u, -0.1 * u, -0.2 * u, -0.3 * u);
    g.bezierCurveTo(-0.15 * u, -0.1 * u, 0, -0.1 * u, 0.05 * u, -0.72 * u);
    g.closePath();
    g.fill();
  }
  g.restore();
}

/**
 * Draws one label at one instant. All geometry comes from the precomputed plan; per frame this only sets a transform and draws.
 * `localSec` is the time since the label started (for the keyword pulse).
 */
export function paintLabel(g: Ctx, p: LabelPlan, look: OverlayLook, st: AnimState, localSec: number, font: (px: number) => string): void {
  if (st.phase === "hidden" || st.alpha <= 0) return;
  const W = g.canvas.width;
  const isTitle = p.label.kind === "title";
  const face = isTitle ? look.title : look.callout;
  const { size, boxW, boxH } = p;
  const sticker = isTitle ? null : look.sticker;

  g.save();
  g.globalAlpha = st.alpha;
  g.translate(p.cx + st.dx * W, p.cy + st.dy * W);
  g.rotate(p.tilt + st.rot);
  g.scale(st.scale, st.scale);

  if (p.burst && look.burst) {
    g.beginPath();
    for (let k = 0; k < p.burst.length; k += 2) {
      if (k === 0) g.moveTo(p.burst[k]!, p.burst[k + 1]!);
      else g.lineTo(p.burst[k]!, p.burst[k + 1]!);
    }
    g.closePath();
    g.lineJoin = "round";
    g.shadowColor = "rgba(0,0,0,0.35)";
    g.shadowBlur = size * 0.2;
    g.shadowOffsetY = size * 0.08;
    g.fillStyle = look.burst.fill;
    g.fill();
    g.shadowColor = "transparent";
    g.lineWidth = Math.max(2, size * 0.06);
    g.strokeStyle = look.burst.rim;
    g.stroke();
  }

  if (sticker) {
    const radius = sticker.shape === "pill" ? boxH / 2 : sticker.shape === "rounded" ? boxH * 0.28 : boxH * 0.06;
    g.shadowColor = look.glow ?? "rgba(0,0,0,0.4)";
    g.shadowBlur = look.glow ? size * 0.4 : size * 0.22;
    g.shadowOffsetY = look.glow ? 0 : size * 0.1;
    g.fillStyle = p.stickerFill ?? sticker.fill;
    g.beginPath();
    g.roundRect(-boxW / 2, -boxH / 2, boxW, boxH, radius);
    g.fill();
    g.shadowColor = "transparent";
    if (sticker.border) {
      g.lineWidth = Math.max(2, size * 0.06);
      g.strokeStyle = sticker.border;
      g.stroke();
    }
  }

  if (p.arrow && st.arrow > 0) {
    const a = p.arrow;
    const len = a.dash[0]!;
    g.lineCap = "round";
    g.lineJoin = "round";
    for (const [color, k] of ARROW_PASSES) {
      g.strokeStyle = color ?? look.arrow;
      g.lineWidth = a.width + (k > 0 ? Math.max(2, a.width * k) : 0);
      g.setLineDash(a.dash);
      g.lineDashOffset = len * (1 - st.arrow);
      g.beginPath();
      g.moveTo(a.x0, a.y0);
      g.quadraticCurveTo(a.cx, a.cy, a.x1, a.y1);
      g.stroke();
    }
    g.setLineDash(NO_DASH);
    if (st.arrow > 0.85) {
      g.globalAlpha = st.alpha * Math.min(1, (st.arrow - 0.85) / 0.15);
      for (const [color, k] of ARROW_PASSES) {
        g.strokeStyle = color ?? look.arrow;
        g.lineWidth = a.width + (k > 0 ? Math.max(2, a.width * k) : 0);
        g.beginPath();
        g.moveTo(a.head[0], a.head[1]);
        g.lineTo(a.x1, a.y1);
        g.lineTo(a.head[2], a.head[3]);
        g.stroke();
      }
      g.globalAlpha = st.alpha;
    }
  }

  if (p.icon && look.icon) drawIcon(g, look.icon, p.icon.x, 0, p.icon.size, sticker?.border ?? face.fill);

  g.font = font(size);
  g.textBaseline = "middle";
  g.textAlign = "left";
  g.lineJoin = "round";
  g.miterLimit = 2;
  if (face.stroke) {
    textShadow(g, look.glow, size);
    g.strokeStyle = face.stroke;
    g.lineWidth = p.strokePx;
    for (const piece of p.pieces) g.strokeText(piece.text, p.textX + piece.x, 0);
    g.shadowColor = "transparent";
  }
  let fill: string | CanvasGradient = face.fill;
  if (face.fill2) {
    // Same canvas for the whole clip, and the gradient is in the label's own coordinates, so one is enough.
    if (!p.gradient.fill) {
      const grad = g.createLinearGradient(0, -size * 0.55, 0, size * 0.55);
      grad.addColorStop(0, face.fill);
      grad.addColorStop(1, face.fill2);
      p.gradient.fill = grad;
    }
    fill = p.gradient.fill;
  }
  if (!face.stroke && !sticker) textShadow(g, look.glow, size);
  const pulse = pulseOf(localSec);
  for (const piece of p.pieces) {
    g.fillStyle = piece.keyword ? mixStep(face.fill, face.accent, pulse) : fill;
    g.fillText(piece.text, p.textX + piece.x, 0);
  }
  g.restore();
}
