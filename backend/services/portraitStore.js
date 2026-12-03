// Reading the portrait row with its encrypted fields opened.
//
// character_description (the AI's written character portrait) is encrypted
// with the account's key, like journal entries. Everything that needs the
// portrait reads it through get() so the field arrives as plain text.

const db = require('../database');
const { encryptField, safeDecrypt } = require('./rowCrypto');

const ENCRYPTED_FIELDS = ['character_description'];

function decryptRow(userId, row) {
  if (!row) return row;
  for (const f of ENCRYPTED_FIELDS) {
    if (row[f] !== undefined) row[f] = safeDecrypt(userId, row[f]);
  }
  return row;
}

/** The user's whole portrait row, decrypted (undefined if there's none). */
function get(userId) {
  return decryptRow(userId, db.prepare('SELECT * FROM portrait WHERE user_id = ?').get(userId));
}

/** Encrypt a value for one of the encrypted portrait columns; others pass through. */
function encodeField(userId, column, value) {
  return ENCRYPTED_FIELDS.includes(column) && typeof value === 'string' ? encryptField(userId, value) : value;
}

module.exports = { get, decryptRow, encodeField, ENCRYPTED_FIELDS };
