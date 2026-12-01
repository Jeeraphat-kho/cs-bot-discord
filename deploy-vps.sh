#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# สคริปต์ deploy บอทไปยัง VPS (Ubuntu/Debian) ให้รัน 24/7
#
# ใช้งาน:
#   scp -r . user@your-vps:/opt/cscmu45-bot
#   ssh user@your-vps 'cd /opt/cscmu45-bot && bash deploy-vps.sh'
#
# ต้องมี Docker + docker compose ติดตั้งไว้บน VPS และไฟล์ .env ที่มีค่าครบแล้ว
# ---------------------------------------------------------------------------
set -euo pipefail

cd "$(dirname "$0")"

echo "==> หยุด container เดิม"
docker compose down || true

echo "==> Build image ใหม่"
docker compose build --pull

echo "==> เริ่ม container ใหม่"
docker compose up -d

echo "==> ตรวจสถานะ"
docker compose ps

echo ""
echo "เสร็จแล้ว — ดู log ด้วยคำสั่ง:  docker compose logs -f bot"
