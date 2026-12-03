// Home-server admin: the people on this server and the invite links that let
// new people join. Mounted only in server mode (LIMINAL_SERVER_MODE=1).
//
// The admin manages accounts, never their contents: every journal stays
// encrypted with its owner's own password, so the admin can't read one,
// reset someone's password or recover a forgotten one. Removing an account
// deletes it and everything in it.

const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../database');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);
router.use((req, res, next) => {
  const me = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(req.userId);
  if (!me?.is_admin) return res.status(403).json({ error: 'Only the server admin can do this.' });
  next();
});

const INVITE_DAYS_DEFAULT = 7;
const INVITE_DAYS_MAX = 30;

function hashInvite(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ── People ───────────────────────────────────────────────────────────────────
router.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT id, username, created_at, last_login, is_admin
    FROM users ORDER BY id ASC
  `).all().map((u) => ({ ...u, is_admin: !!u.is_admin, is_you: u.id === req.userId }));
  res.json({ users });
});

// Make someone an admin, or stop them being one. There is always one admin.
router.post('/users/:id/admin', express.json(), (req, res) => {
  const id = Number(req.params.id);
  const makeAdmin = req.body?.is_admin === true;
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'No such account' });
  if (!makeAdmin) {
    const admins = db.prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').get().n;
    if (admins <= 1) return res.status(400).json({ error: 'There has to be at least one admin.' });
  }
  db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(makeAdmin ? 1 : 0, id);
  res.json({ success: true });
});

// Remove another person's account and everything in it. The admin is asked
// to type the username, so a mis-click can't do it. (Your own account is
// deleted from Settings → Account, with your password.)
router.delete('/users/:id', express.json(), (req, res) => {
  const id = Number(req.params.id);
  if (id === req.userId) return res.status(400).json({ error: 'Delete your own account from Settings → Account.' });
  const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'No such account' });
  if (String(req.body?.confirm_username || '').toLowerCase() !== user.username.toLowerCase()) {
    return res.status(400).json({ error: 'Type the username to confirm.' });
  }
  require('./auth').wipeUserData(id);
  console.log(`[admin] user ${req.userId} removed account ${id}`);
  res.json({ success: true });
});

// ── Invites ──────────────────────────────────────────────────────────────────
router.get('/invites', (req, res) => {
  const invites = db.prepare(`
    SELECT i.id, i.note, i.created_at, i.expires_at, i.used_at, u.username AS used_by
    FROM invites i LEFT JOIN users u ON u.id = i.used_by
    ORDER BY i.created_at DESC LIMIT 100
  `).all().map((i) => ({
    ...i,
    status: i.used_at ? 'used' : (Date.parse(`${i.expires_at}Z`) <= Date.now() ? 'expired' : 'open'),
  }));
  res.json({ invites });
});

// A single-use link. The token is shown once, here; only its hash is kept.
router.post('/invites', express.json(), (req, res) => {
  const note = String(req.body?.note || '').trim().slice(0, 80);
  const days = Math.min(INVITE_DAYS_MAX, Math.max(1, parseInt(req.body?.days, 10) || INVITE_DAYS_DEFAULT));
  const token = crypto.randomBytes(24).toString('base64url');
  const r = db.prepare(`
    INSERT INTO invites (token_hash, note, created_by, expires_at)
    VALUES (?, ?, ?, datetime('now', ?))
  `).run(hashInvite(token), note, req.userId, `+${days} days`);
  // The link points at the address the admin is using right now.
  const link = `${req.protocol}://${req.get('host')}/?invite=${token}`;
  res.json({ id: r.lastInsertRowid, link, days });
});

router.delete('/invites/:id', (req, res) => {
  const r = db.prepare('DELETE FROM invites WHERE id = ? AND used_at IS NULL').run(Number(req.params.id));
  res.json({ success: r.changes > 0 });
});

// ── Server backups ───────────────────────────────────────────────────────────
router.get('/backups', (req, res) => {
  res.json(require('../services/serverBackup').info());
});

router.post('/backups/run', async (req, res) => {
  try {
    res.json(await require('../services/serverBackup').backupNow());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
