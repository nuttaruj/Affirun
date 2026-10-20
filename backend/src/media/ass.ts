export interface Caption {
  start: number;
  end: number;
  text: string;
}

export const DEFAULT_FONT_FILE = "/System/Library/Fonts/Supplemental/SukhumvitSet.ttc";
export const DEFAULT_FONT_FAMILY = "Sukhumvit Set";

/** Escape text for an ASS Dialogue line: override braces, backslashes, newlines. */
export function escapeAss(text: string): string {
  // ASS has no backslash escape, so a literal one becomes the fullwidth look-alike;
  // libass renders "\{" as a literal brace and a lone "}" outside an override block as-is.
  return text
    .replace(/\\/g, "＼")
    .replace(/\{/g, "\\{")
    .replace(/\r\n|\r|\n/g, "\\N");
}

function ts(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${h}:${p(m)}:${p(s)}.${p(cs % 100)}`;
}

export function buildAss(captions: Caption[], fontFamily: string = DEFAULT_FONT_FAMILY): string {
  const family = fontFamily.replace(/[,\r\n]/g, " ");
  const head = [
    "[Script Info]",
    "ScriptType: v4.00+",
    "PlayResX: 720",
    "PlayResY: 1280",
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,${family},52,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,1,2,60,60,220,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const lines = captions.map((c) => `Dialogue: 0,${ts(c.start)},${ts(c.end)},Default,,0,0,0,,${escapeAss(c.text)}`);
  return [...head, ...lines, ""].join("\n");
}
