import { HttpError } from "../http/core";
import { createGeminiClient } from "./http";

export const KEY_TEST_TIMEOUT_MS = 15_000;

export type KeyTestResult = { ok: true } | { ok: false; error: string };

/** The key goes only in the x-goog-api-key header (createGeminiClient); messages are fixed Thai text and never echo the key, the URL or the response. */
export async function testGeminiKey(key: string, fetchImpl?: typeof fetch): Promise<KeyTestResult> {
  const k = key.trim();
  if (!k) return { ok: false, error: "ยังไม่ได้ใส่ key" };
  try {
    await createGeminiClient({ apiKey: k, fetchImpl, timeoutMs: KEY_TEST_TIMEOUT_MS }).json("GET", "/models?pageSize=1");
    return { ok: true };
  } catch (e) {
    if (!(e instanceof HttpError)) return { ok: false, error: "เชื่อมต่อ Gemini ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่" };
    if (e.status === 400 || e.status === 401 || e.status === 403) return { ok: false, error: "key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน" };
    if (e.status === 429) return { ok: false, error: "Gemini จำกัดจำนวนคำขอ ลองใหม่ภายหลัง" };
    return { ok: false, error: `Gemini ตอบ HTTP ${e.status}` };
  }
}
