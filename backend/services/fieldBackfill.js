/**
 * Encrypts, once per account, fields that older versions stored as plain
 * text, now that new writes encrypt them:
 *
 *   oracle_sessions.title          (usually the opening words of the chat)
 *   portrait.character_description (the AI's written character portrait)
 *   image_descriptions.description (what's in someone's photos)
 *   life_context.text
 *   API keys saved in Settings     (<key>::<userId> rows)
 *
 * Home-page caches (home_cache) are simply cleared; they regenerate, now
 * encrypted. It runs after login, when the account's key is in memory, and
 * only after a copy of the database has been saved (preMigrationBackup).
 *
 * Rows already encrypted are left alone, so it's safe to run again; a row is
 * only rewritten from plaintext to ciphertext of the same text.
 */

const db = require('../database');
const rowCrypto = require('./rowCrypto');
const s = require('./settingsService');

const TAG = 'encrypt-more-fields';

// Which accounts have been through it. Its own table, not settings: settings
// rows show up in Settings and travel inside backups.
db.exec(`CREATE TABLE IF NOT EXISTS user_migrations (
  user_id INTEGER NOT NULL,
  tag     TEXT    NOT NULL,
  done_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, tag)
)`);

function encryptColumn(userId, table, column, where = 'user_id = ?') {
  const rows = db.prepare(`SELECT id, ${column} AS v FROM ${table} WHERE ${where}`).all(userId);
  const upd = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
  let n = 0;
  for (const r of rows) {
    if (typeof r.v !== 'string' || r.v === '' || rowCrypto.isEncrypted(r.v)) continue;
    upd.run(rowCrypto.encryptField(userId, r.v), r.id);
    n++;
  }
  return n;
}

function encryptSecrets(userId) {
  let n = 0;
  const upd = db.prepare('UPDATE settings SET value = ? WHERE key = ?');
  for (const key of s.SECRET_KEYS) {
    const own = db.prepare('SELECT value FROM settings WHERE key = ?').get(`${key}::${userId}`);
    if (own) {
      if (own.value && !rowCrypto.isEncrypted(own.value)) {
        upd.run(rowCrypto.encryptField(userId, own.value), `${key}::${userId}`);
        n++;
      }
      continue;
    }
    // An older single-account install kept the key as a bare, global value.
    // When this is the only account, it was theirs: move it into their own
    // encrypted slot, so it's encrypted at rest and isn't silently lent to
    // anyone who signs up later (on a home server: an invitee using the
    // owner's paid key). With several accounts already it's a deliberately
    // shared default, and stays as it is.
    const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    const bare = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (users === 1 && bare?.value) {
      db.prepare(`
        INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `).run(`${key}::${userId}`, rowCrypto.encryptField(userId, bare.value));
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      n++;
    }
  }
  return n;
}

const running = new Set();

async function run(userId) {
  userId = Number(userId);
  if (running.has(userId)) return;
  if (db.prepare('SELECT 1 FROM user_migrations WHERE user_id = ? AND tag = ?').get(userId, TAG)) return;
  running.add(userId);
  try {
    await require('./preMigrationBackup').ensure(TAG);
    if (!rowCrypto.hasUserKey(userId)) return; // logged out meanwhile; next login retries
    const counts = db.transaction(() => ({
      titles: encryptColumn(userId, 'oracle_sessions', 'title'),
      portrait: encryptColumn(userId, 'portrait', 'character_description'),
      photos: encryptColumn(userId, 'image_descriptions', 'description'),
      context: encryptColumn(userId, 'life_context', 'text'),
      keys: encryptSecrets(userId),
      caches: db.prepare('DELETE FROM home_cache WHERE user_id = ? AND cache_key != ?').run(userId, 'version_check').changes,
      done: db.prepare('INSERT OR IGNORE INTO user_migrations (user_id, tag) VALUES (?, ?)').run(userId, TAG).changes,
    }))();
    delete counts.done;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    if (total) console.log(`[fields] user ${userId}: encrypted older plain-text fields`, counts);
  } catch (err) {
    console.error(`[fields] user ${userId}: encrypting older fields failed (will retry next login):`, err.message);
  } finally {
    running.delete(userId);
  }
}

rowCrypto.onUserKeySet((userId) => { run(userId); });

module.exports = { run, TAG };
