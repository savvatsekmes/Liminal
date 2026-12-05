#!/usr/bin/env bash
# Liminal home server installer.
#
#   cd server && ./install.sh
#
# Steps: preflight → storage → GPU → settings (.env) → build and start.
# Safe to run again: it keeps an existing .env and existing data, and only
# fills in what's missing. Run it as the user who will own the data (not root).

set -euo pipefail
cd "$(dirname "$0")"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }
ask()  { local q="$1" def="${2:-}" a; read -r -p "  $q${def:+ [$def]}: " a || true; printf '%s' "${a:-$def}"; }

# Set KEY=VALUE in .env, editing the file in place (keeps its inode, so a
# running container that mounts it isn't left with a stale copy).
set_env() {
  local key="$1" val="$2" tmp
  tmp="$(mktemp)"
  if grep -q "^${key}=" .env; then
    awk -v k="$key" -v v="$val" 'BEGIN{FS=OFS="="} $1==k{print k"="v; next} {print}' .env > "$tmp"
  else
    cp .env "$tmp"; printf '%s=%s\n' "$key" "$val" >> "$tmp"
  fi
  cat "$tmp" > .env; rm -f "$tmp"
}
get_env() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- || true; }

# ── 1. Preflight ──────────────────────────────────────────────────────────────
bold "1/5 Preflight"
[ "$(id -u)" -ne 0 ] || die "Run this as your normal user, not root (it needs docker access, not sudo)."
command -v docker >/dev/null || die "Docker isn't installed: https://docs.docker.com/engine/install/"
docker info >/dev/null 2>&1 || die "Can't talk to Docker. Add yourself to the docker group: sudo usermod -aG docker \$USER (then log out and in)."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (the 'docker compose' plugin)."
ok "Docker $(docker version --format '{{.Server.Version}}'), $(docker compose version --short)"
command -v openssl >/dev/null || die "openssl is needed to generate the secret."
[ -f .env ] || { cp .env.example .env; chmod 600 .env; ok "Created .env from .env.example"; }

# ── 2. Storage ────────────────────────────────────────────────────────────────
bold "2/5 Storage"
DATA="$(get_env LIMINAL_DATA_DIR)"; BACKUPS="$(get_env LIMINAL_BACKUP_DIR)"
DATA="$(ask 'Data folder (database, models, caches)' "${DATA:-/srv/liminal/data}")"
BACKUPS="$(ask 'Backup folder (another disk or NAS is best)' "${BACKUPS:-/srv/liminal/backups}")"
PEOPLE="$(get_env LIMINAL_PEOPLE_BACKUP_DIR)"; PEOPLE="${PEOPLE:-$BACKUPS/people}"
for d in "$DATA/app" "$DATA/app/voices" "$DATA/tts-cache" "$BACKUPS" "$PEOPLE"; do
  if ! mkdir -p "$d" 2>/dev/null; then
    die "Can't create $d. Make its parent yours first, e.g.: sudo mkdir -p '$(dirname "$DATA")' && sudo chown $(id -un): '$(dirname "$DATA")'"
  fi
  [ -w "$d" ] || die "$d isn't writable by $(id -un)."
done
set_env LIMINAL_DATA_DIR "$DATA"; set_env LIMINAL_BACKUP_DIR "$BACKUPS"
set_env LIMINAL_UID "$(id -u)"; set_env LIMINAL_GID "$(id -g)"
ok "Data in $DATA ($(df -h --output=avail "$DATA" | tail -1 | tr -d ' ') free), backups in $BACKUPS"

# ── 3. GPU ────────────────────────────────────────────────────────────────────
bold "3/5 GPU"
if docker info 2>/dev/null | grep -q 'Runtimes:.*nvidia'; then
  ok "NVIDIA container runtime found"
  # Asked from inside a container: your own account may not see every GPU.
  GPUS="$(docker run --rm --runtime nvidia -e NVIDIA_VISIBLE_DEVICES=all nvidia/cuda:12.8.1-base-ubuntu24.04 \
          nvidia-smi --query-gpu=index,uuid,name,memory.used,memory.total --format=csv,noheader 2>/dev/null || true)"
  if [ -n "$GPUS" ]; then
    echo "$GPUS" | sed 's/^/    /'
    echo "  Voice (TTS + Whisper) needs ~3-5 GB while in use. Pick the card with room to spare."
    TTS="$(ask 'GPU for voice and dictation (index or UUID)' "$(get_env TTS_GPU)")"
    LLM="$(ask 'GPU for the built-in AI engine, if used (index or UUID)' "$(get_env LLM_GPU || echo "$TTS")")"
    set_env TTS_GPU "$TTS"; set_env LLM_GPU "$LLM"
  else
    warn "Couldn't list GPUs from a container; keeping TTS_GPU=$(get_env TTS_GPU)."
  fi
else
  warn "No NVIDIA container runtime. Install the NVIDIA Container Toolkit, or see docs/SERVER.md for running without a GPU."
fi

# ── 4. Settings ───────────────────────────────────────────────────────────────
bold "4/5 Settings"
if [ -z "$(get_env LIMINAL_JWT_SECRET)" ]; then
  set_env LIMINAL_JWT_SECRET "$(openssl rand -hex 32)"; ok "Generated a sign-in secret"
else
  ok "Keeping the existing sign-in secret"
fi
if [ -z "$(get_env TZ)" ] || [ "$(get_env TZ)" = "UTC" ]; then
  tz="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || echo UTC)"
  set_env TZ "$tz"; ok "Time zone $tz"
fi
HOSTS="$(ask 'Extra host names people will use, comma-separated (e.g. your-box.tailnet.ts.net)' "$(get_env LIMINAL_ALLOWED_HOSTS)")"
set_env LIMINAL_ALLOWED_HOSTS "$HOSTS"
chmod 600 .env

# ── 5. Build and start ────────────────────────────────────────────────────────
bold "5/5 Build and start (the first build downloads several GB; takes a while)"
docker compose build
docker compose up -d
PORT="$(get_env LIMINAL_PORT)"; PORT="${PORT:-8084}"
printf '  Waiting for Liminal'
for _ in $(seq 1 90); do
  if curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then printf '\n'; ok "Liminal is up on http://127.0.0.1:${PORT}"; break; fi
  printf '.'; sleep 2
done
echo
echo "  The voice server downloads its models (~1-2 GB) on first start. Follow it with:"
echo "    docker compose logs -f tts"
echo
echo "  Next: give it HTTPS so phones and laptops can use the microphone. With Tailscale:"
echo "    sudo tailscale serve --bg --https=8085 http://127.0.0.1:${PORT}"
echo "  then open https://<this-machine>.<tailnet>.ts.net:8085 and create the first account"
echo "  (it becomes the admin). Full guide: docs/SERVER.md"
