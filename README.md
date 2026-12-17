# Student Vocab – แอปพลิเคชันท่องศัพท์ Flashcards & แบบทดสอบ Quiz

แอปพลิเคชันคลังคำศัพท์และทบทวนเตรียมสอบภาษาอังกฤษ (TOEIC & IT Vocab) พัฒนาด้วย Static Web (HTML, CSS, Vanilla JS), Node.js 22 REST API (`node:sqlite`) และรันบน Docker พร้อม Cloudflare Quick Tunnel สำหรับเปิด Public URL

---

## 🐳 1. การรันด้วย Docker Compose

### โครงสร้าง Services
- `web` (`nginx:alpine`) — เสิร์ฟหน้าแอปที่ `/app/` (พอร์ต `8080`) และ proxy `/api/` ไปยัง `api`
- `api` (`node:22-alpine`) — REST API `/api/v1` พร้อมฐานข้อมูล SQLite เก็บใน volume `flashcard_data`
- `tunnel` (`cloudflare/cloudflared`) — เปิด HTTPS Public URL ให้เครื่องนอกเครือข่ายเข้าใช้งานได้

### ขั้นตอนเริ่มต้น
1. คัดลอกไฟล์ตัวอย่าง environment:
   ```powershell
   Copy-Item .env.example .env
   ```
   แก้ไข `JWT_SECRET` ใน `.env` เป็นข้อความสุ่มที่ปลอดภัย
2. Build และรันทุก container:
   ```powershell
   docker compose up -d --build
   ```
3. เข้าใช้งานในเครื่อง:
   - เปิดเบราว์เซอร์ไปที่ `http://localhost:8080` (ระบบจะพาไป `/app/` อัตโนมัติ)
4. ดู Public URL สำหรับใช้งานข้ามเครือข่าย:
   ```powershell
   docker logs flash-card-tunnel
   ```
   คัดลอกลิงก์ `https://*.trycloudflare.com` จาก log ไปเปิดใช้งานได้ทันที

---

## 🛠️ 2. คำสั่ง Docker ที่ใช้บ่อย

- ดูสถานะ container: `docker compose ps`
- ดู log ของ API: `docker logs -f flash-card-api`
- รีสตาร์ทหลังแก้โค้ด: `docker compose up -d --build`
- หยุดการทำงาน: `docker compose down`

---

## 📡 3. API Endpoints (`/api/v1`)

| Method | Path | คำอธิบาย |
|---|---|---|
| `GET` | `/api/v1/health` | ตรวจสถานะ API |
| `POST` | `/api/v1/auth/register` | สมัครสมาชิก |
| `POST` | `/api/v1/auth/login` | เข้าสู่ระบบด้วย email หรือ username |
| `GET` / `PUT` | `/api/v1/me` | อ่าน/แก้ไขโปรไฟล์และรหัสผ่าน |
| `GET` | `/api/v1/categories` | ดึงหมวดหมู่คำศัพท์ |
| `GET` / `POST` | `/api/v1/cards` | ดึงรายการ/เพิ่มคำศัพท์ (รองรับทั้ง 1 รายการและ batch) |
| `PUT` / `DELETE` | `/api/v1/cards/:id` | แก้ไข/ลบคำศัพท์ |
| `PATCH` | `/api/v1/cards/:id/remembered` | สลับสถานะจำได้แล้ว |
| `GET` / `POST` | `/api/v1/quizzes` | ดึงประวัติ/บันทึกผลแบบทดสอบ |
