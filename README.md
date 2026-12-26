# 🤖 Discord AI Chat Bot

บอท Discord ที่คุยเล่นด้วย AI ได้จริงในเซิร์ฟเวอร์ รองรับทั้ง OpenAI, OpenRouter, Ollama, LM Studio และ API อื่น ๆ ที่ compatible กับ OpenAI

## ✨ ฟีเจอร์

- คุยด้วยการ **@บอท** หรือพิมพ์ด้วย **prefix** (ค่าเริ่มต้น `!`)
- **จำกัดช่องที่บอทตอบได้** ได้ (เช่น ให้ตอบเฉพาะช่อง `ai` เท่านั้น)
- **จำบทสนทนา** แยกตามแต่ละ channel (ปรับจำนวนข้อความได้)
- Slash commands: `/chat`, `/ask`, `/reset`, `/botinfo`, `/status`, `/search`
- **ค้นข้อมูลจากเว็บ** ได้ (`/search` หรือถามเรื่องที่ต้องใช้ข้อมูลล่าสุด) พร้อมแหล่งอ้างอิง
- **อ่านแชทออกเสียง (TTS)** ในห้องเสียง เลือกช่องที่จะให้อ่านได้ (`/tts`)
- ตอบคำสั่งที่ใช้เวลานานได้ โดยรอผ่าน `deferReply` (ไม่ติดลิมิต 3 วินาทีของ Discord)
- ป้องกันการตอบซ้ำด้วย **cooldown** และ **คิวต่อ channel** (ไม่ให้ข้อความหลุดลำดับ)
- ตัดข้อความยาวเกินลิมิต 2,000 ตัวอักษรของ Discord ให้อัตโนมัติ
- ปรับบุคลิก/โทนของบอทได้ผ่าน `SYSTEM_PROMPT`

## 📋 ขั้นตอนติดตั้ง

### 1. ติดตั้งแพ็กเกจ

```bash
npm install
```

### 2. สร้าง Discord Application

