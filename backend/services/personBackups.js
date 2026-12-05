/**
 * Home server: automatic backups of each person's journal, like the desktop
 * app's backup when it closes.
 *
 * A backup is made when someone signs out, and when they have changed
 * something and then gone quiet for their auto-lock time (Settings → Auto-lock
 * after; 30 minutes if that is "Never"). That covers a session timing out and
 * a browser simply being closed. Nothing changed since the last one → no new
 * file.
 *
 * Each file is an ordinary .liminal backup, restorable on the server or in
 * the desktop app with the person's password. The server never keeps the
 * password: at sign-in it derives the backup's outer key from it (the same
 * scrypt a restore repeats) and holds only that key, in memory, next to the
 * journal key it already holds. After a server restart nobody has one until
 * they sign in again, so backups resume from the next sign-in.
 *
 * Files: LIMINAL_BACKUP_DIR/people/<userId>/liminal-backup-<time>.liminal,
 * newest LIMINAL_PERSON_BACKUP_KEEP (default 10) kept per person.
 */

const fs = require('fs');
const path = require('path');
const serverMode = require('../serverMode');

const BACKUP_DIR = process.env.LIMINAL_BACKUP_DIR ? path.resolve(process.env.LIMINAL_BACKUP_DIR) : null;
const ENABLED = serverMode.SERVER_MODE && !!BACKUP_DIR && process.env.LIMINAL_PERSON_BACKUPS !== '0';
const KEEP = Math.min(100, Math.max(1, parseInt(process.env.LIMINAL_PERSON_BACKUP_KEEP, 10) || 10));
const DEFAULT_IDLE_MIN = 30;
const CHECK_EVERY_MS = 60 * 1000;
const PREFIX = 'liminal-backup-';

// userId → { outer: {salt, key} | null, dirty, lastChange, running }
const people = new Map();

function entry(userId) {
  const id = Number(userId);
  if (!people.has(id)) people.set(id, { outer: null, dirty: false, lastChange: 0, running: false });
  return people.get(id);
}

function personDir(userId) {
  return path.join(BACKUP_DIR, 'people', String(Number(userId)));
}

/** Called wherever a password unlocks or re-wraps the journal key. */
function rememberPassword(userId, password) {
  if (!ENABLED || !password) return;
  try {
    entry(userId).outer = require('../routes/settings').backupOuterFromPassword(password);
  } catch (err) {
    console.warn(`[person-backup] could not prepare backups for user ${userId}:`, err.message);
  }
}

// Requests that don't change the journal.
const NOT_A_CHANGE = /^\/api\/(tts|stt|auth\/(logout|login|me)|settings\/(backup|test-))/;

/** Auth middleware calls this for every signed-in request. */
function noteRequest(userId, req) {
  if (!ENABLED || !userId) return;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
  if (NOT_A_CHANGE.test(req.originalUrl || req.url || '')) return;
  const e = entry(userId);
  e.dirty = true;
  e.lastChange = Date.now();
}

function idleMs(userId) {
  let min = DEFAULT_IDLE_MIN;
  try {
    const v = parseInt(require('./settingsService').getForUser('lock_timeout_minutes', userId), 10);
    if (v > 0) min = v;
  } catch {}
  return min * 60 * 1000;
}

/** Writes a backup now if anything changed since the last one. */
async function backupNow(userId, reason) {
  if (!ENABLED) return null;
  const e = entry(userId);
  if (!e.dirty || e.running) return null;
  if (!e.outer) return null; // not signed in since the server started
  const rowCrypto = require('./rowCrypto');
  if (!rowCrypto.hasUserKey(userId)) return null;
  e.running = true;
  const startedChange = e.lastChange;
  try {
    const buf = require('../routes/settings').buildUserBackup(Number(userId), e.outer);
    const dir = personDir(userId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const name = `${PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}.liminal`;
    const tmp = path.join(dir, `.${name}.partial`);
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
    // Anything changed while this was being written still needs a backup.
    if (e.lastChange === startedChange) e.dirty = false;
    prune(dir);
    console.log(`[person-backup] user ${userId}: ${name} (${Math.round(buf.length / 1024)} KB, ${reason})`);
    return name;
  } catch (err) {
    console.warn(`[person-backup] user ${userId} failed (${reason}):`, err.message);
    return null;
  } finally {
    e.running = false;
  }
}

function prune(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(PREFIX) && f.endsWith('.liminal')).sort();
  for (const old of files.slice(0, Math.max(0, files.length - KEEP))) {
    try { fs.rmSync(path.join(dir, old), { force: true }); } catch {}
  }
}

/** Sign-out: back up straight away. */
function onSignOut(userId) {
  if (!ENABLED || !userId) return;
  setImmediate(() => backupNow(userId, 'signed out'));
}

/** Account deleted: its backups go with it, and its outer key is dropped. */
function forget(userId) {
  people.delete(Number(userId));
  if (!BACKUP_DIR) return;
  try { fs.rmSync(personDir(userId), { recursive: true, force: true }); } catch {}
}

if (ENABLED) {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [userId, e] of people) {
      if (e.dirty && !e.running && now - e.lastChange >= idleMs(userId)) backupNow(userId, 'idle');
    }
  }, CHECK_EVERY_MS);
  timer.unref();
}

module.exports = { ENABLED, rememberPassword, noteRequest, backupNow, onSignOut, forget, personDir };
