/**
 * Home server: automatic backups of each person's journal, like the desktop
 * app's backup when it closes.
 *
 * A backup is made when someone signs out, and when they have changed
 * something and then gone quiet for their auto-lock time (Settings → Auto-lock
 * after; 30 minutes if that is "Never"). That covers a session timing out and
 * a browser simply being closed. Nothing changed since the last one → no new
 * file. Settings → Data also has "Back up now".
 *
 * Where: like the desktop app. There you pick a folder and the app writes
 * into <folder>/Liminal_Backup/<username>. Here the admin picks the top
 * folder people may choose from (LIMINAL_PEOPLE_BACKUP_DIR, e.g. a NAS share;
 * default LIMINAL_BACKUP_DIR/people), each person picks a folder inside it in
 * Settings → Data (default: the top folder itself), and the server adds
 * Liminal_Backup/<username> the same way the desktop app does. Pointing both
 * apps at the same share puts their backups in the same folder.
 *
 * Files are named liminal-server-backup-<time>-u<id>.liminal: not
 * "liminal-backup-…", because the desktop app keeps only its newest 10 of
 * those in a folder and would delete the server's (and the reverse). Each
 * person's clean-up only touches their own -u<id> files, so a shared folder
 * is safe. Each file is an ordinary .liminal backup that opens with the
 * person's password, on the server or in the desktop app.
 *
 * The server never keeps the password: at sign-in it derives the backup's
 * outer key from it (the same scrypt a restore repeats) and holds only that
 * key, in memory, next to the journal key it already holds. After a restart
 * nobody has one until they sign in again, so backups resume from then.
 *
 * A NAS share that isn't mounted looks like an empty local folder, and
 * backups would quietly land on the server's own disk. With
 * LIMINAL_PEOPLE_BACKUP_REQUIRE_EXISTING=1 the server never creates a
 * Liminal_Backup folder: it backs up only when <base>/Liminal_Backup is
 * already there (on the real share), and otherwise skips, keeps the change
 * pending, and shows a warning in Settings → Data.
 */

const fs = require('fs');
const path = require('path');
const serverMode = require('../serverMode');

const BACKUP_DIR = process.env.LIMINAL_BACKUP_DIR ? path.resolve(process.env.LIMINAL_BACKUP_DIR) : null;
const ROOT = process.env.LIMINAL_PEOPLE_BACKUP_DIR
  ? path.resolve(process.env.LIMINAL_PEOPLE_BACKUP_DIR)
  : (BACKUP_DIR ? path.join(BACKUP_DIR, 'people') : null);
const LABEL = String(process.env.LIMINAL_PEOPLE_BACKUP_LABEL || '').trim() || "the server's backup folder";
const ENABLED = serverMode.SERVER_MODE && !!ROOT && process.env.LIMINAL_PERSON_BACKUPS !== '0';
const KEEP = Math.min(100, Math.max(1, parseInt(process.env.LIMINAL_PERSON_BACKUP_KEEP, 10) || 10));
const DEFAULT_IDLE_MIN = 30;
const CHECK_EVERY_MS = 60 * 1000;
const FOLDER_SETTING = 'server_backup_folder';
const REQUIRE_EXISTING = process.env.LIMINAL_PEOPLE_BACKUP_REQUIRE_EXISTING === '1';

// userId → { outer: {salt, key} | null, dirty, lastChange, running }
const people = new Map();

function entry(userId) {
  const id = Number(userId);
  if (!people.has(id)) people.set(id, { outer: null, dirty: false, lastChange: 0, running: false });
  return people.get(id);
}

const ownFile = (userId) => new RegExp(`^liminal-server-backup-.+-u${Number(userId)}\\.liminal$`);

// ── Folders ──────────────────────────────────────────────────────────────────

/** The desktop app's folder name for a username (electron/main.js). */
function desktopFolderName(username) {
  return String(username || '').replace(/[^\p{L}\p{N} ._-]/gu, '_').replace(/^\.+/, '_').slice(0, 64) || 'backups';
}

/** A folder inside ROOT, as a relative path ('' = ROOT itself). Up to 6
 *  levels of plain names; nothing that could climb out. */
