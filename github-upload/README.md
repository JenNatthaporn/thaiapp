# Thai for Work · ภาษาไทยเพื่อการทำงาน

- `public/index.html` ตัวแอพ
- `server.js` เว็บเซิร์ฟเวอร์และระบบบัญชี (PostgreSQL)

## อัปขึ้น Railway

1. อัปไฟล์ทั้งหมดในโฟลเดอร์นี้ขึ้น GitHub repository
2. ที่ railway.com เลือก New Project > Deploy from GitHub repo
3. ในโปรเจกต์เดียวกัน กด Create (หรือ New) > Database > Add PostgreSQL
4. คลิกที่ service ของแอพ > Variables > New Variable
   - ชื่อ: `DATABASE_URL`
   - ค่า: `${{Postgres.DATABASE_URL}}` (ถ้าฐานข้อมูลชื่ออื่น ให้ใช้ชื่อนั้นแทน Postgres)
5. กด Deploy แล้วไปที่ Settings > Networking > Generate Domain

ตารางในฐานข้อมูลถูกสร้างให้อัตโนมัติเมื่อเซิร์ฟเวอร์เริ่มทำงาน

## เช็กว่าต่อฐานข้อมูลแล้ว

- Deploy Logs ต้องขึ้น `Thai for Work on port ... with database`
- เปิด `https://โดเมนของคุณ/api/health` ต้องได้ `{"db":true}`

ถ้าขึ้น `WITHOUT database` แอพยังเปิดได้ แต่บัญชีจะเก็บในเครื่องผู้เรียน ให้ตรวจตัวแปร `DATABASE_URL`

## บัญชีผู้เรียน

- สมัครแล้วได้ Account ID และ Recovery code (แสดงครั้งเดียว)
- ลืมรหัสผ่าน ใช้ ID กับ Recovery code ตั้งใหม่ ถ้าหายทั้งคู่และรหัสผ่าน จะกู้ไม่ได้จากในแอพ
- รหัสผ่านและ Recovery code เก็บแบบเข้ารหัสทางเดียว (scrypt)

## ดูข้อมูลผู้เรียน

ใน Railway คลิกฐานข้อมูล > Data > ตาราง `accounts`
มีคอลัมน์ ID ชื่อผู้ใช้ วันที่สมัคร และ `data` (ความคืบหน้า สมุดคำศัพท์ และรูปโปรไฟล์ถ้ามี)

## ก่อนเปิดให้คนจริงใช้

- ระบบเก็บข้อมูลส่วนบุคคลของผู้เรียน ควรแจ้งผู้เรียนว่าเก็บอะไร และมีช่องทางขอลบข้อมูล (PDPA)
- ลบบัญชี: ลบแถวนั้นในตาราง `accounts`
- ตั้งค่าสำรองฐานข้อมูล (Backups) ใน Railway ตามแพ็กเกจที่ใช้

## รันในเครื่อง (ต้องมี Node.js 20 ขึ้นไป)

```powershell
npm install
```

```powershell
npm start
```

เปิด http://localhost:3000

<!-- redeploy 2026-12-08 -->

## Thai AI voice (optional)

Set AZURE_SPEECH_KEY and AZURE_SPEECH_REGION (for example southeastasia) on the app service to use the Azure voices th-TH-Niwat and th-TH-Premwadee. Without them the app uses the device's own voice.