1. ไปที่ [Discord Developer Portal](https://discord.com/developers/applications)
2. กด **New Application** → ตั้งชื่อ → **Add Bot**
3. ในหน้า **Bot** → กด **Reset Token** แล้วคัดลอกเก็บไว้ (นี่คือ `DISCORD_TOKEN`)
4. ไปหน้า **General Information** → คัดลอก **Application ID** (นี่คือ `DISCORD_CLIENT_ID`)
5. เปิด **Bot → Privileged Gateway Intents** → เปิด **MESSAGE CONTENT INTENT**
   - *ถ้ายังไม่เปิด บอทจะยังทำงานได้ แต่ใช้ได้เฉพาะ slash command (อ่านข้อความใน channel ไม่ได้)*
   - ตรวจสถานะได้ในเซิร์ฟเวอร์ด้วยคำสั่ง `/status`
   - 💡 ใน Portal รุ่นใหม่บางครั้งชื่อหัวข้อแสดงเป็น "ส่งข้อความ" ในคอลัมน์ "การอนุญาตข้อความ" (ไม่ใช่หัวข้อ "การอนุญาตตามอิทธิพล" ซึ่งเป็นตัวคำนวณสิทธิ์) และบันทึกอัตโนมัติ ไม่ต้องกดปุ่มบันทึก
6. เชิญบอทเข้าเซิร์ฟเวอร์ ผ่านหน้า **OAuth2 → URL Generator** ใน Developer Portal
   - เลือก scope: `bot`, `applications.commands`
   - กด **Copy Link** แล้วเปิดลิงก์นั้นเพื่อเชิญบอทเข้าเซิร์ฟเวอร์
   - สิทธิ์ที่ต้องมี: `View Channel`, `Send Messages`, `Send Messages in Threads`, `Embed Links`, `Read Message History`, `Use Slash Commands`, `Add Reactions`, `Use External Emojis` และ `Connect`, `Speak` (สำหรับ TTS)

### 3. ตั้งค่าไฟล์ `.env`

```bash
copy .env.example .env
```

แก้ค่าใน `.env`:

| ตัวแปร | คำอธิบาย |
|---|---|
| `DISCORD_TOKEN` | Token ของบอท |
| `DISCORD_CLIENT_ID` | Application ID |
| `DISCORD_GUILD_ID` | Guild ID ของเซิร์ฟเวอร์ (เปิด Developer Mode → คลิกขวาชื่อเซิร์ฟเวอร์ → Copy ID) — เว้นว่าง = ลงทะเบียน global |
| `OPENAI_API_KEY` | API key ของผู้ให้บริการ AI |
| `OPENAI_MODEL` | ชื่อโมเดล เช่น `gpt-4o-mini` |
| `OPENAI_BASE_URL` | Base URL (OpenRouter / Ollama / LM Studio) เว้นว่าง = ใช้ของ OpenAI |
| `PREFIX` | ตัวนำหน้าข้อความ ค่าเริ่มต้น `!` |
| `BOT_ACTIVITY` | ข้อความสถานะใต้ชื่อบอท (ค่าเริ่มต้น `กำลังออนไลน์ที่ CSCMU45 Server`) |
| `MAX_HISTORY` | จำบทสนทนากี่ข้อความ |
| `SYSTEM_PROMPT` | บุคลิกและโทนของบอท |
| `MAX_TOKENS` | จำกัดความยาวคำตอบ (tokens) — ค่าต่ำเกินไปจะทำให้ reasoning model ไม่ตอบ |
| `MIN_RESPONSE_TOKENS` | โทเคนขั้นต่ำที่ใช้ตอน retry |
| `MESSAGE_CONTENT_INTENT` | `true` = บอทอ่านข้อความใน channel ได้ (ต้องเปิด intent ใน Portal ด้วย), `false` = โหมด slash-command only |
| `ALLOWED_CHANNELS` | ช่องที่อนุญาตให้บอทตอบ คั่นด้วย `,` (เช่น `ai,general`) — เว้นว่าง = ทุกช่อง รองรับทั้งชื่อช่องและ channel ID (รวม thread ในช่องนั้น) |
| `HEALTH_PORT` | port สำหรับ health check (`/health`) ของแพลตฟอร์มคลาวด์ — ตั้งเป็น `0` เพื่อปิด |

> ⚠️ **ห้าม** commit ไฟล์ `.env` (อยู่ใน `.gitignore` แล้ว) และอย่าง hard-code API key ในโค้ด

### 4. ลงทะเบียน slash commands

```bash
npm run deploy
```

- ถ้าใส่ `DISCORD_GUILD_ID` → ใช้ได้ทันที (เหมาะกับตอน dev)
- ถ้าไม่ใส่ → ลงทะเบียนแบบ global อาจใช้เวลาถึง ~1 ชั่วโมง

### 5. รันบอท

```bash
npm run dev      # โหมดพัฒนา (auto reload)
# หรือ
npm run build && npm start   # โหมด production
```

## 💬 วิธีใช้

| วิธี | ตัวอย่าง |
|---|---|
| @บอท | `@Bot ช่วยอธิบาย async/await หน่อย` |
| Prefix | `!ช่วยอธิบาย async/await หน่อย` |
| Slash command | `/chat message:ช่วยอธิบาย async/await` |

คำสั่งอื่น ๆ:

- `/ask message:...` — ถามคำถามทั่วไปโดยไม่บันทึกลงความจำ
- `/reset` — ล้างความจำของช่องนั้น
- `/botinfo` — ดูโมเดล/ตั้งค่าปัจจุบัน
- `/status` — ตรวจสอบสถานะ Message Content Intent และการเชื่อมต่อ
- `/search query:...` — ค้นข้อมูลจากเว็บ พร้อมแสดงแหล่งอ้างอิง

> 💡 คำสั่งที่ต้องใช้เวลานาน (เช่น web search ที่ใช้ 15–30 วินาที) จะถูกจัดการด้วย `deferReply`
> บอทจะแก้ข้อความเดิมเมื่อเสร็จ จึงไม่ติดลิมิต 3 วินาทีของ Discord และไม่เจอ `Unknown interaction`

## 🌐 ค้นข้อมูลจากเว็บ (Web Search)

บอทค้นข้อมูลล่าสุดจากเว็บให้อัตโนมัติ เมื่อคำถามเกี่ยวกับข้อมูลที่เปลี่ยนแปลงไปตลอด
(ข่าว ราคา สภาพอากาศ ตารางการแข่งขัน ฯลฯ) หรือเมื่อใช้คำสั่ง `/search` โดยตรง

- ใช้ **native web search** ของ Kob AI (`web_search_preview`) เป็นหลัก
- ถ้าโมเดลไม่รองรับ จะ fallback ไปที่ DuckDuckGo / Wikipedia อัตโนมัติ
- แนบ **แหล่งอ้างอิง** (URL) ท้ายคำตอบ

ตัวอย่าง:

```text
/search query:สภาพอากาศเชียงใหม่วันนี้
@บอท ข่าวฟุตบอลโลกล่าสุดคืออะไร
```

> ใช้เวลาประมาณ 8–30 วินาที บอทจะรอให้เสร็จแล้วแก้ข้อความเดิม โดยใช้ `deferReply` จึงไม่ติดลิมิต 3 วินาทีของ Discord

## 🔊 อ่านแชทออกเสียง (TTS)

ตั้งช่องครั้งเดียวด้วย `/tts channel channel:#ช่องที่จะให้อ่าน` จากนั้นเข้าห้องเสียงแล้วพิมพ์ในช่องนั้นได้เลย บอทจะตามเข้าห้องที่คุณอยู่แล้วอ่านให้เอง

| คำสั่ง | ทำอะไร |
|---|---|
| `/tts join [channel]` | เรียกบอทเข้าห้องเสียงที่คุณอยู่ ถ้าไม่ใส่ช่อง จะใช้ช่องที่ตั้งไว้ล่าสุด หรือช่องที่พิมพ์คำสั่ง |
| `/tts channel` | เปลี่ยนช่องที่ให้อ่าน |
| `/tts voice` | เลือกเสียง: ผู้หญิงแบบ Google Translate (ค่าเริ่มต้น), ผู้ชาย Niwat, ผู้หญิง Ava |
| `/tts skip` | ข้ามข้อความที่กำลังอ่าน แล้วอ่านข้อความถัดไปต่อ |
| `/tts kill` | หยุดพูดทันที และล้างข้อความที่รออ่านทั้งหมด (บอทยังอยู่ในห้อง) |
| `/tts leave` | ให้บอทออกจากห้องเสียง และไม่เข้าเองอีกจนกว่าจะสั่ง `/tts join` หรือ `/tts channel` |

- ช่องที่อ่านไม่ขึ้นกับ `ALLOWED_CHANNELS` และต้องเปิด **Message Content Intent**
- ลิงก์ โค้ด และสปอยล์จะไม่ถูกอ่านเนื้อหา ข้อความยาวจะอ่านแค่ 500 ตัวอักษรแรก
- ถ้าบอทกด ⚠️ ที่ข้อความ แปลว่าอ่านไม่สำเร็จหรือคิวเต็ม
- ถ้าบอทอยู่ในห้องเสียงหนึ่งแล้ว จะไม่ย้ายห้องตามคนพิมพ์เอง ใช้ `/tts join` เพื่อเรียกมา
- บอทออกจากห้องเองเมื่อไม่มีคนอยู่ครบ 1 นาที
- ข้อความที่อ่านจะถูกส่งไปแปลงเป็นเสียงที่ Google Translate หรือ Edge TTS ของ Microsoft ตามเสียงที่เลือก (ฟรี ไม่ใช้ API key แต่ไม่ใช่ API ทางการ อาจใช้ไม่ได้เป็นบางช่วง)
- การตั้งค่าเก็บที่ `data/tts.json` เครื่องที่รันต้องใช้ Node.js 22.12 ขึ้นไป และต่อ UDP ออกได้ (ไม่ต้องมี ffmpeg)

## ☁️ รัน 24 ชั่วโมง (ไม่ต้องเปิดคอมพิวเตอร์)

ต้องใช้เครื่องที่เปิดทำงานตลอดเวลา เช่น **VPS** หรือ **แพลตฟอร์มคลาวด์** โปรเจกต์นี้เตรียมไว้ให้แล้ว

### ทางเลือกที่ 1: Docker (VPS / NAS / เครื่องบ้าน)

```bash
cp .env.example .env   # แก้ค่าให้ครบก่อน
docker compose up -d --build
docker compose logs -f bot
```

หรือใช้สคริปต์ `deploy-vps.sh` (Ubuntu/Debian) ที่ build และ restart ให้อัตโนมัติ:

```bash
chmod +x deploy-vps.sh
./deploy-vps.sh
```

> สคริปต์นี้ต้องมี Docker + Docker Compose ติดตั้งไว้บน VPS ก่อน (`curl -fsSL https://get.docker.com | sh`)

### ทางเลือกที่ 2: แพลตฟอร์มคลาวด์ (ไม่ต้องจัดการเครื่องเอง)

| แพลตฟอร์ม | ไฟล์ config | วิธีใช้ |
|---|---|---|
| **Railway** | `railway.json` | `railway init` → `railway up` → ใส่ env vars ใน dashboard |
| **Render** | `render.yaml` | ผูก repo → สร้าง **Web Service** (Docker) ใส่ env vars |
| **Fly.io** | `fly.toml` | `fly launch` → `fly secrets set ...` → `fly deploy` |

ตัวแปรที่ต้องตั้งทุกแพลตฟอร์ม:

```env
DISCORD_TOKEN=...
DISCORD_CLIENT_ID=...
DISCORD_GUILD_ID=...
OPENAI_API_KEY=kob_...
OPENAI_BASE_URL=https://kob-ai.dev/v1
OPENAI_MODEL=minimax-m3.1-flash
ALLOWED_CHANNELS=ai
```

### ทางเลือกที่ 3: VPS แบบไม่ใช้ Docker (PM2)

```bash
npm ci --omit=dev
npm run build
npm run deploy        # ลงทะเบียน slash commands
npx pm2 start ecosystem.config.cjs --env production
npx pm2 save
npx pm2 startup       # รันคำสั่งที่ได้เพื่อเปิด autostart
```

### หมายเหตุ

- Discord ต้องเปิด **Message Content Intent** ไว้ ไม่งั้นบอทอ่านข้อความใน channel ไม่ได้
- ควรมีโดเมน + SSL ไม่จำเป็น แต่ช่วยเรื่อง webhook ถ้าจะใช้ในอนาคต
- แนะนำให้ **Reset Token** ของ Discord ถ้าเคยแชร์โค้ดหรือ `.env` ให้ใครอื่น

## 🔌 ใช้กับ OpenRouter / Ollama

**Kob AI (ค่าที่ตั้งไว้ในโปรเจกต์นี้)**

```env
OPENAI_API_KEY=kob_xxxxxxxxxxxx
OPENAI_BASE_URL=https://kob-ai.dev/v1
OPENAI_MODEL=minimax-m3.1-flash
```

> `minimax-m3.1-flash` เป็น reasoning model จึงต้องมี `max_tokens` มากพอ (ค่าเริ่มต้น 2000)
> โค้ดจะ retry อัตโนมัติเมื่อโมเดลคิดไม่ทันจบแล้วได้ `content = null`

**OpenRouter**

```env
OPENAI_API_KEY=sk-or-...
OPENAI_BASE_URL=https://openrouter.ai/api/v1
OPENAI_MODEL=meta-llama/llama-3.1-8b-instruct:free
```

**Ollama (รันในเครื่องตัวเอง)**

```bash
ollama pull llama3.1
```

```env
OPENAI_API_KEY=ollama
OPENAI_BASE_URL=http://localhost:11434/v1
OPENAI_MODEL=llama3.1
```

## 📁 โครงสร้างโปรเจกต์

```
src/
  index.ts     # จุดเริ่มบอท + จัดการข้อความ
  commands.ts  # slash commands
  llm.ts       # เรียกโมเดล AI
  memory.ts    # ความจำบทสนทนา
  config.ts    # อ่านค่าจาก .env
  queue.ts     # คิวเรียงงานต่อ channel
  utils.ts     # ฟังก์ชันช่วยเหลือ
  search.ts    # web search (native + fallback)
  tts.ts       # เข้าห้องเสียง + อ่านข้อความ
  google-tts.ts # เสียงแบบ Google Translate
  tts-command.ts # คำสั่ง /tts
  deploy.ts    # สคริปต์ลงทะเบียน slash commands
Dockerfile     # สำหรับ Docker / Railway / Render
docker-compose.yml
deploy-vps.sh  # สคริปต์ติดตั้งบน VPS
railway.json / render.yaml / fly.toml
```

## ⚠️ ข้อควรระวัง

- โค้ดนี้เก็บประวัติการสนทนาไว้ **ในหน่วยความจำของ process** เท่านั้น (รีสตาร์ทแล้วหาย) และไม่ได้บันทึกลงฐานข้อมูล
- ควรเพิ่ม rate limit / ลิสต์คำตอบไว้ เมื่อเปิดใช้งานจริง
- อย่าให้บอทตอบคำสั่งอันตราย (ลบข้อมูล, อัปโหลดไฟล์) โดยไม่มีการยืนยันจากผู้ใช้
