#!/usr/bin/env bash
# A long-lived self-signed certificate for LAN HTTPS (LAN_TLS=/certs/cert.pem
# /certs/key.pem). Browsers warn the first time; after "Advanced → Proceed"
# the page counts as HTTPS, so the microphone and clipboard work. Being
# long-lived, it isn't replaced (and doesn't re-trigger the warning) until
# you run this again.
#
#   ./make-self-signed-cert.sh 192.168.0.10 [more IPs or names...]
set -euo pipefail
cd "$(dirname "$0")"
[ $# -ge 1 ] || { echo "usage: $0 <LAN IP or name> [more...]" >&2; exit 1; }
DATA="$(grep -E '^LIMINAL_DATA_DIR=' .env | tail -1 | cut -d= -f2-)"
[ -n "$DATA" ] || { echo "Set LIMINAL_DATA_DIR in .env first" >&2; exit 1; }
mkdir -p "$DATA/certs"
san=""
for a in "$@"; do
  if [[ "$a" =~ ^[0-9.]+$ || "$a" == *:* ]]; then san+="IP:$a,"; else san+="DNS:$a,"; fi
done
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -keyout "$DATA/certs/key.pem" -out "$DATA/certs/cert.pem" \
  -subj "/CN=Liminal ($1)" -addext "subjectAltName=${san%,}" \
  -addext "basicConstraints=critical,CA:FALSE" -addext "extendedKeyUsage=serverAuth" 2>/dev/null
chmod 600 "$DATA/certs/key.pem"
echo "Wrote $DATA/certs/cert.pem for: $*"
openssl x509 -in "$DATA/certs/cert.pem" -noout -enddate
docker compose --profile lan-https restart https >/dev/null 2>&1 && echo "LAN HTTPS restarted." || true
