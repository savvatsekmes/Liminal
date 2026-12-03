/**
 * A safety copy of the database, taken once before a data migration runs.
 *
 * Some updates change how existing data is stored (each account getting its
 * own search index, more fields encrypted with the account's key). Before the
 * first of those changes touches anything, this saves a complete, consistent
 * copy of liminal.db to DATA_DIR/backups/pre-migration/. It is taken once per
 * migration tag and never deleted automatically.
 *
 * The copy holds exactly what the database held: journal content stays
 * encrypted with each account's key, as it is in the live file.
 */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../paths');

const DIR = path.join(DATA_DIR, 'backups', 'pre-migration');
const pending = new Map(); // tag → Promise<string|null>

function doneKey(tag) {
  return `pre_migration_backup_${tag}`;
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
    const done = db.prepare('SELECT value FROM settings WHERE key = ?').get(doneKey(tag));
    if (done?.value) return null;
    const mark = (value) => db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(doneKey(tag), value);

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

module.exports = { ensure, DIR };
