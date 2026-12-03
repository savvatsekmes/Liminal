#!/usr/bin/env bash
# Keep the LAN HTTPS certificate fresh when it's the machine's Tailscale
# certificate (LAN_TLS=/certs/cert.pem /certs/key.pem). Tailscale's
# certificates last 90 days; run this weekly from cron, e.g.
#   17 4 * * 1  /path/to/Liminal/server/renew-tailscale-cert.sh
set -euo pipefail
cd "$(dirname "$0")"
get_env() { grep -E "^$1=" .env | tail -1 | cut -d= -f2-; }
DATA="$(get_env LIMINAL_DATA_DIR)"; HOST="$(get_env LAN_HTTPS_HOST)"
[ -n "$DATA" ] && [ -n "$HOST" ] || { echo "LIMINAL_DATA_DIR and LAN_HTTPS_HOST must be set in .env" >&2; exit 1; }
mkdir -p "$DATA/certs"
before="$(sha256sum "$DATA/certs/cert.pem" 2>/dev/null || true)"
tailscale cert --cert-file "$DATA/certs/cert.pem" --key-file "$DATA/certs/key.pem" "$HOST" >/dev/null
chmod 600 "$DATA/certs/key.pem"
if [ "$before" != "$(sha256sum "$DATA/certs/cert.pem")" ]; then
  docker compose --profile lan-https restart https >/dev/null 2>&1 || true
  echo "Certificate for $HOST renewed; LAN HTTPS restarted."
fi
