const express = require('express');
const router = express.Router();
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { DATA_DIR } = require('../paths');
const s = require('../services/settingsService');

// Everything except the status probe needs a session: these routes run the
// GPU, restart the TTS server and read journal text aloud, and the backend is
// reachable from other devices on the network. (Phone/browser clients log in
// like the desktop app, so they have a token too.) requireAuth also binds the
// per-user settings context, so s.get('chatterbox_voice') etc. resolve to
// this user's choices.
const { requireAuth } = require('../middleware/auth');
router.use((req, res, next) => (
  req.method === 'GET' && req.path === '/status' ? next() : requireAuth(req, res, next)
));

// Home server: the TTS container can't read Liminal's database, so the admin's
// model choice travels with each request. (The desktop TTS server reads it
// from SQLite itself.)
function serverModelFields() {
  if (!require('../serverMode').SERVER_MODE) return {};
  const m = require('../services/settingsService').get('tts_model');
  return ['turbo', 'original', 'multilingual'].includes(m) ? { english_model: m } : {};
}

function getChatterboxUrl() {
  return require('../services/settingsService').get('chatterbox_url') || 'http://localhost:8100';
}

// If Electron is hosting this backend, it exposes a localhost control endpoint
// that can spawn the on-demand TTS server. This lets remote clients (mobile,
// other computers on the LAN) trigger TTS even when no Electron window has
// logged in yet — without it, /api/tts/speak would 503 until someone on the
// host machine used TTS first.
async function ensureTtsViaControl() {
  const controlUrl = process.env.LIMINAL_CONTROL_URL;
  if (!controlUrl) return false;
  try {
    const r = await fetch(`${controlUrl}/tts/ensure`, {
      method: 'POST',
      headers: { 'X-Liminal-Control': process.env.LIMINAL_CONTROL_TOKEN || '' },
      signal: AbortSignal.timeout(45000),
    });
    if (!r.ok) return false;
    const data = await r.json();
    return !!data.ok;
  } catch {
    return false;
  }
}

// Fire-and-forget ping so main.js can keep TTS resident while remote browser
// users are active (window in tray wouldn't otherwise know about them).
function pingTtsKeepalive() {
  const controlUrl = process.env.LIMINAL_CONTROL_URL;
  if (!controlUrl) return;
  fetch(`${controlUrl}/tts/keepalive`, {
    method: 'POST',
    headers: { 'X-Liminal-Control': process.env.LIMINAL_CONTROL_TOKEN || '' },
    signal: AbortSignal.timeout(2000),
  }).catch(() => {});
}

