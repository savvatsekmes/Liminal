// Home-server mode (Docker / headless, many people using one install from
// their browsers). Off unless LIMINAL_SERVER_MODE=1, so the desktop apps
// behave exactly as before.
//
//   LIMINAL_SERVER_MODE=1          turn server mode on
//   LIMINAL_ALLOWED_HOSTS=a,b      extra host names the network guard accepts,
//                                  e.g. liminal.example.ts.net. A leading dot
//                                  (".example.ts.net") accepts any subdomain.
//   LIMINAL_TRUST_PROXY=1          behind `tailscale serve` or Caddy on the
//                                  same machine: trust X-Forwarded-* from it

const SERVER_MODE = process.env.LIMINAL_SERVER_MODE === '1';

function parseHosts(raw) {
  return String(raw || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter(Boolean);
}

const EXTRA_HOSTS = parseHosts(process.env.LIMINAL_ALLOWED_HOSTS);

function extraHostAllowed(host) {
  return EXTRA_HOSTS.some((h) => (h.startsWith('.') ? host.endsWith(h) : host === h));
}

module.exports = {
  SERVER_MODE,
  EXTRA_HOSTS,
  extraHostAllowed,
  TRUST_PROXY: process.env.LIMINAL_TRUST_PROXY === '1',
  // Off by default: after the first (admin) account, sign-up needs an invite.
  // LIMINAL_OPEN_SIGNUP=1 lets anyone who can reach the server sign up.
  OPEN_SIGNUP: SERVER_MODE && process.env.LIMINAL_OPEN_SIGNUP === '1',
};

// ── Machine-wide settings on a shared server ────────────────────────────────
// On the desktop every setting is the user's own. On a home server some of
// them reach the machine itself, so they are fixed or admin-only:
//   FIXED       come from the environment (.env); nobody changes them in the
//               app. A per-user value could otherwise point the server at an
//               arbitrary URL or folder.
//   ADMIN_ONLY  one value for everyone, set by the admin in Settings.
const FIXED_SETTINGS = {
  chatterbox_url: () => process.env.LIMINAL_TTS_URL || 'http://tts:8100',
  voices_path: () => '',
  tts_device: () => 'auto',        // the GPU is picked in .env (TTS_GPU)
  llm_device: () => 'auto',
  builtin_device: () => 'auto',    // the built-in engine's GPU is LLM_GPU in .env
  backup_location: () => '',       // the server's own backups are set in .env
  auto_backup_enabled: () => 'false',
};
// builtin_model / builtin_ctx drive the one shared llama-server process: as
// per-person values, two people on different models would restart it under
// each other mid-reply.
const ADMIN_ONLY_SETTINGS = new Set(['ollama_url', 'tts_model', 'whisper_model', 'builtin_model', 'builtin_ctx']);

/** Express middleware: in server mode, only the admin may continue. */
function requireAdminOnServer(req, res, next) {
  if (!SERVER_MODE) return next();
  const me = require('./database').prepare('SELECT is_admin FROM users WHERE id = ?').get(req.userId);
  if (!me?.is_admin) return res.status(403).json({ error: 'Only the server admin can change this.' });
  next();
}

/** Express middleware: not available on a home server (set in .env instead). */
function desktopOnly(req, res, next) {
  if (!SERVER_MODE) return next();
  res.status(400).json({ error: 'On a home server this is set in the .env file, not in the app.' });
}

function isAdmin(userId) {
  return !!require('./database').prepare('SELECT is_admin FROM users WHERE id = ?').get(userId)?.is_admin;
}

module.exports.FIXED_SETTINGS = FIXED_SETTINGS;
module.exports.ADMIN_ONLY_SETTINGS = ADMIN_ONLY_SETTINGS;
module.exports.requireAdminOnServer = requireAdminOnServer;
module.exports.desktopOnly = desktopOnly;
module.exports.isAdmin = isAdmin;

// ── Sharing an Ollama with other apps ────────────────────────────────────────
// OLLAMA_NUM_CTX: Liminal normally asks for an 8K or 16K context per call.
// Ollama reloads a model whenever a call asks for a different context than
// it's loaded with, so on an Ollama shared with other apps every Liminal call
// could reload a big model.
//   model   use the model's own num_ctx (from its Modelfile, via /api/show)
//           whenever it's at least what Liminal needs; otherwise Liminal's
//   <n>     always send this one size
//   (empty) Liminal's own sizes, as on the desktop
const LIMINAL_MAX_CTX = 16384; // the largest context Liminal asks for (reflect, chat)
const _modelCtx = new Map(); // `${url}|${model}` → { ctx, at }
async function modelfileNumCtx(url, model) {
  const key = `${url}|${model}`;
  const hit = _modelCtx.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.ctx;
  let ctx = null;
  try {
    const r = await fetch(`${url}/api/show`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }), signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      // The Modelfile's PARAMETER num_ctx, not model_info's context_length
      // (the architecture's maximum, which isn't what it's loaded with).
      const m = /^num_ctx\s+(\d+)/m.exec((await r.json()).parameters || '');
      ctx = m ? parseInt(m[1], 10) : null;
    }
  } catch { /* unknown: fall back to Liminal's size */ }
  _modelCtx.set(key, { ctx, at: Date.now() });
  return ctx;
}
async function resolveOllamaNumCtx(url, model, requested) {
  const v = String(process.env.OLLAMA_NUM_CTX || '').trim().toLowerCase();
  if (v === 'model') {
    const own = await modelfileNumCtx(url, model);
    if (own && own >= requested) return own;
    // No (or too small a) num_ctx of its own: always send Liminal's largest
    // size, so calls don't alternate 8K/16K and reload it between them.
    return Math.max(requested, LIMINAL_MAX_CTX);
  }
  const n = parseInt(v, 10);
  return n > 0 ? n : requested;
}

// OLLAMA_FALLBACK_MODEL + OLLAMA_FALLBACK_WHEN: while any of the listed files
// exists (e.g. a "game mode is on" marker another tool writes), use the
// fallback model for chat and photos instead of the usual one, so Liminal
// doesn't pull a big model back onto a GPU that's busy with something else.
const FALLBACK_FILES = String(process.env.OLLAMA_FALLBACK_WHEN || '').split(',').map((s) => s.trim()).filter(Boolean);
function ollamaModelOverride() {
  const model = (process.env.OLLAMA_FALLBACK_MODEL || '').trim();
  if (!model || !FALLBACK_FILES.length) return null;
  const fs = require('fs');
  return FALLBACK_FILES.some((f) => { try { return fs.existsSync(f); } catch { return false; } }) ? model : null;
}

// Can this Ollama model read images? (Its /api/show "capabilities".)
async function ollamaModelHasVision(url, model) {
  try {
    const r = await fetch(`${url}/api/show`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }), signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return false;
    return ((await r.json()).capabilities || []).includes('vision');
  } catch { return false; }
}

module.exports.resolveOllamaNumCtx = resolveOllamaNumCtx;
module.exports.ollamaModelHasVision = ollamaModelHasVision;
module.exports.ollamaModelOverride = ollamaModelOverride;
