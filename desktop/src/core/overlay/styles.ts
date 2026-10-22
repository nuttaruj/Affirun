import type { TextStyle } from "../style/catalog";
import type { Entrance, ExitKind, Idle } from "./motion";

/** Colours are #rrggbb so they can be mixed for the keyword pulse. */
export interface TextFace {
  fill: string;
  /** Bottom colour of a two-tone / gradient fill; null for a flat fill. */
  fill2: string | null;
  /** Keyword pulse colour. */
  accent: string;
  /** Outline; null for none. */
  stroke: string | null;
  /** Outline width as a fraction of the font size. */
  strokeEm: number;
}

export type BoxShape = "rounded" | "pill" | "sharp";

export interface Sticker {
  /** #rrggbb */
  fill: string;
  fillAlpha: number;
  /** Border colour; null for none. */
  border: string | null;
  shape: BoxShape;
}

export type IconKind = "check" | "star" | "flame";

/** How one text style looks and moves. Sizes are fractions of the frame width so any resolution gets the same look. */
export interface OverlayLook {
  title: TextFace;
  callout: TextFace;
  /** Box behind each callout; null draws bare text. */
  sticker: Sticker | null;
  /** Starburst behind the title: its fill and rim colours, or null. */
  burst: { fill: string; rim: string } | null;
  /** Colour of the glow around the text; null for a plain drop shadow. */
  glow: string | null;
  arrow: string;
  icon: IconKind | null;
  enter: Entrance;
  exit: ExitKind;
  idle: Idle;
  /** Extra zoom of the title at its first instant. */
  punch: number;
  titleSize: number;
  calloutSize: number;
}

const LOOKS: Record<Exclude<TextStyle, "none">, OverlayLook> = {
  minimal: {
    title: { fill: "#ffffff", fill2: null, accent: "#ffe27a", stroke: "#000000", strokeEm: 0.15 },
    callout: { fill: "#ffffff", fill2: null, accent: "#ffe27a", stroke: "#000000", strokeEm: 0.1 },
    sticker: null,
    burst: null,
    glow: null,
    arrow: "#ffffff",
    icon: null,
    enter: "fade",
    exit: "fade",
    idle: "float",
    punch: 0.06,
    titleSize: 0.075,
    calloutSize: 0.06,
  },
  promo: {
    title: { fill: "#fff200", fill2: "#ff9a00", accent: "#ffffff", stroke: "#d6001c", strokeEm: 0.17 },
    callout: { fill: "#1b1b1b", fill2: null, accent: "#d6001c", stroke: null, strokeEm: 0 },
    sticker: { fill: "#ffffff", fillAlpha: 0.97, border: "#d6001c", shape: "rounded" },
    burst: { fill: "#d6001c", rim: "#fff200" },
    glow: null,
    arrow: "#fff200",
    icon: "flame",
    enter: "pop",
    exit: "scale",
    idle: "wiggle",
    punch: 0.28,
    titleSize: 0.085,
    calloutSize: 0.068,
  },
  cute: {
    title: { fill: "#ff5c9a", fill2: "#ff9ec4", accent: "#ffffff", stroke: "#ffffff", strokeEm: 0.16 },
    callout: { fill: "#e63f86", fill2: null, accent: "#8a5cff", stroke: null, strokeEm: 0 },
    sticker: { fill: "#fff0f6", fillAlpha: 0.96, border: "#ff9ec4", shape: "pill" },
    burst: null,
    glow: null,
    arrow: "#ff5c9a",
    icon: "star",
    enter: "bounce",
    exit: "scale",
    idle: "wiggle",
    punch: 0.15,
    titleSize: 0.078,
    calloutSize: 0.062,
  },
  premium: {
    title: { fill: "#f3dca2", fill2: "#b88a2e", accent: "#ffffff", stroke: "#101010", strokeEm: 0.09 },
    callout: { fill: "#e9cf94", fill2: null, accent: "#ffffff", stroke: null, strokeEm: 0 },
    sticker: { fill: "#101010", fillAlpha: 0.82, border: "#d4af63", shape: "sharp" },
    burst: null,
    glow: null,
    arrow: "#d4af63",
    icon: null,
    enter: "fadeUp",
    exit: "fade",
    idle: "float",
    punch: 0.08,
    titleSize: 0.07,
    calloutSize: 0.056,
  },
  clean: {
    title: { fill: "#ffffff", fill2: null, accent: "#ffd400", stroke: "#1b1b1b", strokeEm: 0.17 },
    callout: { fill: "#1b1b1b", fill2: null, accent: "#1b1b1b", stroke: null, strokeEm: 0 },
    sticker: { fill: "#ffffff", fillAlpha: 0.96, border: null, shape: "rounded" },
    burst: null,
    glow: null,
    arrow: "#ffffff",
    icon: "check",
    enter: "slide",
    exit: "fade",
    idle: "none",
    punch: 0.1,
    titleSize: 0.072,
    calloutSize: 0.058,
  },
  neon: {
    title: { fill: "#ffffff", fill2: null, accent: "#ff4fd8", stroke: "#00e5ff", strokeEm: 0.15 },
    callout: { fill: "#ffffff", fill2: null, accent: "#ff4fd8", stroke: "#00e5ff", strokeEm: 0.05 },
    sticker: { fill: "#04121c", fillAlpha: 0.6, border: "#00e5ff", shape: "rounded" },
    burst: null,
    glow: "#00e5ff",
    arrow: "#00e5ff",
    icon: null,
    enter: "flicker",
    exit: "fade",
    idle: "float",
    punch: 0.1,
    titleSize: 0.08,
    calloutSize: 0.064,
  },
};

/** The look of a text style, or null for "none" (nothing is drawn). */
export const lookOf = (style: TextStyle): OverlayLook | null => (style === "none" ? null : LOOKS[style]);
