/**
 * A safety copy of the database, taken once before a data migration runs.
 *
 * Some updates change how existing data is stored (each account getting its
 * own search index, more fields encrypted with the account's key). Before the
 * first of those changes touches anything, this saves a complete, consistent
 * copy of liminal.db to DATA_DIR/backups/pre-migration/. It is taken once per
 * migration tag and deleted after KEEP_DAYS (30) days (see cleanup()).
 *
 * The copy holds exactly what the database held: journal content stays
 * encrypted with each account's key, as it is in the live file.
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../paths');

const DIR = path.join(DATA_DIR, 'backups', 'pre-migration');
const pending = new Map(); // tag → Promise<string|null>

// Its own table, not settings (settings rows show in Settings and travel
// inside backups).
function table(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS migration_backups (
    tag     TEXT PRIMARY KEY,
    result  TEXT NOT NULL,
    done_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
}

/**
 * Make sure the copy for `tag` exists. Resolves with its path (or null when
 * nothing needed saving: a fresh install, or the copy was made earlier).
 * Rejects if the copy fails; callers must then NOT migrate.
 */
function ensure(tag) {
  if (!/^[a-z0-9-]+$/.test(tag)) throw new Error(`bad migration tag: ${tag}`);
  if (pending.has(tag)) return pending.get(tag);
  const p = (async () => {
    const db = require('../database');
    table(db);
    if (db.prepare('SELECT 1 FROM migration_backups WHERE tag = ?').get(tag)) return null;
    const mark = (result) => db.prepare('INSERT OR REPLACE INTO migration_backups (tag, result) VALUES (?, ?)').run(tag, result);

    // Nothing to protect on a brand-new install.
    const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    if (!users) { mark('not needed (no accounts yet)'); return null; }

    fs.mkdirSync(DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(DIR, `liminal-before-${tag}-${stamp}.db`);
    // SQLite's online backup: a consistent copy even while the app is writing.
    await db.backup(file);
    mark(file);
    console.log(`[migration] saved a copy of the database before "${tag}": ${file}`);
    return file;
  })();
  // A failure is not remembered, so the next attempt tries again.
  p.catch((err) => {
    console.error(`[migration] pre-migration backup for "${tag}" failed:`, err.message);
    pending.delete(tag);
  });
  pending.set(tag, p);
  return p;
}

// The copies hold whatever the migration then encrypted (older plain-text
// fields), so they don't stay forever: removed 30 days after they were made,
// long enough to notice a problem and roll back.
const KEEP_DAYS = 30;
function cleanup() {
  try {
    if (!fs.existsSync(DIR)) return;
    const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(DIR)) {
      if (!/^liminal-before-.*\.db$/.test(f)) continue;
      const full = path.join(DIR, f);
      if (fs.statSync(full).mtimeMs < cutoff) {
        fs.rmSync(full, { force: true });
        console.log(`[migration] removed the ${KEEP_DAYS}-day-old safety copy ${f}`);
      }
    }
  } catch (err) {
    console.warn('[migration] cleaning old safety copies failed:', err.message);
  }
}

module.exports = { ensure, cleanup, DIR, KEEP_DAYS };
