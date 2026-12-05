const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../database');
const { DATA_DIR } = require('../paths');
const jwt = require('jsonwebtoken');
const authMiddleware = require('../middleware/auth');
const { signToken, requireAuth } = authMiddleware;
const userCrypto = require('../services/userCrypto');
const rowCrypto = require('../services/rowCrypto');
const personBackups = require('../services/personBackups');
const yubikeyCrypto = require('../services/yubikeyCrypto');
const yubikeyNative = require('../services/yubikeyNative');
const { migrateLegacyUserRows } = require('../services/legacyRowMigration');
const lockout = require('../services/lockout');
const serverMode = require('../serverMode');
const crypto = require('crypto');

// Home-server mode: every response that hands out a session token also sets
// the media cookie, so <img> tags can load that person's photos and avatar.
if (serverMode.SERVER_MODE) {
  router.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body) => {
      if (body && typeof body.token === 'string') {
        try { authMiddleware.setMediaCookie(req, res, jwt.decode(body.token).userId); } catch {}
      }
      return json(body);
    };
    next();
  });
}

// Invite links carry a random token; only its SHA-256 is stored.
function hashInvite(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}
function findUsableInvite(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;
  return db.prepare(`
    SELECT id FROM invites
    WHERE token_hash = ? AND used_at IS NULL AND expires_at > CURRENT_TIMESTAMP
  `).get(hashInvite(token)) || null;
}

// Localised "you're locked out" message — caller can override.
function lockoutErrorPayload(state) {
  return {
    error: 'Account temporarily locked due to repeated failed attempts.',
    locked: true,
    seconds_remaining: state.secondsRemaining,
    consecutive_lockouts: state.consecutive_lockouts,
  };
}

const avatarDir = path.join(DATA_DIR, 'avatars');
if (!fs.existsSync(avatarDir)) fs.mkdirSync(avatarDir, { recursive: true });

// Avatars are images only. The file's extension comes from its checked type,
// never from the uploaded name — a file kept as .html or .svg would be served
// as a page that runs script on the app's own origin.
const AVATAR_EXT_BY_TYPE = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };
const AVATAR_TYPE_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };

