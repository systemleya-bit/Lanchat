#!/data/data/com.termux/files/usr/bin/bash
# LAN Chat serverini ishga tushirish (Termux). Bir marta: bash start.sh
cd "$(dirname "$0")" || exit 1

command -v node >/dev/null || pkg install -y nodejs
command -v cloudflared >/dev/null || pkg install -y cloudflared
[ -d node_modules ] || npm install --omit=dev --no-audit --no-fund

command -v termux-wake-lock >/dev/null && termux-wake-lock   # telefon uxlab qolmasin

pkill -f "node server.js" 2>/dev/null; pkill -f "cloudflared tunnel" 2>/dev/null
node server.js > server.log 2>&1 &
sleep 1

rm -f tunnel.log
cloudflared tunnel --no-autoupdate --url http://localhost:8080 > tunnel.log 2>&1 &

echo "Havola tayyorlanmoqda..."
for i in $(seq 1 40); do
  URL=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' tunnel.log | head -1)
  [ -n "$URL" ] && break
  sleep 1
done
if [ -n "$URL" ]; then
  echo "$URL" > url.txt
  echo ""
  echo "=========================================="
  echo " Ilova havolasi:  $URL"
  echo "=========================================="
  echo " Shu havolani ikkala telefonda oching."
else
  echo "Havola olinmadi. tunnel.log faylini ko'ring."
fi
echo "Server jurnali: tail -f $(pwd)/server.log"
wait