async function isChatterboxOnline() {
  try {
    const r = await fetch(`${getChatterboxUrl()}/v1/models`, {
      signal: AbortSignal.timeout(2000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

function getTtsDefaults() {
  const s = require('../services/settingsService');
  return {
    voice:       s.get('chatterbox_voice') || 'Imogen.wav',
    exaggeration: parseFloat(s.get('chatterbox_exaggeration') || '0.6'),
    cfg_weight:   parseFloat(s.get('chatterbox_cfg_weight')   || '0.10'),
    temperature:  parseFloat(s.get('chatterbox_temperature')  || '1.3'),
  };
}

function voicesDir() {
  return require('../services/settingsService').get('voices_path') || path.join(DATA_DIR, 'voices');
}

// Only a file that's actually in the voices folder may be used as a voice.
// The TTS server would otherwise accept any path on disk (or a network
// share) as the voice-clone reference.
function safeVoice(voice, fallback) {
  if (typeof voice !== 'string' || !voice) return fallback;
  const name = path.basename(voice);
  if (name !== voice || !['.wav', '.mp3'].includes(path.extname(name).toLowerCase())) return fallback;
  return fs.existsSync(path.join(voicesDir(), name)) ? name : fallback;
}

// A dropped upstream connection must end this response, not crash the
// backend with an unhandled 'error' on the piped body.
function pipeAudio(upstream, res) {
  upstream.body.on('error', () => res.destroy());
  upstream.body.pipe(res);
}

// User voice uploads have been removed. Liminal ships with a curated set of
// voice references licensed from the CSTR VCTK Corpus (CC BY 4.0); allowing
// arbitrary user uploads creates right-of-publicity / deepfake exposure that
// is not appropriate for a journalling app.

// ── GET /api/tts/status ───────────────────────────────────────────────────────
router.get('/status', async (req, res) => {
  const url = getChatterboxUrl();
  try {
    const response = await fetch(`${url}/v1/models`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return res.json({ online: false, voices: [] });
    // Also fetch device info for compat_mode / compute capability
    try {
      const devRes = await fetch(`${url}/device`, { signal: AbortSignal.timeout(2000) });
      const dev = await devRes.json();
      return res.json({ online: true, voices: [], ...dev });
    } catch {
      return res.json({ online: true, voices: [] });
    }
  } catch {
    res.json({ online: false, voices: [] });
  }
});

// ── GET /api/tts/voices ───────────────────────────────────────────────────────
router.get('/voices', async (req, res) => {
  const dir = voicesDir();
  let voices = [];
  if (fs.existsSync(dir)) {
    voices = fs.readdirSync(dir)
      .filter(f => ['.wav', '.mp3'].includes(path.extname(f).toLowerCase()))
      .map(f => ({ filename: f, name: path.basename(f, path.extname(f)), local: true }));
  }
  res.json(voices);
});

// ── POST /api/tts/speak ───────────────────────────────────────────────────────
router.post('/speak', async (req, res) => {
  if (typeof req.body.text !== 'string' || !req.body.text) return res.status(400).json({ error: 'text is required' });

  const s = require('../services/settingsService');
  const provider = req.body.provider || s.get('tts_mode') || 'chatterbox';

  if (provider === 'openai') {
    return speakOpenAI(req, res, s);
  }

  // Chatterbox: ensure the TTS server is running before forwarding. Without
  // this, remote clients (mobile/other computers) would fail because the
  // on-demand spawn was only triggered by the Electron renderer's IPC.
  if (!(await isChatterboxOnline())) {
    await ensureTtsViaControl();
  }
  // Cheap fire-and-forget so main.js knows someone's actively using TTS
  // (keeps the model resident when the window is in the tray).
  pingTtsKeepalive();

  return speakChatterbox(req, res, s);
});

// ── POST /api/tts/ensure ─────────────────────────────────────────────────────
// Remote-triggerable spawn endpoint so non-Electron clients (mobile browsers)
// can warm up TTS before calling /speak.
router.post('/ensure', async (_req, res) => {
  if (await isChatterboxOnline()) return res.json({ ok: true });
  const ok = await ensureTtsViaControl();
  res.json({ ok });
});

// ── POST /api/tts/preload ────────────────────────────────────────────────────
// Pre-warm a specific model (turbo / original / multilingual) so the next
// /speak call doesn't wait on the swap. Frontend calls this on language
// change and after the Settings "Set" click, then shows a loading toast
// while this returns. No audio produced; just triggers the swap server-side.
router.post('/preload', async (req, res) => {
  const { kind, language } = req.body || {};
  // Make sure the server is up before asking it to swap
  if (!(await isChatterboxOnline())) {
    await ensureTtsViaControl();
  }
  pingTtsKeepalive();
  const url = getChatterboxUrl();
  try {
    const r = await fetch(`${url}/v1/preload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: kind || null, language: language || null, ...serverModelFields() }),
      signal: AbortSignal.timeout(120000), // model load can take ~30-60s
    });
    if (!r.ok) {
      const errText = await r.text();
      return res.status(502).json({ error: 'Preload failed', detail: errText });
    }
    const data = await r.json();
    res.json(data);
  } catch (err) {
    res.status(503).json({ error: 'Chatterbox not reachable', detail: err.message });
  }
});

async function speakChatterbox(req, res, s) {
  const defaults = getTtsDefaults();
  const voice = safeVoice(req.body.voice, defaults.voice);
  const {
    text,
    exaggeration = defaults.exaggeration,
    cfg_weight   = defaults.cfg_weight,
    temperature  = defaults.temperature,
    model        = 'chatterbox',
  } = req.body;
  const language = req.body.language || s.get('language') || 'en';
  // Never log the text itself — it's the user's journal.
  console.log(`[tts] /speak voice=${voice} lang=${language} chars=${text.length}`);

  const url = getChatterboxUrl();
  const processedText = preprocessText(text);

  try {
    const chatterboxRes = await fetch(`${url}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'chatterbox',
        input: processedText,
        voice: voice,
        exaggeration: Number(exaggeration),
        cfg_weight: Number(cfg_weight),
        temperature: Number(temperature),
        language,
        ...serverModelFields(),
      }),
      signal: AbortSignal.timeout(120000),
    });

    if (!chatterboxRes.ok) {
      const errText = await chatterboxRes.text();
      return res.status(502).json({ error: 'Chatterbox TTS failed', detail: errText });
    }

    const contentType = chatterboxRes.headers.get('content-type') || 'audio/wav';
    res.setHeader('Content-Type', contentType);
    pipeAudio(chatterboxRes, res);
  } catch (err) {
    res.status(503).json({ error: 'Chatterbox server not reachable', fallback: true });
  }
}

async function speakOpenAI(req, res, s) {
  const { text, voice } = req.body;
  const apiKey = s.get('openai_api_key');
  if (!apiKey) return res.status(503).json({ error: 'OpenAI API key not configured' });

  const selectedVoice = voice || s.get('openai_tts_voice') || 'nova';

  try {
    const openaiRes = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'tts-1',
        input: preprocessText(text),
        voice: selectedVoice,
        response_format: 'mp3',
      }),
      signal: AbortSignal.timeout(30000),
    });

    if (!openaiRes.ok) {
      const errText = await openaiRes.text();
      return res.status(502).json({ error: 'OpenAI TTS failed', detail: errText });
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    pipeAudio(openaiRes, res);
  } catch (err) {
    res.status(503).json({ error: 'OpenAI TTS request failed', detail: err.message });
  }
}

function preprocessText(text) {
  return text.replace(
    /\b(\d{1,2}):(\d{2})\s*(am|pm)\b/gi,
    (_, h, m, period) => `${h} ${m} ${period.toUpperCase()}`
  );
}

// POST /api/tts/pin-gpu { gpuName: 'NVIDIA GeForce RTX 4090' | 'auto' | 'cpu' | 'mps' }
// Saves the tts_device setting and restarts the TTS server so it picks up
// the new device on its next load. TTS reads tts_device from SQLite at spawn,
// so a simple kill + respawn via Electron's control server is enough.
const { requireAdminOnServer, desktopOnly } = require('../serverMode');
router.post('/pin-gpu', desktopOnly, async (req, res) => {
  const { gpuName } = req.body || {};
  if (!gpuName) return res.status(400).json({ error: 'gpuName is required' });
  try {
    const s = require('../services/settingsService');
    // Machine-level singleton — write the bare key, NOT a per-user namespace.
    // The Python TTS server reads `SELECT value FROM settings WHERE key='tts_device'`
    // at spawn; a per-user write (`tts_device::<userId>`) would silently fail to
    // be picked up because the TTS process has no user context.
    s.setGlobal('tts_device', gpuName);

    // Kill the TTS server; Electron's child-exit handler nulls ttsProc so the
    // next /tts/ensure respawns with the new tts_device value read from SQLite.
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/f', '/t', '/im', 'tts_server.exe'], { stdio: 'ignore', windowsHide: true });
    } else {
      // macOS/Linux: matches both the PyInstaller binary and `python tts_server.py` dev mode.
      spawnSync('pkill', ['-f', 'tts_server'], { stdio: 'ignore' });
    }

    await new Promise(r => setTimeout(r, 500));

    // Ask Electron to respawn TTS immediately rather than waiting for the next speak call.
    const ok = await ensureTtsViaControl();
    res.json({
      ok: true,
      gpu: gpuName,
      respawned: ok,
      message: ok
        ? `TTS restarted on ${gpuName === 'auto' ? 'auto' : gpuName}.`
        : `Setting saved. TTS will use ${gpuName} on next speak.`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/tts/pin-model { model: 'turbo' | 'original' | 'multilingual' }
// English-only preference. Non-English text always uses the multilingual model
// regardless. Unlike pin-gpu, this does NOT kill+respawn — the running server
// can swap models in-process via /v1/preload. The frontend calls /api/tts/preload
// right after, so the model swap happens on the live server (toast visible
// during the load) instead of being hidden inside a respawn. Why: a respawn
// auto-loads the model during boot before /api/tts/preload arrives, which
// makes the loading toast flash for a fraction of a second instead of staying
// up for the actual ~5-30s swap.
router.post('/pin-model', requireAdminOnServer, async (req, res) => {
  const { model } = req.body || {};
  if (!['turbo', 'original', 'multilingual'].includes(model)) {
    return res.status(400).json({ error: "model must be 'turbo', 'original', or 'multilingual'" });
  }
  try {
    const s = require('../services/settingsService');
    // Machine-level singleton (see pin-gpu for full reasoning) — write the
    // bare key so the Python TTS server's bare-key SELECT picks it up.
    s.setGlobal('tts_model', model);
    res.json({
      ok: true,
      model,
      message: `Switched to ${model === 'turbo' ? 'Chatterbox Turbo' : model === 'original' ? 'Chatterbox' : 'Chatterbox Multilingual'}.`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.serverModelFields = serverModelFields;
