# Liminal home server: backend + built frontend + llama.cpp's llama-server.
# Built by server/docker-compose.yml with the repository root as context.
#
#   LLAMA_VARIANT  cuda (default, NVIDIA) | vulkan | cpu — the built-in AI
#                  engine's build. cpu/vulkan don't need the CUDA base image:
#                  set RUNTIME_IMAGE=ubuntu:24.04 too.

ARG NODE_IMAGE=node:20-bookworm
ARG RUNTIME_IMAGE=nvidia/cuda:12.8.1-runtime-ubuntu24.04

# ── Frontend ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS frontend
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# The quote bank lives with the backend; the frontend imports it at build time.
COPY backend/data/quotes/ /src/backend/data/quotes/
RUN npx vite build

# ── Backend (native modules built here, against this Node) ───────────────────
FROM ${NODE_IMAGE} AS backend
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY backend/ ./
# The personal-only providers must never be in an image (.dockerignore keeps
# them out; this makes sure).
RUN if [ -e personal ] || [ -e default-voices/For_Savva_Only ]; then \
      echo 'Refusing to build: personal-only files are in the build context.' >&2; exit 1; fi

# ── Built-in AI engine (pinned llama.cpp build, SHA-256 checked) ──────────────
FROM ${NODE_IMAGE} AS llama
ARG LLAMA_VARIANT=cuda
WORKDIR /src
COPY scripts/fetch-llama-server.js scripts/
RUN LLAMA_VARIANT=${LLAMA_VARIANT} LLAMA_OUT_DIR=/opt/llama_server node scripts/fetch-llama-server.js

FROM ${NODE_IMAGE} AS node

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM ${RUNTIME_IMAGE}
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg tar libgomp1 tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=backend /src/backend /app/backend
COPY --from=frontend /src/frontend/dist /app/frontend/dist
COPY --from=llama /opt/llama_server /opt/llama_server
RUN test ! -e /app/backend/personal

ENV NODE_ENV=production \
    LIMINAL_SERVER_MODE=1 \
    LIMINAL_USER_DATA=/data \
    LIMINAL_FRONTEND_DIST=/app/frontend/dist \
    LIMINAL_LLAMA_DIR=/opt/llama_server \
    PERSONAL_PROVIDERS_ENABLED=false \
    PORT=3001 \
    HOME=/tmp

WORKDIR /app/backend
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3001/api/health || exit 1
ENTRYPOINT ["tini", "--"]
CMD ["node", "server.js"]