const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: avatarDir,
    filename: (req, file, cb) => {
      cb(null, `user_${req.userId}${AVATAR_EXT_BY_TYPE[file.mimetype] || '.png'}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|gif|webp)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Only image files allowed'));
  },
});

const SALT_ROUNDS = 12;

// Columns we load for crypto-sensitive paths. Kept narrow to avoid accidentally
// logging blobs elsewhere.
const KEY_FIELDS = `password_salt, recovery_salt, user_key_by_password, user_key_by_recovery, recovery_key_by_password, encryption_version, yubikey_enabled, yubikey_credential_id, yubikey_prf_salt, user_key_by_yubikey`;

// ── GET /api/auth/status ─────────────────────────────────────────────────────
// Returns whether any users exist (for first-launch detection)
router.get('/status', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) as n FROM users').get().n;
  res.json({
    hasUsers: count > 0,
    serverMode: serverMode.SERVER_MODE,
    // On a home server, only the very first account may sign up freely; the
    // rest need an invite link from the admin, unless sign-up is set open.
    signupOpen: !serverMode.SERVER_MODE || count === 0 || serverMode.OPEN_SIGNUP,
  });
});

// ── GET /api/auth/invite/:token ─────────────────────────────────────────────
// Lets the sign-up screen say up front whether an invite link still works.
router.get('/invite/:token', (req, res) => {
  res.json({ valid: !!findUsableInvite(req.params.token) });
});

// ── POST /api/auth/logout ───────────────────────────────────────────────────
// Clears the media cookie. The journal key stays loaded for the person's
// other devices; it goes when the server restarts.
router.post('/logout', (req, res) => {
  // Home server: back up this person's journal on the way out, like the
  // desktop app does when it closes (see personBackups).
  personBackups.onSignOut(authMiddleware.mediaUserId(req));
  authMiddleware.clearMediaCookie(res);
  res.json({ success: true });
});

// ── POST /api/auth/register ──────────────────────────────────────────────────
router.post('/register', async (req, res) => {
  const { username, password, agreed_to_terms } = req.body;
  if (!username?.trim()) return res.status(400).json({ error: 'Username is required' });
  if (!password || password.length < 4) return res.status(400).json({ error: 'Password must be at least 4 characters' });
  if (!agreed_to_terms) return res.status(400).json({ error: 'You must agree to the Terms of Service' });

  // Home server: sign-up is closed once the first (admin) account exists;
  // after that a single-use invite link is needed. Everyone still picks their
  // own password, so nobody else — the admin included — can open their journal.
  // Checked before the username, so nobody without an invite can probe which
  // usernames exist.
  const inviteToken = req.body.invite;
  if (serverMode.SERVER_MODE) {
    const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if (users > 0 && !serverMode.OPEN_SIGNUP && !findUsableInvite(inviteToken)) {
      return res.status(403).json({ error: 'Sign-up needs an invite link from the person who runs this server.', invite_required: true });
    }
  }

  const existing = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username.trim());
  if (existing) return res.status(409).json({ error: 'Username already taken' });

  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  const { userKey, recoveryKey, fields } = userCrypto.createKeySlots(password);

  let userId;
  try {
    userId = db.transaction(() => {
      // Re-checked inside the transaction: two people can't both use one invite,
      // and two first sign-ups can't both become admin.
      const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
      let invite = null;
      if (serverMode.SERVER_MODE && users > 0) {
        invite = inviteToken ? findUsableInvite(inviteToken) : null;
        if (!invite && !serverMode.OPEN_SIGNUP) throw Object.assign(new Error('This invite link has already been used or has expired.'), { status: 403 });
      }
      const result = db.prepare(`
        INSERT INTO users (
          username, password_hash, terms_accepted_at,
          password_salt, recovery_salt,
          user_key_by_password, user_key_by_recovery, recovery_key_by_password,
          encryption_version, is_admin
        ) VALUES (?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        username.trim(), hash,
        fields.password_salt, fields.recovery_salt,
        fields.user_key_by_password, fields.user_key_by_recovery, fields.recovery_key_by_password,
        serverMode.SERVER_MODE && users === 0 ? 1 : 0,
      );
      if (invite) {
        db.prepare('UPDATE invites SET used_at = CURRENT_TIMESTAMP, used_by = ? WHERE id = ?').run(result.lastInsertRowid, invite.id);
      }
      return result.lastInsertRowid;
    })();
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message, invite_required: true });
    if (/UNIQUE/.test(err.message)) return res.status(409).json({ error: 'Username already taken' });
    throw err;
  }

  rowCrypto.setUserKey(userId, userKey);
  personBackups.rememberPassword(userId, password);
  db.prepare('INSERT INTO portrait (user_id) VALUES (?)').run(userId);

  const token = signToken(userId, username.trim());
  // recovery_key is returned ONCE on registration — frontend must show it to
  // the user and make them confirm they've saved it before proceeding.
  res.json({ token, username: username.trim(), onboarding_complete: false, recovery_key: recoveryKey });
});

