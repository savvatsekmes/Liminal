/**
 * Scheduled backups for a home server (LIMINAL_SERVER_MODE=1).
 *
 * The desktop app backs up when it closes, using the password of whoever is
 * signed in. A server has no such moment and must never keep anyone's
 * password, so instead it snapshots the whole data folder once a day:
 *
 *   - liminal.db, copied with SQLite's online backup (consistent while the
 *     app keeps running). Journal content inside it stays encrypted with each
 *     person's own key, exactly as on disk.
 *   - each account's search index, avatars and imported media.
 *
 * Left out, because they download again: AI models, voices, logs.
 *
 * Written as liminal-server-<time>.tar.gz into LIMINAL_BACKUP_DIR, or
 * .tar.gz.gpg when LIMINAL_BACKUP_PASSPHRASE is set (AES-256, opens with
 * `gpg -d`). The newest LIMINAL_BACKUP_KEEP files are kept.
 *
 *   LIMINAL_BACKUP_DIR        where backups go (the compose file mounts one)
 *   LIMINAL_BACKUP_TIME       daily, local time, HH:MM (default 03:30)
 *   LIMINAL_BACKUP_KEEP       how many to keep (default 14)
 *   LIMINAL_BACKUP_PASSPHRASE encrypt the whole file with this passphrase
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { DATA_DIR } = require('../paths');

const BACKUP_DIR = process.env.LIMINAL_BACKUP_DIR ? path.resolve(process.env.LIMINAL_BACKUP_DIR) : null;
const KEEP = Math.max(1, parseInt(process.env.LIMINAL_BACKUP_KEEP, 10) || 14);
const TIME = /^\d{1,2}:\d{2}$/.test(process.env.LIMINAL_BACKUP_TIME || '') ? process.env.LIMINAL_BACKUP_TIME : '03:30';
const PASSPHRASE = process.env.LIMINAL_BACKUP_PASSPHRASE || '';
const PREFIX = 'liminal-server-';
// Folders inside DATA_DIR that a restore needs. The search indexes are copied
// separately, through their write queues (embeddingService.copyIndexesTo).
const INCLUDE = [/^journal-media$/, /^avatars$/];

const status = { running: false, last: null, error: null, file: null, nextAt: null };

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { maxBuffer: 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${(stderr || err.message).toString().trim().slice(0, 300)}`));
      else resolve(stdout);
    });
    if (opts.input != null) { child.stdin.end(opts.input); }
  });
}

// Local time (the server's TZ), so a 3:30 am backup is named 03-30.
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

async function backupNow() {
  if (!BACKUP_DIR) throw new Error('LIMINAL_BACKUP_DIR is not set, so the server has nowhere to put backups.');
  if (status.running) throw new Error('A backup is already running.');
  status.running = true;
  status.error = null;
  const work = path.join(DATA_DIR, `.backup-work-${process.pid}`);
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });

    await require('../database').backup(path.join(work, 'liminal.db'));
    await require('./embeddingService').copyIndexesTo(work);
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (INCLUDE.some((re) => re.test(name))) {
        fs.cpSync(path.join(DATA_DIR, name), path.join(work, name), { recursive: true });
      }
    }
    fs.writeFileSync(path.join(work, 'BACKUP-INFO.txt'), [
      `Liminal home-server backup, ${new Date().toISOString()}`,
      `Restore: stop Liminal, put these files into the data folder (LIMINAL_DATA_DIR), start it again.`,
      `Journal content in liminal.db stays encrypted with each person's own password.`,
      '',
    ].join('\n'));

    const base = `${PREFIX}${stamp()}.tar.gz`;
    const tmpOut = path.join(BACKUP_DIR, `.${base}.partial`);
    await run('tar', ['-czf', tmpOut, '-C', work, '.']);
    let final = path.join(BACKUP_DIR, base);
    if (PASSPHRASE) {
      final += '.gpg';
      fs.mkdirSync(path.join(work, '.gnupg-home'), { mode: 0o700 });
      await run('gpg', [
        '--batch', '--yes', '--no-tty', '--pinentry-mode', 'loopback', '--passphrase-fd', '0',
        '--homedir', path.join(work, '.gnupg-home'),
        '--symmetric', '--cipher-algo', 'AES256', '-o', `${tmpOut}.gpg`, tmpOut,
      ], { input: PASSPHRASE });
      fs.rmSync(tmpOut, { force: true });
      fs.renameSync(`${tmpOut}.gpg`, final);
    } else {
      fs.renameSync(tmpOut, final);
    }
    fs.chmodSync(final, 0o600);

    // Keep the newest KEEP backups.
    const all = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith(PREFIX) && !f.startsWith('.')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - KEEP))) {
      fs.rmSync(path.join(BACKUP_DIR, old), { force: true });
    }

    status.last = new Date().toISOString();
    status.file = path.basename(final);
    console.log(`[server-backup] wrote ${status.file} (${(fs.statSync(final).size / 1e6).toFixed(1)} MB)`);
    return { file: status.file, at: status.last };
  } catch (err) {
    status.error = err.message;
    console.error('[server-backup] failed:', err.message);
    throw err;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    for (const f of fs.existsSync(BACKUP_DIR || '') ? fs.readdirSync(BACKUP_DIR) : []) {
      if (f.endsWith('.partial') || f.endsWith('.partial.gpg')) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    }
    status.running = false;
  }
}

function msUntilNext() {
  const [h, m] = TIME.split(':').map(Number);
  const now = new Date();
  const next = new Date(now);
  next.setHours(h, m, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now;
}

function schedule() {
  const wait = msUntilNext();
  status.nextAt = new Date(Date.now() + wait).toISOString();
  setTimeout(() => {
    backupNow().catch(() => {}).finally(schedule);
  }, wait).unref();
}

function start() {
  if (!require('../serverMode').SERVER_MODE) return;
  if (!BACKUP_DIR) {
    console.warn('[server-backup] LIMINAL_BACKUP_DIR is not set: no scheduled backups.');
    return;
  }
  console.log(`[server-backup] daily at ${TIME} into ${BACKUP_DIR}, keeping ${KEEP}${PASSPHRASE ? ', encrypted' : ''}`);
  schedule();
}

function info() {
  let files = [];
  try {
    files = fs.readdirSync(BACKUP_DIR).filter((f) => f.startsWith(PREFIX)).sort().reverse()
      .map((f) => ({ file: f, bytes: fs.statSync(path.join(BACKUP_DIR, f)).size }));
  } catch {}
  return {
    configured: !!BACKUP_DIR, time: TIME, keep: KEEP, encrypted: !!PASSPHRASE,
    running: status.running, last: status.last, lastError: status.error, nextAt: status.nextAt,
    files: files.slice(0, KEEP),
  };
}

module.exports = { start, backupNow, info };
