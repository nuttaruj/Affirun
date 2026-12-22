# Affirun

> A macOS app that reads your Shopee Affiliate (Thailand) product offers and makes short Thai product videos with your own Gemini or OpenRouter API key. The UI and this README are in Thai.

แอป Mac สำหรับคนทำ Shopee Affiliate: อ่านรายการสินค้าจากหน้า affiliate ของคุณ จัดอันดับ แล้วสร้างคลิปวิดีโอสั้นภาษาไทยด้วย API key ของคุณเอง

## ทำอะไรได้

- เปิดหน้า Shopee Affiliate ในแอป แล้วอ่านสินค้าล่าสุดรอบละประมาณ 100 ตัว
- จัดอันดับ ค้นหา และกรองสินค้าตามคะแนน ค่าคอม และยอดขาย
- สร้างคลิปแนวตั้ง 9:16 พร้อมเสียงพูดภาษาไทยและตัวหนังสือบนคลิป ความยาว 10, 20 หรือ 30 วินาที (OpenRouter ขึ้นกับโมเดล)
- เลือกฉาก โทนการพูด และตัวละคร หรือสั่งทำหลายคลิปต่อกันเป็นคิว
- เตรียมแคปชันไว้ให้คัดลอก

**ยังทำไม่ได้:** แอปยังไม่โพสต์คลิปให้ คุณต้องนำไฟล์ไปโพสต์เอง

## สิ่งที่ต้องมี

- Mac ชิป Apple Silicon
- Node.js 24 และ pnpm 10
- บัญชี Shopee Affiliate ประเทศไทย
- API key ของ [Gemini](https://aistudio.google.com/apikey) หรือ [OpenRouter](https://openrouter.ai/keys) ที่เปิดการชำระเงินแล้ว

## ติดตั้งและรัน

```bash
git clone https://github.com/nuttaruj/Affirun.git
cd Affirun/desktop
pnpm install
pnpm package
open dist/mac-arm64/Affirun.app
```

ถ้าจะเก็บไว้ใช้ประจำ ให้ลาก `Affirun.app` ไปไว้ในโฟลเดอร์ Applications

ถ้าจะแก้โค้ด ใช้คำสั่งเหล่านี้ในโฟลเดอร์ `desktop`:

```bash
pnpm dev
pnpm test
pnpm typecheck
```

### แอปยังไม่ได้ sign

แอปนี้ยังไม่ได้ sign ด้วย Apple Developer ID และไม่ได้ผ่านการ notarize จาก Apple จึงยังไม่มีไฟล์สำเร็จรูปให้ดาวน์โหลด ให้ build เองจากโค้ดตามขั้นตอนด้านบน ถ้าคุณส่งต่อไฟล์ `.app` ให้เครื่องอื่น macOS อาจเตือนหรือไม่ยอมให้เปิด

## เริ่มใช้งาน

1. หน้า **ตั้งค่า**: เลือกผู้ให้บริการ ใส่ API key แล้วกด **บันทึก** ถ้าใช้ OpenRouter ให้เลือกโมเดลวิดีโอด้วย
2. หน้า **บัญชี**: ล็อกอิน Shopee Affiliate
3. หน้า **สินค้า**: กด **สแกนสินค้า** แล้วกด **สร้างคลิป** ที่สินค้าที่ต้องการ
4. หน้า **คลิป**: ดูผล คัดลอกแคปชัน หรือกด **แสดงไฟล์ใน Finder**

**การสร้างคลิปเสียเงินจริง** ผู้ให้บริการคิดเงินผ่าน key ของคุณ ตัวเลขค่าใช้จ่ายในแอปเป็นค่าประมาณ ไม่ใช่ใบแจ้งหนี้

## API key และข้อมูลของคุณ

- โปรเจกต์นี้ไม่มี key แถมมา ทุกคนใช้ key ของตัวเอง
- key ถูกเข้ารหัสด้วย Electron `safeStorage` ซึ่งใช้ Keychain ของ macOS แล้วเก็บใน `~/Library/Application Support/Affirun/keys.json` ถ้าเครื่องเข้ารหัสไม่ได้ แอปจะไม่บันทึก key
- หลังบันทึก หน้าจอจะเห็นแค่ว่าตั้ง key แล้วหรือยัง ไม่เห็นค่า key ลบได้ด้วยปุ่ม **ลบ key**
- key ถูกส่งไปที่ API ของ Google หรือ OpenRouter เพื่อเรียกใช้งานเท่านั้น
- ชื่อ รายละเอียด และรูปสินค้าที่คุณสั่งทำคลิปจะถูกส่งให้ผู้ให้บริการที่คุณเลือก
- สินค้า คลิป และ session ที่ล็อกอินไว้อยู่ในโฟลเดอร์ `~/Library/Application Support/Affirun` อย่าส่งโฟลเดอร์นี้ให้คนอื่น

## โครงสร้าง

| โฟลเดอร์ | คืออะไร |
|---|---|
| `desktop/` | แอป Mac (Electron, React, TypeScript) เป็นส่วนหลักของโปรเจกต์ |
| `backend/` | เครื่องมือ command line รุ่นแรก ไม่จำเป็นสำหรับแอป Mac และไม่ได้พัฒนาต่อ |

`backend/` อ่าน key จากไฟล์ `backend/.env` ซึ่งเป็นข้อความธรรมดา ไม่ได้เข้ารหัส (ดูตัวอย่างใน `backend/.env.example`)

## ข้อควรรู้

- โปรเจกต์นี้ไม่เกี่ยวข้องกับ Shopee, Google, OpenRouter หรือ Meta
- ตรวจข้อกำหนดของแต่ละบริการก่อนใช้ และตรวจคลิปทุกครั้งก่อนโพสต์ เพราะ AI อาจพูดข้อมูลสินค้าผิด

## License

[MIT](LICENSE) ส่วนซอฟต์แวร์และฟอนต์ของผู้อื่นใช้ license ของตัวเอง ดู [desktop/THIRD_PARTY_NOTICES.txt](desktop/THIRD_PARTY_NOTICES.txt)