// ── POST /api/auth/login ─────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

  const user = db.prepare(`SELECT id, username, password_hash, onboarding_complete, ${KEY_FIELDS} FROM users WHERE username = ? COLLATE NOCASE`).get(username.trim());
  if (!user) return res.status(401).json({ error: 'Invalid username or password' });

  // Lockout gate. Refuse all unlock attempts while lockout_until is in the
  // future, regardless of credential correctness — even a correct password
  // doesn't bypass an active cooldown.
  const preState = lockout.getStateByUserId(user.id, req.ip);
  if (preState?.locked) return res.status(429).json(lockoutErrorPayload(preState));

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) {
    const post = lockout.recordFailure(user.id, req.ip);
    if (post?.locked) return res.status(429).json(lockoutErrorPayload(post));
    return res.status(401).json({
      error: 'Invalid username or password',
      attempts_before_lockout: post?.attempts_before_lockout,
    });
  }

  let recoveryKeyToShow = null;

  // Optional YubiKey 2FA gate. When enabled the password-only wrapper of
  // user_key was dropped at enrollment, so we have nothing to unwrap with at
  // this stage. Issue a short-lived step-up token and let the renderer
  // complete a WebAuthn PRF assertion via /login-yubikey.
  if (user.encryption_version === 1 && user.yubikey_enabled && user.user_key_by_yubikey) {
    // Home server: no YubiKey step (see routes/yubikey.js). This account's
    // journal only opens with the key or the recovery key, and recovering
    // also turns YubiKey off, after which the password works here.
    if (serverMode.SERVER_MODE) {
      return res.status(403).json({
        error: 'This account has a YubiKey, which a home server can\'t use. Choose "Forgot password?" and sign in with your recovery key; you can keep your password. After that, your password works here.',
        yubikey_not_supported: true,
      });
    }
    const stepUp = jwt.sign(
      { userId: user.id, username: user.username, step_up: 'yubikey' },
      authMiddleware.getSecret(),
      { expiresIn: '2m' }
    );
    // Successful password — but don't reset the lockout streak yet. The
    // second factor still has to pass. recordSuccess fires in /login-yubikey.
    return res.json({
      yubikey_required: true,
      step_up_token: stepUp,
      credential_id: Buffer.from(user.yubikey_credential_id).toString('base64'),
      prf_salt: Buffer.from(user.yubikey_prf_salt).toString('base64'),
      onboarding_complete: !!user.onboarding_complete,
      username: user.username,
    });
  }

  if (user.encryption_version === 1 && user.user_key_by_password) {
    // Standard case: unwrap user key.
    const userKey = userCrypto.unlockWithPassword(password, user);
    if (!userKey) {
      // Password matches bcrypt but key unwrap failed — shouldn't happen unless
      // the row is corrupted. Refuse to log in rather than silently break things.
      return res.status(500).json({ error: 'Account key could not be unlocked. Please contact support.' });
    }
    rowCrypto.setUserKey(user.id, userKey);
    personBackups.rememberPassword(user.id, password);
  } else {
    // Legacy user with no wrapped keys yet. Generate slots, encrypt existing
    // rows, and return the recovery key so the UI can show it.
    const { userKey, recoveryKey, fields } = userCrypto.createKeySlots(password);
    rowCrypto.setUserKey(user.id, userKey);
    personBackups.rememberPassword(user.id, password);
    try {
      migrateLegacyUserRows(user.id);
    } catch (err) {
      rowCrypto.clearUserKey(user.id);
      console.error('[auth] legacy row migration failed:', err);
      return res.status(500).json({ error: 'Could not migrate your journal to encrypted storage. Please try again.' });
    }
    db.prepare(`
      UPDATE users SET
        password_salt = ?, recovery_salt = ?,
        user_key_by_password = ?, user_key_by_recovery = ?, recovery_key_by_password = ?,
        encryption_version = 1
      WHERE id = ?
    `).run(
      fields.password_salt, fields.recovery_salt,
      fields.user_key_by_password, fields.user_key_by_recovery, fields.recovery_key_by_password,
      user.id,
    );
    recoveryKeyToShow = recoveryKey;
  }

  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  // Successful unlock — clear the failed-attempt streak and any consecutive-
  // lockouts counter so the schedule starts fresh on the next bad streak.
  lockout.recordSuccess(user.id, req.ip);
  const token = signToken(user.id, user.username);
  res.json({
    token,
    username: user.username,
    onboarding_complete: !!user.onboarding_complete,
    recovery_key: recoveryKeyToShow,
  });
});

// ── POST /api/auth/login-yubikey ────────────────────────────────────────────
// Second step of the YubiKey-gated login. The renderer has already verified
// the password via /login (which returned a 2-minute step_up_token) and
// completed a WebAuthn PRF assertion against the user's enrolled credential.
// We use the prf_output to unwrap user_key_by_yubikey and complete the login.
router.post('/login-yubikey', async (req, res) => {
  if (serverMode.SERVER_MODE) return res.status(400).json({ error: 'YubiKey sign-in isn\'t available on a home server.' });
  const { step_up_token, prf_output } = req.body || {};
  if (!step_up_token || !prf_output) {
    return res.status(400).json({ error: 'step_up_token and prf_output required' });
  }

  let payload;
  try {
    payload = jwt.verify(step_up_token, authMiddleware.getSecret());
  } catch {
    return res.status(401).json({ error: 'Step-up token expired or invalid. Please re-enter your password.' });
  }
  if (payload.step_up !== 'yubikey' || !payload.userId) {
    return res.status(401).json({ error: 'Invalid step-up token' });
  }

  const user = db.prepare(`SELECT id, username, onboarding_complete, ${KEY_FIELDS} FROM users WHERE id = ?`).get(payload.userId);
  if (!user || !user.yubikey_enabled || !user.user_key_by_yubikey) {
    return res.status(400).json({ error: 'YubiKey is not enabled on this account' });
  }

  const preState = lockout.getStateByUserId(user.id, req.ip);
  if (preState?.locked) return res.status(429).json(lockoutErrorPayload(preState));

  let prfBuf;
  try { prfBuf = Buffer.from(prf_output, 'base64'); } catch { prfBuf = null; }
  if (!prfBuf || prfBuf.length !== 32) {
    return res.status(400).json({ error: 'Invalid prf_output' });
  }

  const userKey = yubikeyCrypto.unwrapUserKeyWithPrf(user.user_key_by_yubikey, prfBuf);
  if (!userKey) {
    const post = lockout.recordFailure(user.id, req.ip);
    if (post?.locked) return res.status(429).json(lockoutErrorPayload(post));
    return res.status(401).json({
      error: 'Hardware key did not match. Try tapping the correct key.',
      attempts_before_lockout: post?.attempts_before_lockout,
    });
  }

  rowCrypto.setUserKey(user.id, userKey);
  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  lockout.recordSuccess(user.id, req.ip);
  const token = signToken(user.id, user.username);
  res.json({
    token,
    username: user.username,
    onboarding_complete: !!user.onboarding_complete,
  });
});

