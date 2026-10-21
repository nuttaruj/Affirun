export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** `data:<mime>;base64,<data>` split into its parts (the shape Gemini's inlineData and Interactions inputs want). */
export function parseDataUri(uri: string): { mimeType: string; data: string } {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(uri);
  if (!m) throw new Error("image is not a base64 data URI");
  return { mimeType: m[1]!, data: m[2]! };
}
