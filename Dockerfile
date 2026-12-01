# ---------- build stage ----------
FROM node:22-alpine AS build

WORKDIR /app

# ติดตั้งแพ็กเกจก่อน เพื่อใช้ cache ของ Docker
COPY package.json package-lock.json ./
RUN npm ci

# คอมไพล์ TypeScript
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------- production stage ----------
FROM node:22-alpine AS production

WORKDIR /app
ENV NODE_ENV=production

# ติดตั้งเฉพาะ dependency ที่ใช้ตอนรันจริง
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ไฟล์ที่คอมไพล์แล้ว
COPY --from=build /app/dist ./dist

# ป้องกันการรันด้วย user สิทธิ์ root
USER node

# ตัวแปรเหล่านี้จะถูกส่งเข้ามาจากแพลตฟอร์ม (ไม่ hard-code ในไฟล์)
ENV DISCORD_TOKEN="" \
    DISCORD_CLIENT_ID="" \
    DISCORD_GUILD_ID="" \
    OPENAI_API_KEY="" \
    OPENAI_BASE_URL="https://kob-ai.dev/v1" \
    OPENAI_MODEL="minimax-m3.1-flash" \
    ALLOWED_CHANNELS="ai" \
    PREFIX="!" \
    MESSAGE_CONTENT_INTENT="true"

CMD ["node", "dist/index.js"]