// ── POST /api/auth/login-yubikey-native ─────────────────────────────────────
// macOS counterpart of /login-yubikey. Instead of accepting a prf_output
// the renderer extracted via WebAuthn, this endpoint spawns the bundled
// yubikey_helper itself (Electron's Chromium on macOS can't surface the
// FIDO2 PIN dialog so the browser path doesn't work there). On first call
// without a PIN the helper returns PIN_REQUIRED; the frontend shows a PIN
// field and re-posts here with the user-supplied PIN.
router.post('/login-yubikey-native', async (req, res) => {
  if (serverMode.SERVER_MODE) return res.status(400).json({ error: 'YubiKey sign-in isn\'t available on a home server.' });
  const { step_up_token, pin } = req.body || {};
  if (!step_up_token) return res.status(400).json({ error: 'step_up_token required' });

  let payload;
  try {
    payload = jwt.verify(step_up_token, authMiddleware.getSecret());
  } catch {
    return res.status(401).json({ error: 'Step-up token expired or invalid. Please re-enter your password.' });
  }
  if (payload.step_up !== 'yubikey' || !payload.userId) {
    return res.status(401).json({ error: 'Invalid step-up token' });
  }

  const user = db.prepare(`SELECT id, username, onboarding_complete, ${KEY_FIELDS} FROM users WHERE id = ?`).get(payload.userId);
  if (!user || !user.yubikey_enabled || !user.user_key_by_yubikey) {
    return res.status(400).json({ error: 'YubiKey is not enabled on this account' });
  }

  const preState = lockout.getStateByUserId(user.id, req.ip);
  if (preState?.locked) return res.status(429).json(lockoutErrorPayload(preState));

  let helperResult;
  try {
    helperResult = await yubikeyNative.assert({
      credentialId: Buffer.from(user.yubikey_credential_id).toString('base64'),
      salt: Buffer.from(user.yubikey_prf_salt).toString('base64'),
      pin,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'YubiKey helper failed' });
  }

  if (helperResult.error_code === yubikeyNative.PIN_REQUIRED_CODE) {
    return res.status(422).json({
      error: helperResult.error,
      error_code: yubikeyNative.PIN_REQUIRED_CODE,
    });
  }
  if (helperResult.error) {
    return res.status(400).json({ error: helperResult.error });
  }

  let prfBuf;
  try { prfBuf = Buffer.from(helperResult.prf_output, 'base64'); } catch { prfBuf = null; }
  if (!prfBuf || prfBuf.length !== 32) {
    return res.status(500).json({ error: 'Helper returned invalid prf_output' });
  }

  const userKey = yubikeyCrypto.unwrapUserKeyWithPrf(user.user_key_by_yubikey, prfBuf);
  if (!userKey) {
    const post = lockout.recordFailure(user.id, req.ip);
    if (post?.locked) return res.status(429).json(lockoutErrorPayload(post));
    return res.status(401).json({
      error: 'Hardware key did not match. Try tapping the correct key.',
      attempts_before_lockout: post?.attempts_before_lockout,
    });
  }

  rowCrypto.setUserKey(user.id, userKey);
  db.prepare('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?').run(user.id);
  lockout.recordSuccess(user.id, req.ip);
  const token = signToken(user.id, user.username);
  res.json({
    token,
    username: user.username,
    onboarding_complete: !!user.onboarding_complete,
  });
});