function cleanFolder(input) {
  const parts = String(input || '').split(/[\\/]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length > 6) throw Object.assign(new Error('That folder is too deep.'), { status: 400 });
  for (const p of parts) {
    if (p.length > 64 || p.startsWith('.') || !/^[\p{L}\p{N} ._-]+$/u.test(p)) {
      throw Object.assign(new Error('Folder names can use letters, numbers, spaces, dots, dashes and underscores, and can\'t start with a dot.'), { status: 400 });
    }
  }
  const rel = parts.join('/');
  const abs = path.resolve(ROOT, rel);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) throw Object.assign(new Error('That folder is outside the backup folder.'), { status: 400 });
  return rel;
}

function usernameOf(userId) {
  try { return require('../database').prepare('SELECT username FROM users WHERE id = ?').get(Number(userId))?.username || ''; }
  catch { return ''; }
}

/** The base folder this person picked, relative to ROOT ('' = ROOT). */
function folderOf(userId) {
  let chosen = '';
  try { chosen = require('./settingsService').getForUser(FOLDER_SETTING, Number(userId)) || ''; } catch {}
  try { return cleanFolder(chosen); } catch { return ''; }
}

/** <base>/Liminal_Backup/<username>, as the desktop app does. */
function subPath(userId) {
  return path.join('Liminal_Backup', desktopFolderName(usernameOf(userId)));
}

function personDir(userId) {
  return path.join(ROOT, folderOf(userId), subPath(userId));
}

/** False when the backup folder can't be reached (a share that isn't
 *  mounted): with REQUIRE_EXISTING, <base>/Liminal_Backup must already exist. */
function folderAvailable(userId) {
  if (!REQUIRE_EXISTING) return true;
  try { return fs.statSync(path.join(ROOT, folderOf(userId), 'Liminal_Backup')).isDirectory(); }
  catch { return false; }
}

/** Folder browser for Settings → Data: the sub-folders of one folder. */
function listFolders(input) {
  const rel = cleanFolder(input);
  let names = [];
  try {
    names = fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !/^[.#@$]/.test(d.name) && /^[\p{L}\p{N} ._-]+$/u.test(d.name))
      .map((d) => d.name).sort((a, b) => a.localeCompare(b)).slice(0, 300);
  } catch {
    throw Object.assign(new Error("That folder can't be opened."), { status: 404 });
  }
  return { label: LABEL, path: rel, folders: names };
}

function ownFiles(userId) {
  try {
    const dir = personDir(userId);
    const re = ownFile(userId);
    return fs.readdirSync(dir).filter((f) => re.test(f)).sort();
  } catch { return []; }
}

// ── Keys and activity ────────────────────────────────────────────────────────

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
const NOT_A_CHANGE = /^\/api\/(tts|stt|auth\/(logout|login|me)|settings\/(backup|auto-backup|test-))/;

/** Auth middleware calls this for every signed-in request. */
function noteRequest(userId, req) {
  if (!ENABLED || !userId) return;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
  if (NOT_A_CHANGE.test(req.originalUrl || req.url || '')) return;
  const e = entry(userId);
  e.dirty = true;
  e.lastChange = Date.now();
}

/** How many backups this person keeps: their "Max backups" (the same
 *  setting the desktop app uses), else LIMINAL_PERSON_BACKUP_KEEP. */
function keepFor(userId) {
  // Only this person's own choice; the built-in settings default (10) would
  // otherwise hide the server's default.
  let v = NaN;
  try {
    const row = require('../database').prepare('SELECT value FROM settings WHERE key = ?').get(`max_backups::${Number(userId)}`);
    v = parseInt(row?.value, 10);
  } catch {}
  return v >= 1 ? Math.min(100, v) : KEEP;
}

function idleMs(userId) {
  let min = DEFAULT_IDLE_MIN;
  try {
    const v = parseInt(require('./settingsService').getForUser('lock_timeout_minutes', userId), 10);
    if (v > 0) min = v;
  } catch {}
  return min * 60 * 1000;
}

// ── Backing up ───────────────────────────────────────────────────────────────

/** Writes a backup if anything changed since the last one (or `force`).
 *  Returns the file name, or null when there was nothing to do. Throws only
 *  when `force` is set, so "Back up now" can show the reason. */
async function backupNow(userId, reason, { force = false } = {}) {
  if (!ENABLED) {
    if (force) throw Object.assign(new Error('Automatic backups are turned off on this server.'), { status: 400 });
    return null;
  }
  const e = entry(userId);
  if (e.running || (!force && !e.dirty)) return null;
  if (!e.outer || !require('./rowCrypto').hasUserKey(userId)) {
    if (force) throw Object.assign(new Error('Sign out and back in once, then try again.'), { status: 409 });
    return null;
  }
  if (!folderAvailable(userId)) {
    // Stay dirty, so the idle check tries again once the share is back.
    if (!e.warnedOffline) {
      console.warn(`[person-backup] user ${userId}: skipped (${reason}), ${path.join(ROOT, folderOf(userId), 'Liminal_Backup')} isn't there (share not mounted?)`);
      e.warnedOffline = true;
    }
    if (force) throw Object.assign(new Error(`Can't reach ${LABEL} right now, so nothing was saved. Check that it's switched on and connected, then try again.`), { status: 503 });
    return null;
  }
  e.warnedOffline = false;
  e.running = true;
  const startedChange = e.lastChange;
  try {
    const buf = require('../routes/settings').buildUserBackup(Number(userId), e.outer);
    const dir = personDir(userId);
    fs.mkdirSync(dir, { recursive: true });
    const name = `liminal-server-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-u${Number(userId)}.liminal`;
    const tmp = path.join(dir, `.${name}.partial`);
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, path.join(dir, name));
    // Anything changed while this was being written still needs a backup.
    if (e.lastChange === startedChange) e.dirty = false;
    for (const old of ownFiles(userId).slice(0, -keepFor(userId))) {
      try { fs.rmSync(path.join(dir, old), { force: true }); } catch {}
    }
    console.log(`[person-backup] user ${userId}: ${name} (${Math.round(buf.length / 1024)} KB, ${reason})`);
    return name;
  } catch (err) {
    console.warn(`[person-backup] user ${userId} failed (${reason}):`, err.message);
    if (force) throw Object.assign(new Error(`Backup failed: ${err.message}`), { status: 500 });
    return null;
  } finally {
    e.running = false;
  }
}

