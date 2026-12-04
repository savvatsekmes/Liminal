// Static serve of entry media (images, etc.) that older Notion imports
// copied in. Nothing writes here any more; existing entries still link to it.
//
// Files live at DATA_DIR/journal-media/<entry_id>/<filename>. Served under /api/media/<entry_id>/<filename> so the Tiptap
// body HTML can reference them with a stable URL after restore/reimport.

const express = require('express');
const path = require('path');
const fs = require('fs');
const { DATA_DIR } = require('../paths');
const { SERVER_MODE } = require('../serverMode');
const { mediaUserId } = require('../middleware/auth');

const MEDIA_ROOT = path.join(DATA_DIR, 'journal-media');
if (!fs.existsSync(MEDIA_ROOT)) fs.mkdirSync(MEDIA_ROOT, { recursive: true });

const router = express.Router();
// Never let a stored file run as a page on the app's origin (an .svg or
// .html opened directly would otherwise execute its scripts).
router.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
  });
  next();
});
// Home server: a file is only served to the person whose entry it belongs to,
// identified by the media cookie set at sign-in (<img> can't send the token).
// Anything else gets the same 404 as a missing file.
if (SERVER_MODE) {
  router.use((req, res, next) => {
    const uid = mediaUserId(req);
    // Check the path that will actually be served: express.static decodes
    // and normalises it, so "/12/%2e%2e/13/x.png" would otherwise pass the
    // check for entry 12 and serve entry 13's file. Refuse anything that
    // isn't already a plain, normalised path.
    let decoded;
    try { decoded = decodeURIComponent(req.path); } catch { return res.status(404).json({ error: 'Not found' }); }
    if (decoded.includes('\0') || decoded.includes('\\') || path.posix.normalize(decoded) !== decoded
        || decoded.split('/').some((seg) => seg === '..' || seg === '.')) {
      return res.status(404).json({ error: 'Not found' });
    }
    const entryId = Number(decoded.split('/')[1]);
    const owner = Number.isInteger(entryId)
      ? require('../database').prepare('SELECT user_id FROM entries WHERE id = ?').get(entryId)?.user_id
      : null;
    if (!uid || owner !== uid) return res.status(404).json({ error: 'Not found' });
    // Private to one person: browsers may keep it, shared caches must not.
    res.set('Cache-Control', 'private, max-age=3600');
    next();
  });
}
router.use(express.static(MEDIA_ROOT, { fallthrough: false, maxAge: SERVER_MODE ? 0 : '30d', cacheControl: !SERVER_MODE }));

module.exports = router;
module.exports.MEDIA_ROOT = MEDIA_ROOT;
