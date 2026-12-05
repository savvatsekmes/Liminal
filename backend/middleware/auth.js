const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { runWithUserContext } = require('../services/settingsService');

// Fresh per-process JWT secret. Intentionally NOT persisted: rotating the
// secret on every backend restart invalidates all existing tokens, so closing
// and reopening Liminal forces the user back through PasswordGate. This is the
// desired behaviour for a single-user, locally-stored journal — the cost of
// re-typing a password on launch is worth not leaving the app silently
// authenticated for 30 days after a single login.
//
// Home-server mode can set LIMINAL_JWT_SECRET (the installer generates one)
// so restarts don't invalidate tokens. Journals still lock on restart: each
// person's key lives only in memory, so requireAuth below sends anyone whose
// key isn't loaded back to the login screen.
const serverMode = require('../serverMode');
const FIXED_SECRET = process.env.LIMINAL_JWT_SECRET || '';
if (FIXED_SECRET && FIXED_SECRET.length < 32) {
  throw new Error('LIMINAL_JWT_SECRET must be at least 32 characters');
}
const SESSION_SECRET = FIXED_SECRET || crypto.randomBytes(32).toString('hex');

function getSecret() {
  return SESSION_SECRET;
}

// The session itself was rejected (missing, expired or for a deleted
// account). The frontend logs out only on this header — a 401 from a route's
// own password check ("Current password is incorrect") must not.
function rejectSession(res, error) {
  res.set('X-Session-Invalid', '1');
  return res.status(401).json({ error });
}

// Lazy: database.js isn't loaded until the first authenticated request.
let userExistsStmt = null;
function userExists(userId) {
  if (!userExistsStmt) userExistsStmt = require('../database').prepare('SELECT 1 FROM users WHERE id = ?');
  return !!userExistsStmt.get(userId);
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return rejectSession(res, 'Not authenticated');
  }
  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), getSecret());
  } catch {
    return rejectSession(res, 'Invalid or expired token');
  }
  // A deleted account's token stops working straight away.
  if (!userExists(decoded.userId)) return rejectSession(res, 'Account no longer exists');
  // Media-only tokens (the cookie below) and the 2-minute YubiKey step-up
  // token from /login never open the API: the step-up token only proves the
  // password, and is checked by /login-yubikey itself.
  if (decoded.scope || decoded.step_up) return rejectSession(res, 'Invalid or expired token');
  // Server mode: after a restart the token may still verify, but the journal
  // key is gone until the person signs in again.
  if (serverMode.SERVER_MODE && !require('../services/rowCrypto').hasUserKey(decoded.userId)) {
    return rejectSession(res, 'Please sign in again');
  }
  req.userId = decoded.userId;
  req.username = decoded.username;
  if (serverMode.SERVER_MODE) require('../services/personBackups').noteRequest(decoded.userId, req);
  // Run the rest of the handler chain inside this user's settings context
  // so any s.get/s.set during the request automatically uses the per-user
  // namespace (e.g. chatterbox_voice::5 instead of the global key).
  runWithUserContext(decoded.userId, () => next());
}

function signToken(userId, username) {
  return jwt.sign({ userId, username }, getSecret(), { expiresIn: '30d' });
}

// ── Media cookie (home-server mode) ─────────────────────────────────────────
// <img> tags can't send the Authorization header, so photos and avatars are
// authorised by an httpOnly, SameSite=Strict cookie set at sign-in. It holds
// a separate token scoped to media; requireAuth refuses it, so it can never
// be used to call the API (and SameSite keeps other sites from sending it).
const MEDIA_COOKIE = 'liminal_media';
const MEDIA_MAX_AGE_S = 30 * 24 * 3600;

function setMediaCookie(req, res, userId) {
  const token = jwt.sign({ userId, scope: 'media' }, getSecret(), { expiresIn: MEDIA_MAX_AGE_S });
  const parts = [`${MEDIA_COOKIE}=${token}`, 'Path=/api/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${MEDIA_MAX_AGE_S}`];
  if (req.secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearMediaCookie(res) {
  res.append('Set-Cookie', `${MEDIA_COOKIE}=; Path=/api/; HttpOnly; SameSite=Strict; Max-Age=0`);
}

/** The user id the media cookie belongs to, or null. */
function mediaUserId(req) {
  const raw = String(req.headers.cookie || '')
    .split(';').map((c) => c.trim())
    .find((c) => c.startsWith(`${MEDIA_COOKIE}=`));
  if (!raw) return null;
  try {
    const decoded = jwt.verify(raw.slice(MEDIA_COOKIE.length + 1), getSecret());
    if (decoded.scope !== 'media' || !userExists(decoded.userId)) return null;
    return Number(decoded.userId);
  } catch { return null; }
}

// File uploads (multer) parse the body in stream callbacks, which lose the
// per-request user context that requireAuth set up. Settings read or written
// afterwards then hit the machine-wide values instead of this person's. Wrap
// an upload middleware with this to restore the context once it finishes.
function keepUserContext(upload) {
  return (req, res, next) => upload(req, res, (err) => {
    if (err) return next(err);
    if (req.userId) return runWithUserContext(req.userId, () => next());
    return next();
  });
}

module.exports = { requireAuth, signToken, getSecret, setMediaCookie, clearMediaCookie, mediaUserId, keepUserContext };