// ── POST /api/auth/change ────────────────────────────────────────────────────
router.post('/change', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword required' });
  if (newPassword.length < 4) return res.status(400).json({ error: 'New password must be at least 4 characters' });

  const user = db.prepare(`SELECT password_hash, ${KEY_FIELDS} FROM users WHERE id = ?`).get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = await bcrypt.compare(currentPassword, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });

  const userKey = userCrypto.unlockWithPassword(currentPassword, user);
  const currentRecoveryKey = userCrypto.decryptRecoveryKey(currentPassword, user);
  if (!userKey || !currentRecoveryKey) {
    return res.status(500).json({ error: 'Account key could not be read with current password' });
  }

  const hash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  const rewrap = userCrypto.rewrapPassword(userKey, newPassword, currentRecoveryKey);
  db.prepare(`
    UPDATE users SET
      password_hash = ?,
      password_salt = ?,
      user_key_by_password = ?,
      recovery_key_by_password = ?
    WHERE id = ?
  `).run(
    hash,
    rewrap.password_salt,
    rewrap.user_key_by_password,
    rewrap.recovery_key_by_password,
    req.userId,
  );
  rowCrypto.setUserKey(req.userId, userKey);
  personBackups.rememberPassword(req.userId, newPassword);
  res.json({ success: true });
});

