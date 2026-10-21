export const GEMINI_KEY_FIELD = "geminiKey";
export const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1";

/** The key lives unencrypted in chrome.storage.local on this machine. */
export const KEY_STORAGE_NOTE = "key เก็บไว้ในเครื่องนี้โดยไม่เข้ารหัส (chrome.storage.local) อย่าใช้บนเครื่องที่ไม่ใช่ของคุณ";

type Area = Pick<chrome.storage.StorageArea, "get" | "set">;

export async function getGeminiKey(area: Area = chrome.storage.local): Promise<string> {
  const v = await area.get(GEMINI_KEY_FIELD);
  return typeof v[GEMINI_KEY_FIELD] === "string" ? v[GEMINI_KEY_FIELD] : "";
}

export async function setGeminiKey(key: string, area: Area = chrome.storage.local): Promise<void> {
  await area.set({ [GEMINI_KEY_FIELD]: key.trim() });
}

export type KeyTestResult = { ok: true } | { ok: false; error: string };

/** The key goes only in the x-goog-api-key header; messages are fixed Thai text and never echo the key, the URL or the response. */
export async function testGeminiKey(key: string, fetchImpl: typeof fetch = fetch): Promise<KeyTestResult> {
  const k = key.trim();
  if (!k) return { ok: false, error: "ยังไม่ได้ใส่ key" };
  let res: Response;
  try {
    res = await fetchImpl(MODELS_URL, { method: "GET", headers: { "x-goog-api-key": k } });
  } catch {
    return { ok: false, error: "เชื่อมต่อ Gemini ไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่" };
  }
  if (res.ok) return { ok: true };
  if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, error: "key ไม่ถูกต้องหรือไม่มีสิทธิ์ใช้งาน" };
  if (res.status === 429) return { ok: false, error: "Gemini จำกัดจำนวนคำขอ ลองใหม่ภายหลัง" };
  return { ok: false, error: `Gemini ตอบ HTTP ${res.status}` };
}