/** Sign-out: back up straight away. */
function onSignOut(userId) {
  if (!ENABLED || !userId) return;
  setImmediate(() => backupNow(userId, 'signed out'));
}

/** Account deleted: its own backup files go with it (the folder may hold
 *  other files, e.g. desktop backups, so only -u<id> files are removed). */
function forget(userId) {
  if (ROOT) {
    const dir = personDir(userId);
    for (const f of ownFiles(userId)) {
      try { fs.rmSync(path.join(dir, f), { force: true }); } catch {}
    }
  }
  people.delete(Number(userId));
}

/** What Settings → Data shows. */
function status(userId) {
  const files = ownFiles(userId);
  const last = files[files.length - 1];
  let lastAt = null;
  if (last) {
    try { lastAt = fs.statSync(path.join(personDir(userId), last)).mtime.toISOString(); } catch {}
  }
  return {
    enabled: ENABLED,
    label: LABEL,
    folder: ENABLED ? folderOf(userId) : '',
    sub: subPath(userId).split(path.sep).join('/'),
    keep: keepFor(userId),
    count: files.length,
    lastAt,
    ready: !!entry(userId).outer,
    available: ENABLED ? folderAvailable(userId) : true,
  };
}

/** Settings → Data: how many backups to keep (5, 10, 15 or 20, as on the
 *  desktop). Extra old files go at the next backup, as on the desktop. */
function setKeep(userId, keep) {
  if (!ENABLED) throw Object.assign(new Error('Automatic backups are turned off on this server.'), { status: 400 });
  const n = parseInt(keep, 10);
  if (![5, 10, 15, 20].includes(n)) throw Object.assign(new Error('Choose 5, 10, 15 or 20.'), { status: 400 });
  require('./settingsService').setForUser('max_backups', String(n), Number(userId));
  return status(userId);
}

/** Settings → Data: pick this person's base folder ('' = the top folder).
 *  It has to exist already, like a folder picked on the desktop. */
function setFolder(userId, input) {
  if (!ENABLED) throw Object.assign(new Error('Automatic backups are turned off on this server.'), { status: 400 });
  const rel = cleanFolder(input);
  let isDir = false;
  try { isDir = fs.statSync(path.join(ROOT, rel)).isDirectory(); } catch {}
  if (!isDir) throw Object.assign(new Error("That folder doesn't exist."), { status: 400 });
  require('./settingsService').setForUser(FOLDER_SETTING, rel, Number(userId));
  return status(userId);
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

module.exports = { ENABLED, rememberPassword, noteRequest, backupNow, onSignOut, forget, status, setFolder, setKeep, listFolders, cleanFolder, desktopFolderName };
