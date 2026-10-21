import type { TextStyle } from "../style/catalog";

/** How one text style looks. Sizes are fractions of the frame width so any resolution gets the same look. */
export interface OverlayLook {
  fill: string;
  /** Outline around the glyphs; null for none. */
  stroke: string | null;
  /** Background box; null draws bare text. */
  box: string | null;
  boxRadius: number;
  /** Glow or shadow colour; null for none. */
  glow: string | null;
  titleSize: number;
  calloutSize: number;
}

const LOOKS: Record<Exclude<TextStyle, "none">, OverlayLook> = {
  minimal: { fill: "#ffffff", stroke: "#000000", box: null, boxRadius: 0, glow: "rgba(0,0,0,0.5)", titleSize: 0.075, calloutSize: 0.06 },
  promo: { fill: "#fff200", stroke: "#d6001c", box: "rgba(214,0,28,0.92)", boxRadius: 0.012, glow: null, titleSize: 0.085, calloutSize: 0.068 },
  cute: { fill: "#ff5c9a", stroke: "#ffffff", box: "rgba(255,255,255,0.88)", boxRadius: 0.05, glow: null, titleSize: 0.078, calloutSize: 0.062 },
  premium: { fill: "#e9cf94", stroke: null, box: "rgba(16,16,16,0.78)", boxRadius: 0.006, glow: null, titleSize: 0.07, calloutSize: 0.056 },
  clean: { fill: "#1b1b1b", stroke: null, box: "rgba(255,255,255,0.9)", boxRadius: 0.02, glow: null, titleSize: 0.072, calloutSize: 0.058 },
  neon: { fill: "#ffffff", stroke: "#00e5ff", box: null, boxRadius: 0, glow: "#00e5ff", titleSize: 0.08, calloutSize: 0.064 },
};

/** The look of a text style, or null for "none" (nothing is drawn). */
export const lookOf = (style: TextStyle): OverlayLook | null => (style === "none" ? null : LOOKS[style]);