// ── POST /api/auth/recover ──────────────────────────────────────────────────
// Forgot password flow: unlock via recovery key, then set a new password.
router.post('/recover', async (req, res) => {
  const { username, recovery_key, newPassword } = req.body;
  if (!username || !recovery_key || !newPassword) {
    return res.status(400).json({ error: 'username, recovery_key and newPassword required' });
  }
  if (newPassword.length < 4) return res.status(400).json({ error: 'New password must be at least 4 characters' });

  const user = db.prepare(`SELECT id, username, ${KEY_FIELDS} FROM users WHERE username = ? COLLATE NOCASE`).get(username.trim());
  if (!user || user.encryption_version !== 1) {
    return res.status(401).json({ error: 'Account not found or not recoverable' });
  }

  // Lockout gate — recovery shares the same counter as login.
  const preState = lockout.getStateByUserId(user.id, req.ip);
  if (preState?.locked) return res.status(429).json(lockoutErrorPayload(preState));

  const userKey = userCrypto.unlockWithRecovery(recovery_key, user);
  if (!userKey) {
    const post = lockout.recordFailure(user.id, req.ip);
    if (post?.locked) return res.status(429).json(lockoutErrorPayload(post));
    return res.status(401).json({
      error: 'Recovery key did not match',
      attempts_before_lockout: post?.attempts_before_lockout,
    });
  }

  // Rewrap with the new password. The recovery key itself is unchanged — the
  // user may still have it written down. rewrapPassword needs the current
  // recovery key string; we have it from input (after normalizing).
  //
  // Also clear any YubiKey enrollment. The most common reason a user runs
  // the recovery flow is because they lost their hardware key; without this
  // reset they'd recover the password but still be gated by a key they no
  // longer have. After recovery they can re-enroll a new key from Settings.
  const normalizedRk = userCrypto.normalizeRecoveryKey(recovery_key);
  const hash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  const rewrap = userCrypto.rewrapPassword(userKey, newPassword, normalizedRk);
  db.prepare(`
    UPDATE users SET
      password_hash = ?,
      password_salt = ?,
      user_key_by_password = ?,
      recovery_key_by_password = ?,
      yubikey_enabled = 0,
      yubikey_credential_id = NULL,
      yubikey_prf_salt = NULL,
      user_key_by_yubikey = NULL,
      last_login = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    hash,
    rewrap.password_salt,
    rewrap.user_key_by_password,
    rewrap.recovery_key_by_password,
    user.id,
  );

  rowCrypto.setUserKey(user.id, userKey);
  personBackups.rememberPassword(user.id, newPassword);
  // Successful unlock via recovery key — clear the lockout streak.
  lockout.recordSuccess(user.id, req.ip);
  const token = signToken(user.id, user.username);
  res.json({ token, username: user.username });
});

// ── POST /api/auth/recovery-key/view ────────────────────────────────────────
// Requires password. Returns the current recovery key string.
router.post('/recovery-key/view', requireAuth, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Password required' });

  const user = db.prepare(`SELECT password_hash, ${KEY_FIELDS} FROM users WHERE id = ?`).get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Password is incorrect' });

  const rk = userCrypto.decryptRecoveryKey(password, user);
  if (!rk) return res.status(500).json({ error: 'Could not read recovery key' });
  res.json({ recovery_key: rk });
});

// ── POST /api/auth/recovery-key/regenerate ──────────────────────────────────
// Requires password. Generates a new recovery key (old one stops working).
router.post('/recovery-key/regenerate', requireAuth, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Password required' });

  const user = db.prepare(`SELECT password_hash, ${KEY_FIELDS} FROM users WHERE id = ?`).get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Password is incorrect' });

  const userKey = userCrypto.unlockWithPassword(password, user);
  if (!userKey) return res.status(500).json({ error: 'Could not unlock account key' });

  const { recoveryKey, fields } = userCrypto.rotateRecoveryKey(userKey, password, user.password_salt);
  db.prepare(`
    UPDATE users SET
      recovery_salt = ?,
      user_key_by_recovery = ?,
      recovery_key_by_password = ?
    WHERE id = ?
  `).run(
    fields.recovery_salt,
    fields.user_key_by_recovery,
    fields.recovery_key_by_password,
    req.userId,
  );
  res.json({ recovery_key: recoveryKey });
});

// ── GET /api/auth/me ─────────────────────────────────────────────────────────
router.get('/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT username, onboarding_complete, avatar_path, layout_preference, quiz_completed, tutorials_seen, is_admin FROM users WHERE id = ?').get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });
  let tutorialsSeen = [];
  try { const parsed = JSON.parse(user.tutorials_seen || '[]'); if (Array.isArray(parsed)) tutorialsSeen = parsed; } catch {}
  res.json({
    user_id: req.userId,
    username: user.username,
    onboarding_complete: !!user.onboarding_complete,
    avatar_url: user.avatar_path ? `/api/auth/avatar/${req.userId}?t=${Date.now()}` : null,
    layout_preference: user.layout_preference || 'liminal',
    quiz_completed: !!user.quiz_completed,
    tutorials_seen: tutorialsSeen,
    key_loaded: rowCrypto.hasUserKey(req.userId),
    server_mode: serverMode.SERVER_MODE,
    is_admin: serverMode.SERVER_MODE && !!user.is_admin,
  });
});

// ── POST /api/auth/avatar ───────────────────────────────────────────────────
router.post('/avatar', requireAuth, authMiddleware.keepUserContext(avatarUpload.single('avatar')), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const relativePath = `avatars/${req.file.filename}`;
  db.prepare('UPDATE users SET avatar_path = ? WHERE id = ?').run(relativePath, req.userId);
  res.json({ success: true, avatar_url: `/api/auth/avatar/${req.userId}?t=${Date.now()}` });
});

// ── GET /api/auth/avatar/:userId ────────────────────────────────────────────
router.get('/avatar/:userId', (req, res) => {
  // Home server: only your own avatar, by the media cookie set at sign-in.
  if (serverMode.SERVER_MODE && authMiddleware.mediaUserId(req) !== Number(req.params.userId)) {
    return res.status(404).json({ error: 'No avatar' });
  }
  const user = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(req.params.userId);
  if (!user?.avatar_path) return res.status(404).json({ error: 'No avatar' });
  const type = AVATAR_TYPE_BY_EXT[path.extname(user.avatar_path).toLowerCase()];
  if (!type) return res.status(404).json({ error: 'No avatar' });
  const filePath = path.join(DATA_DIR, user.avatar_path);
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
  res.set({
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  res.sendFile(filePath, { headers: { 'Content-Type': type } });
});

// ── POST /api/auth/complete-onboarding ──────────────────────────────────────
router.post('/complete-onboarding', requireAuth, (req, res) => {
  db.prepare('UPDATE users SET onboarding_complete = 1 WHERE id = ?').run(req.userId);
  res.json({ success: true });
});

// ── POST /api/auth/quiz-result { layout: 'witness' | 'seeker' | 'attuned' } ─
// Recorded when the user finishes (or skips) the onboarding personality quiz.
// Drives the home-screen layout and slider defaults — the actual slider
// values are written separately to /api/portrait by the onboarding flow.
const VALID_LAYOUT_PREFS = new Set(['witness', 'seeker', 'attuned', 'liminal']);
router.post('/quiz-result', requireAuth, (req, res) => {
  const layout = String(req.body?.layout || '').toLowerCase();
  if (!VALID_LAYOUT_PREFS.has(layout)) {
    return res.status(400).json({ error: `layout must be one of ${Array.from(VALID_LAYOUT_PREFS).join(', ')}` });
  }
  db.prepare('UPDATE users SET layout_preference = ?, quiz_completed = 1 WHERE id = ?').run(layout, req.userId);
  res.json({ success: true, layout_preference: layout });
});

// ── POST /api/auth/tutorial-seen { id: 'home' | ... } ───────────────────────
// Append a tour id to users.tutorials_seen (idempotent — won't double-add).
function readTutorialsSeen(userId) {
  const row = db.prepare('SELECT tutorials_seen FROM users WHERE id = ?').get(userId);
  try { const parsed = JSON.parse(row?.tutorials_seen || '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
}
router.post('/tutorial-seen', requireAuth, (req, res) => {
  const id = String(req.body?.id || '').trim();
  if (!id) return res.status(400).json({ error: 'id is required' });
  const seen = readTutorialsSeen(req.userId);
  if (!seen.includes(id)) seen.push(id);
  db.prepare('UPDATE users SET tutorials_seen = ? WHERE id = ?').run(JSON.stringify(seen), req.userId);
  res.json({ success: true, tutorials_seen: seen });
});

// ── POST /api/auth/tutorial-reset { id: 'home' | 'all' } ────────────────────
// Remove a single tour id (so its first-visit auto-trigger fires again) or
// clear the whole array. Used by the Settings → Replay tutorials buttons.
router.post('/tutorial-reset', requireAuth, (req, res) => {
  const id = String(req.body?.id || '').trim();
  if (!id) return res.status(400).json({ error: 'id is required' });
  const next = id === 'all' ? [] : readTutorialsSeen(req.userId).filter((x) => x !== id);
  db.prepare('UPDATE users SET tutorials_seen = ? WHERE id = ?').run(JSON.stringify(next), req.userId);
  res.json({ success: true, tutorials_seen: next });
});

// Wipe all data for a user. Shared between password-authenticated delete and
// recovery-key-authenticated wipe (the latter exists so a user who forgets
// their password can still satisfy Apple 5.1.1(v) / Google account-deletion
// requirements).
function wipeUserData(uid) {
  const avatarRow = db.prepare('SELECT avatar_path FROM users WHERE id = ?').get(uid);
  const entryIds = db.prepare('SELECT id FROM entries WHERE user_id = ?').all(uid).map((r) => r.id);
  // Their automatic backups go too. First, while the username and chosen
  // folder still exist to find them by.
  personBackups.forget(uid);

  db.prepare('DELETE FROM reflections WHERE entry_id IN (SELECT id FROM entries WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM entry_embeddings WHERE entry_id IN (SELECT id FROM entries WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM entry_versions WHERE entry_id IN (SELECT id FROM entries WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM note_reflections WHERE note_id IN (SELECT id FROM notes WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM note_versions WHERE note_id IN (SELECT id FROM notes WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM oracle_messages WHERE session_id IN (SELECT id FROM oracle_sessions WHERE user_id = ?)').run(uid);
  db.prepare('DELETE FROM entries WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM notes WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM oracle_sessions WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM memories WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM memories_audit WHERE user_id = ?').run(uid);
  // Drop this user's items from the shared librarian index once the deletes above are done.
  setImmediate(() => require('../services/librarianService').pruneDeleted().catch(() => {}));
  db.prepare('DELETE FROM memory WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM portrait WHERE user_id = ?').run(uid);
  db.prepare('DELETE FROM home_layouts WHERE user_id = ?').run(uid);
  // Everything else the account owns — summaries of the journal (home
  // insights, photo descriptions, life context) used to survive deletion.
  for (const table of ['life_context', 'image_descriptions', 'locked_tags', 'core_tags',
    'daily_cards', 'home_cache', 'youtube_transcripts', 'memories_archive']) {
    try { db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(uid); } catch { /* table not created yet */ }
  }
  // thread_nodes is ON DELETE CASCADE on thread_id
  db.prepare('DELETE FROM threads WHERE user_id = ?').run(uid);
  // Per-user scoped settings live as `key::userId` (see settingsService).
  db.prepare("DELETE FROM settings WHERE key LIKE ?").run(`%::${uid}`);
  try { db.prepare('DELETE FROM user_migrations WHERE user_id = ?').run(uid); } catch { /* table not created yet */ }
  db.prepare('DELETE FROM users WHERE id = ?').run(uid);
  // A home server always keeps an admin: if the last one left, the oldest
  // remaining account takes over.
  if (serverMode.SERVER_MODE && !db.prepare('SELECT 1 FROM users WHERE is_admin = 1').get()) {
    db.prepare('UPDATE users SET is_admin = 1 WHERE id = (SELECT MIN(id) FROM users)').run();
  }

  rowCrypto.clearUserKey(uid);

  if (avatarRow?.avatar_path) {
    try {
      const avatarFile = path.join(DATA_DIR, avatarRow.avatar_path);
      if (fs.existsSync(avatarFile)) fs.unlinkSync(avatarFile);
    } catch (err) {
      console.warn('[delete-account] avatar unlink failed:', err.message);
    }
  }
  // Images that older imports copied in for these entries.
  for (const id of entryIds) {
    try { fs.rmSync(path.join(DATA_DIR, 'journal-media', String(id)), { recursive: true, force: true }); } catch {}
  }
  // The librarian's index is shared by every account on this machine; the
  // deleted user's items are pruned above (librarianService.pruneDeleted).
}

// ── DELETE /api/auth/account ─────────────────────────────────────────────────
// Password-authenticated deletion.
router.delete('/account', requireAuth, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Password required' });

  const user = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.userId);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Incorrect password' });

  wipeUserData(req.userId);
  res.json({ success: true });
});

// ── POST /api/auth/wipe-with-recovery-key ────────────────────────────────────
// Recovery-key-authenticated deletion. For users who forgot their password
// and want to wipe everything rather than recover. Required by Apple 5.1.1(v)
// and Google account-deletion guidance: a forgotten-password user must still
// be able to delete their data.
router.post('/wipe-with-recovery-key', (req, res) => {
  const { username, recovery_key } = req.body || {};
  if (!username || !recovery_key) {
    return res.status(400).json({ error: 'username and recovery_key required' });
  }

  const user = db.prepare(`SELECT id, ${KEY_FIELDS} FROM users WHERE username = ? COLLATE NOCASE`).get(username.trim());
  if (!user || user.encryption_version !== 1) {
    return res.status(401).json({ error: 'Account not found or not recoverable' });
  }

  // Lockout gate — wipe-with-recovery-key shares the same counter. Stops a
  // brute-force attacker from skipping the login lockout by switching to
  // this endpoint to guess recovery keys.
  const preState = lockout.getStateByUserId(user.id, req.ip);
  if (preState?.locked) return res.status(429).json(lockoutErrorPayload(preState));

  const userKey = userCrypto.unlockWithRecovery(recovery_key, user);
  if (!userKey) {
    const post = lockout.recordFailure(user.id, req.ip);
    if (post?.locked) return res.status(429).json(lockoutErrorPayload(post));
    return res.status(401).json({
      error: 'Recovery key did not match',
      attempts_before_lockout: post?.attempts_before_lockout,
    });
  }

  // No need to call recordSuccess here — wipeUserData destroys the row.
  wipeUserData(user.id);
  res.json({ success: true });
});

// ── GET /api/auth/lockout/:username ─────────────────────────────────────────
// Public status endpoint for the unlock UI's countdown. Returns the state
// object that the frontend polls. Returns the same shape with locked:false /
// failed_attempts:0 for non-existent usernames so we don't leak which
// usernames exist.
router.get('/lockout/:username', (req, res) => {
  const state = lockout.getStateByUsername(req.params.username, req.ip);
  if (!state) {
    return res.json({
      locked: false,
      seconds_remaining: 0,
      failed_attempts: 0,
      attempts_before_lockout: lockout.MAX_ATTEMPTS,
      consecutive_lockouts: 0,
    });
  }
  res.json({
    locked: state.locked,
    seconds_remaining: state.secondsRemaining,
    failed_attempts: state.failed_attempts,
    attempts_before_lockout: state.attempts_before_lockout,
    consecutive_lockouts: state.consecutive_lockouts,
  });
});

module.exports = router;
module.exports.wipeUserData = wipeUserData;
