/**
 * Local embedding service ("the librarian"): turns text into vectors so
 * Liminal can find related entries, relevant memories and fitting quotes.
 * Runs in-process on the CPU via Transformers.js — no API key, no Ollama.
 *
 * The model is EmbeddingGemma 2, text-only (q4, ~166 MB, downloaded on first
 * use): 100+ languages and an 8K-token context, so whole long entries count.
 * It replaced all-MiniLM-L6-v2 (English-only, read only an entry's opening)
 * in October 2026. The index builds itself — see librarianService.
 *
 * Score calibration: EmbeddingGemma's cosine similarities live in a narrow,
 * high band (unrelated ≈ 0.71–0.77, related ≈ 0.78–0.83, near-duplicate
 * ≈ 0.92–0.99). Every threshold in the app (echo 0.30, quote 0.45, dedup
 * 0.88, related-search 0.22, memory band widths) was tuned on MiniLM's wider
 * scale, so scores are mapped onto that scale with linear fits measured on the
 * same sentence pairs scored by both models (one per prefix mode, below).
 * Callers always see those calibrated scores.
 */

const path = require('path');
const fs = require('fs');
const { DATA_DIR } = require('../paths');

// One model. Kept as a table (and functions keep their modelId parameter) so
// a future model can be added the same way EmbeddingGemma was: vectors from
// different models can't be mixed, so each model has its own index folders.
const MODELS = {
  egemma2: {
    id: 'egemma2',
    label: 'EmbeddingGemma 2',
    hfId: 'onnx-community/embeddinggemma-2-ONNX',
    dtype: 'q4',
    entriesDir: path.join(DATA_DIR, 'vectra-egemma2'),
    memoriesDir: path.join(DATA_DIR, 'vectra-memories-egemma2'),
    // EmbeddingGemma is trained with task prefixes, and the right one matters:
    //   'document' / 'query' — search mode: stored entries, memories and
    //       quotes are documents; the text we're looking from is the query.
    //       This finds a long entry by a detail buried deep inside it, which
    //       "how alike are these two texts" mode does not.
    //   'similarity' — symmetric, for comparing two things of the same kind
    //       (memory de-duplication, picking the closest sentence).
    prepare: (t, kind) => kind === 'query' ? `task: search result | query: ${t}`
      : kind === 'document' ? `title: none | text: ${t}`
      : `task: sentence similarity | query: ${t}`,
    // Each mode has its own score distribution, mapped onto MiniLM's scale
    // from the same sentence pairs scored by both models:
    //   search      minilm ≈ 2.530·egemma − 1.534  (r = 0.944)
    //   similarity  minilm ≈ 3.451·egemma − 2.494  (r = 0.966)
    //   quote       reflection prose vs short aphorisms is its own pair type:
    //               search mode, offset so the quote bank's 0.45 cut-off
    //               accepts the same share as MiniLM did (6/16 test
    //               reflections, raw 0.764 ↔ 0.45).
    calibrate: (s, mode) => Math.max(-1, Math.min(1,
      mode === 'search' ? 2.530 * s - 1.534
        : mode === 'quote' ? 2.530 * s - 1.483
          : 3.451 * s - 2.494)),
  },
};
const DEFAULT_MODEL = 'egemma2';

// The pre-December-2026 folders, shared by every account on the machine.
// Only read once now, by splitSharedIndex(), then renamed out of the way.
const VECTRA_DIR = MODELS[DEFAULT_MODEL].entriesDir;
const VECTRA_MEMORIES_DIR = MODELS[DEFAULT_MODEL].memoriesDir;

function currentModelId() {
  return DEFAULT_MODEL;
}
function model(id) {
  return MODELS[id] || MODELS[DEFAULT_MODEL];
}
function liveModels() {
  return [MODELS[DEFAULT_MODEL]];
}

// ── Pipelines (one per model, loaded lazily) ─────────────────────────────────
const _pipelines = new Map(); // modelId → Promise<pipeline>
let _lib = null;
function lib() {
  // One Transformers.js version for both models: two different ONNX runtimes
  // in one process collide on Windows (onnxruntime.dll, error 182).
  _lib ||= import('@huggingface/transformers').then((t) => {
    t.env.cacheDir = path.join(DATA_DIR, 'models');
    return t;
  });
  return _lib;
}
function getPipeline(modelId) {
  const m = model(modelId);
  if (!_pipelines.has(m.id)) {
    const p = (async () => {
      const t0 = Date.now();
      console.log(`[embedding] Loading ${m.label} (first run downloads the model)…`);
      const { pipeline } = await lib();
      const pipe = await pipeline('feature-extraction', m.hfId, { device: 'cpu', dtype: m.dtype });
      console.log(`[embedding] ${m.label} ready in ${Date.now() - t0}ms.`);
      return pipe;
    })();
    // A failed load shouldn't be cached forever — let the next call retry.
    p.catch((err) => {
      console.error(`[embedding] Failed to load ${m.label}:`, err.message);
      _pipelines.delete(m.id);
    });
    _pipelines.set(m.id, p);
  }
  return _pipelines.get(m.id);
}

/**
 * Embed a string with the active model (or `modelId`) → flat number[].
 * Vectors are normalised, so a dot product is the cosine similarity.
 * @param {'query'|'document'|'similarity'} [kind] — EmbeddingGemma task mode;
 *   compare a 'query' only against 'document's, and 'similarity' only
 *   against 'similarity'.
 */
async function embed(text, modelId, kind = 'similarity') {
  const m = model(modelId);
  const pipe = await getPipeline(m.id);
  const output = await pipe(m.prepare(String(text ?? ''), kind), { pooling: 'mean', normalize: true });
  return Array.from(output.data);
}

/**
 * Embed many strings in batches — much faster than one at a time for bulk
 * work (the quote bank, index builds). Same vectors as embed().
 */
async function embedMany(texts, modelId, kind = 'similarity', batchSize = 16) {
  const m = model(modelId);
  const pipe = await getPipeline(m.id);
  const out = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize).map((t) => m.prepare(String(t ?? ''), kind));
    const tensor = await pipe(batch, { pooling: 'mean', normalize: true });
    const dims = tensor.dims[tensor.dims.length - 1];
    for (let j = 0; j < batch.length; j++) out.push(Array.from(tensor.data.subarray(j * dims, (j + 1) * dims)));
  }
  return out;
}

/**
 * Calibrated (MiniLM-scale) similarity of two vectors from the same model.
 * mode: 'search' for query-vs-document, 'similarity' for symmetric pairs,
 * 'quote' for reflection-vs-quote matching (search vectors, own calibration).
 */
function similarity(a, b, modelId, mode = 'similarity') {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return model(modelId).calibrate(s, mode);
}

// ── Vectra indexes ───────────────────────────────────────────────────────────
// Singleton LocalIndex instances + per-index write queues.
//
// Every call to `getIndex()` used to construct a fresh LocalIndex pointing
// at the same on-disk path. The Vectra LocalIndex isn't designed to be
// instantiated multiple times against the same file: each instance holds an
// in-memory copy of the index, and every insertItem / deleteItem rewrites
// the whole file. If two callers concurrently insert (e.g. a reflect
// fire-and-forget index call racing with a bulk reindex loop), they each
// read the same starting state, modify in memory, and write back —
// last-write-wins corruption that often produces invalid JSON near the
// file's seam.
//
// Fix: cache one LocalIndex per directory, and serialise every write
// through a per-directory promise chain so insertItem/deleteItem can never
// overlap. Read operations (queryItems) don't need to be in the queue —
// they only read the in-memory state.
const _indexCache = new Map();   // dir → Promise<LocalIndex>
const _writeChains = new Map();  // dir → Promise (tail of the queue)

function _enqueueWrite(dir, fn) {
  const prev = _writeChains.get(dir) || Promise.resolve();
  // Swallow rejections in the chain so one failed write doesn't poison
  // every subsequent write. Callers see their own errors via the returned
  // promise.
  const next = prev.then(fn, fn);
  _writeChains.set(dir, next.catch(() => {}));
  return next;
}

async function _getIndexAt(dir, label) {
  if (_indexCache.has(dir)) return _indexCache.get(dir);
  const p = (async () => {
    const { LocalIndex } = await import('vectra');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const idx = new LocalIndex(dir);
    if (!(await idx.isIndexCreated())) {
      await idx.createIndex();
      console.log(`[embedding] Vectra ${label} index created.`);
    }
    return idx;
  })();
  _indexCache.set(dir, p);
  return p;
}

/** Drop the cached LocalIndex instance for a directory. Call this after
 *  externally deleting the on-disk index files (e.g. the reindex flow that
 *  wipes vectra/ before rebuilding) so the next getIndex creates a fresh
 *  instance bound to the new files. */
function invalidateIndexCache(dir) {
  _indexCache.delete(dir);
  _writeChains.delete(dir);
}

async function _upsert(dir, label, id, vector, metadata) {
  const index = await _getIndexAt(dir, label);
  return _enqueueWrite(dir, async () => {
    try { await index.deleteItem(id); } catch {}
    await index.insertItem({ id, vector, metadata });
    return true;
  });
}

// Many items in one write. Outside an update, Vectra rewrites the whole index
// file on every delete and insert — rebuilding ~2,000 items meant ~4,000
// rewrites of a multi-MB file. One update = one rewrite.
async function _upsertMany(dir, label, items) {
  if (!items.length) return 0;
  const index = await _getIndexAt(dir, label);
  return _enqueueWrite(dir, async () => {
    await index.beginUpdate();
    try {
      for (const { id, vector, metadata } of items) {
        try { await index.deleteItem(id); } catch {}
        await index.insertItem({ id, vector, metadata });
      }
      await index.endUpdate();
      return items.length;
    } catch (err) {
      index.cancelUpdate();
      throw err;
    }
  });
}

async function _remove(dir, label, id) {
  const index = await _getIndexAt(dir, label);
  return _enqueueWrite(dir, async () => {
    try { await index.deleteItem(id); return true; } catch { return false; }
  });
}

// ── Per-account folders ──────────────────────────────────────────────────────
// Every account has its own index folders, so one person's search never ranks
// (or even loads) another person's entries:
//   DATA_DIR/vectra-<model>-users/<userId>/entries
//   DATA_DIR/vectra-<model>-users/<userId>/memories
// Writes find the owner from the row itself; reads use the explicit userId or
// the signed-in user of the current request, and return nothing without one.

function usersRoot(m) {
  return path.join(DATA_DIR, `vectra-${m.id}-users`);
}
function validUser(userId) {
  const u = Number(userId);
  return Number.isInteger(u) && u > 0 ? u : null;
}
function resolveUser(userId) {
  return validUser(userId ?? require('./settingsService').getCurrentUserId());
}
function userDir(m, userId, kind) {
  return path.join(usersRoot(m), String(userId), kind);
}
function knownUsers(m) {
  try {
    return fs.readdirSync(usersRoot(m)).map(validUser).filter(Boolean);
  } catch { return []; }
}

let _db = null;
function database() {
  return (_db ||= require('../database'));
}
const OWNER_SQL = {
  entries: 'SELECT user_id FROM entries WHERE id = ?',
  memories: 'SELECT user_id FROM memories WHERE id = ?',
};
function ownerOf(kind, id) {
  return validUser(database().prepare(OWNER_SQL[kind]).get(id)?.user_id);
}

// One-time move from the shared folders into per-account ones. Only ids and
// vectors live in the index, so items are copied, not re-embedded. A copy of
// the database is saved first (preMigrationBackup); the old folders are
// renamed, not deleted.
const SPLIT_TAG = 'per-user-index';
let _split = null;
function splitSharedIndex() {
  _split ||= (async () => {
    const jobs = [];
    for (const m of liveModels()) {
      for (const [oldDir, kind, key] of [[m.entriesDir, 'entries', 'entryId'], [m.memoriesDir, 'memories', 'memoryId']]) {
        if (fs.existsSync(path.join(oldDir, 'index.json'))) jobs.push({ m, oldDir, kind, key });
      }
    }
    if (!jobs.length) return;
    await require('./preMigrationBackup').ensure(SPLIT_TAG);
    const { LocalIndex } = await import('vectra');
    for (const { m, oldDir, kind, key } of jobs) {
      const old = new LocalIndex(oldDir);
      const byUser = new Map();
      let orphans = 0;
      for (const it of await old.listItems()) {
        const owner = it.metadata?.[key] != null ? ownerOf(kind, it.metadata[key]) : null;
        if (!owner) { orphans++; continue; }
        if (!byUser.has(owner)) byUser.set(owner, []);
        byUser.get(owner).push({ id: it.id, vector: it.vector, metadata: it.metadata });
      }
      for (const [owner, items] of byUser) {
        await _upsertMany(userDir(m, owner, kind), `${m.id} ${kind} u${owner}`, items);
      }
      const moved = `${oldDir}.shared-before-split`;
      fs.renameSync(oldDir, fs.existsSync(moved) ? `${moved}-${Date.now()}` : moved);
      console.log(`[embedding] split the shared ${m.id} ${kind} index into ${byUser.size} account(s)` +
        `${orphans ? ` (${orphans} item(s) of deleted rows dropped)` : ''}`);
    }
  })();
  // Failed (e.g. the safety copy couldn't be written): leave the shared
  // folders alone and try again next time.
  _split.catch((err) => {
    console.error('[embedding] index split failed, will retry:', err.message);
    _split = null;
  });
  return _split;
}

async function userIndex(m, userId, kind) {
  await splitSharedIndex();
  return _getIndexAt(userDir(m, userId, kind), `${m.id} ${kind} u${userId}`);
}

// Group [{ id, ... }] rows by their owner.
function groupByOwner(kind, items) {
  const groups = new Map();
  for (const it of items) {
    const owner = ownerOf(kind, it.id);
    if (!owner) continue;
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(it);
  }
  return groups;
}

// ── Entries ──────────────────────────────────────────────────────────────────

/** Index an entry into one specific model's index (used by the build job). */
async function indexEntryInto(modelId, entryId, text) {
  const m = model(modelId);
  const owner = ownerOf('entries', entryId);
  if (!owner) return false;
  const vector = await embed(text, m.id, 'document');
  await splitSharedIndex();
  return _upsert(userDir(m, owner, 'entries'), `${m.id} entries u${owner}`, `entry_${entryId}`, vector, { entryId });
}

// Autosave fires every second or so while typing; re-embedding a long entry
// with EmbeddingGemma on every keystroke burst would keep a CPU core busy the
// whole time you write. Debounced callers only index after a quiet period,
// and only the latest text.
const ENTRY_INDEX_QUIET_MS = 8000;
const _pendingEntryIndex = new Map(); // entryId → { timer, text, waiters[] }

/**
 * Add or update an entry in every live model's index, so both stay current.
 * @param {number} entryId
 * @param {string} text  Plain text content of the entry
 * @param {{debounce?: boolean}} [opts]  debounce: wait for a quiet period
 *   (use from autosave paths; reflect indexes immediately)
 */
async function indexEntry(entryId, text, opts = {}) {
  if (opts.debounce) {
    return new Promise((resolve) => {
      const pending = _pendingEntryIndex.get(entryId) || { waiters: [] };
      clearTimeout(pending.timer);
      pending.text = text;
      pending.waiters.push(resolve);
      pending.timer = setTimeout(() => {
        _pendingEntryIndex.delete(entryId);
        indexEntry(entryId, pending.text).then((ok) => pending.waiters.forEach((w) => w(ok)));
      }, ENTRY_INDEX_QUIET_MS);
      _pendingEntryIndex.set(entryId, pending);
    });
  }
  let ok = true;
  for (const m of liveModels()) {
    try { await indexEntryInto(m.id, entryId, text); }
    catch (err) {
      ok = false;
      console.error(`[embedding] Failed to index entry ${entryId} (${m.id}):`, err.message);
    }
  }
  return ok;
}

/**
 * Retrieve the k most semantically similar entries to the given text, from
 * this user's index only (userId, or the signed-in user of the request).
 * Scores are MiniLM-scale (see calibration note above).
 * @returns {Promise<{entryId: number, score: number}[]>}
 */
async function querySimilar(text, k = 5, excludeIds = [], modelId, userId) {
  const u = resolveUser(userId);
  if (!u) return [];
  try {
    const m = model(modelId);
    const [vector, index] = await Promise.all([embed(text, m.id, 'query'), userIndex(m, u, 'entries')]);
    // vectra 0.12: queryItems(vector, bm25QueryText, topK). Passing the count
    // second (the old signature) left topK undefined = every item returned.
    const results = await index.queryItems(vector, '', k + excludeIds.length);
    return results
      .filter((r) => !excludeIds.includes(r.item.metadata.entryId))
      .slice(0, k)
      .map((r) => ({ entryId: r.item.metadata.entryId, score: m.calibrate(r.score, 'search') }));
  } catch (err) {
    console.error('[embedding] Query failed:', err.message);
    return [];
  }
}

/**
 * Stored vectors of the given entries in this user's index — for
 * whole-journal work like grouping entries into themes, where re-embedding
 * every entry would take minutes. Entries not yet indexed are simply absent.
 * Vectors are 'document' mode; compare them with each other or with 'query'
 * vectors from embed().
 * @returns {Promise<Map<number, number[]>>}
 */
async function entryVectors(entryIds, modelId, userId) {
  const out = new Map();
  const u = resolveUser(userId);
  if (!u) return out;
  try {
    const m = model(modelId);
    const index = await userIndex(m, u, 'entries');
    const want = new Set(entryIds.map(Number));
    for (const it of await index.listItems()) {
      const id = it.metadata?.entryId;
      if (want.has(id)) out.set(id, it.vector);
    }
  } catch (err) {
    console.error('[embedding] entryVectors failed:', err.message);
  }
  return out;
}

// ── Memories ─────────────────────────────────────────────────────────────────

/** This user's memory index (separate ID space from entries). */
async function getMemoryIndex(modelId, userId) {
  const u = resolveUser(userId);
  if (!u) throw new Error('no signed-in user for the memory index');
  return userIndex(model(modelId), u, 'memories');
}

async function indexBatchInto(modelId, kind, prefix, key, items) {
  const m = model(modelId);
  let indexed = 0;
  let failed = 0;
  await splitSharedIndex();
  for (const [owner, group] of groupByOwner(kind, items)) {
    const ready = [];
    for (const { id, text } of group) {
      try { ready.push({ id: `${prefix}_${id}`, vector: await embed(text, m.id, 'document'), metadata: { [key]: id } }); }
      catch { failed++; }
    }
    indexed += await _upsertMany(userDir(m, owner, kind), `${m.id} ${kind} u${owner}`, ready);
  }
  return { indexed, failed };
}

/**
 * Embed and index a batch of entries ([{ id, text }]) with a single index
 * write per account. Returns { indexed, failed } — an item whose embedding
 * fails is skipped, not the whole batch.
 */
async function indexEntriesInto(modelId, items) {
  return indexBatchInto(modelId, 'entries', 'entry', 'entryId', items);
}

/** Same as indexEntriesInto, for memories. */
async function indexMemoriesInto(modelId, items) {
  return indexBatchInto(modelId, 'memories', 'memory', 'memoryId', items);
}

async function indexMemoryInto(modelId, memoryId, text) {
  const m = model(modelId);
  const owner = ownerOf('memories', memoryId);
  if (!owner) return false;
  const vector = await embed(text, m.id, 'document');
  await splitSharedIndex();
  return _upsert(userDir(m, owner, 'memories'), `${m.id} memories u${owner}`, `memory_${memoryId}`, vector, { memoryId });
}

/** Add or update a memory in every live model's memory index. */
async function indexMemory(memoryId, text) {
  let ok = true;
  for (const m of liveModels()) {
    try { await indexMemoryInto(m.id, memoryId, text); }
    catch (err) {
      ok = false;
      console.error(`[embedding] Failed to index memory ${memoryId} (${m.id}):`, err.message);
    }
  }
  return ok;
}

/** Remove a memory from every live model's index. Best-effort. The row may
 *  already be deleted, so without an owner every account's index is tried. */
async function unindexMemory(memoryId) {
  let ok = false;
  await splitSharedIndex().catch(() => {});
  for (const m of liveModels()) {
    const owner = ownerOf('memories', memoryId) || resolveUser();
    for (const u of owner ? [owner] : knownUsers(m)) {
      try { ok = (await _remove(userDir(m, u, 'memories'), `${m.id} memories u${u}`, `memory_${memoryId}`)) || ok; } catch {}
    }
  }
  return ok;
}

/**
 * Retrieve the k most semantically similar memories to the given context,
 * from this user's index only. Scores are MiniLM-scale. Caller hydrates from
 * SQL and applies recency / hierarchy / resolved multipliers.
 */
async function queryMemoriesSimilar(contextText, k = 30, modelId, userId) {
  const u = resolveUser(userId);
  if (!u) return [];
  try {
    const m = model(modelId);
    const [vector, index] = await Promise.all([embed(contextText, m.id, 'query'), userIndex(m, u, 'memories')]);
    // topK is the THIRD argument in vectra 0.12 (see querySimilar). With it in
    // the second slot every memory came back — memory extraction then put all
    // 1,656 of a user's memories into its prompt (~335k chars), far past a
    // local model's context, and silently extracted nothing.
    const results = await index.queryItems(vector, '', k);
    return results.map((r) => ({ memoryId: r.item.metadata.memoryId, score: m.calibrate(r.score, 'search') }));
  } catch (err) {
    console.error('[embedding] Memory query failed:', err.message);
    return [];
  }
}

// ── Introspection (Settings → Librarian, the index self-check) ───────────────
async function indexedIds(m, userId, kind, key) {
  const u = resolveUser(userId);
  if (!u) return new Set();
  try {
    await splitSharedIndex();
    const dir = userDir(m, u, kind);
    if (!fs.existsSync(path.join(dir, 'index.json'))) return new Set();
    const idx = await _getIndexAt(dir, `${m.id} ${kind} u${u}`);
    return new Set((await idx.listItems()).map((it) => it.metadata?.[key]).filter((id) => id != null));
  } catch { return new Set(); }
}
/** Ids already in this user's entry / memory index. */
async function indexedEntryIds(modelId, userId) {
  return indexedIds(model(modelId), userId, 'entries', 'entryId');
}
async function indexedMemoryIds(modelId, userId) {
  return indexedIds(model(modelId), userId, 'memories', 'memoryId');
}

/**
 * Remove index items whose entry / memory no longer exists (deleted entries,
 * wiped accounts), across every account's folders. One file write per index.
 * A folder whose account is gone is removed entirely.
 * @param {(id: number) => boolean} entryExists
 * @param {(id: number) => boolean} memoryExists
 */
async function pruneIndex(entryExists, memoryExists, modelId) {
  const m = model(modelId);
  await splitSharedIndex();
  let removed = 0;
  const userAlive = database().prepare('SELECT 1 FROM users WHERE id = ?');
  for (const u of knownUsers(m)) {
    if (!userAlive.get(u)) {
      for (const kind of ['entries', 'memories']) invalidateIndexCache(userDir(m, u, kind));
      fs.rmSync(path.join(usersRoot(m), String(u)), { recursive: true, force: true });
      continue;
    }
    for (const [kind, key, exists] of [['entries', 'entryId', entryExists], ['memories', 'memoryId', memoryExists]]) {
      const dir = userDir(m, u, kind);
      if (!fs.existsSync(path.join(dir, 'index.json'))) continue;
      const index = await _getIndexAt(dir, `${m.id} ${kind} u${u}`);
      await _enqueueWrite(dir, async () => {
        const gone = (await index.listItems()).filter((it) => it.metadata?.[key] != null && !exists(it.metadata[key]));
        if (!gone.length) return;
        await index.beginUpdate();
        try {
          for (const it of gone) await index.deleteItem(it.id);
          await index.endUpdate();
          removed += gone.length;
        } catch (err) {
          index.cancelUpdate();
          throw err;
        }
      });
    }
  }
  return removed;
}

/**
 * Copy every account's index folders into destRoot (for the server's nightly
 * backup). Each folder is copied from inside its write queue, so a write in
 * progress can't leave a half-written index.json in the copy.
 */
async function copyIndexesTo(destRoot) {
  for (const m of liveModels()) {
    const root = usersRoot(m);
    if (!fs.existsSync(root)) continue;
    for (const u of knownUsers(m)) {
      for (const kind of ['entries', 'memories']) {
        const dir = userDir(m, u, kind);
        if (!fs.existsSync(dir)) continue;
        const dest = path.join(destRoot, path.relative(DATA_DIR, dir));
        await _enqueueWrite(dir, async () => fs.cpSync(dir, dest, { recursive: true }));
      }
    }
  }
}

/** Index size for this user (Settings → Librarian). */
async function status(userId) {
  const m = model();
  return {
    model: m.id,
    label: m.label,
    entries: (await indexedEntryIds(undefined, userId)).size,
    memories: (await indexedMemoryIds(undefined, userId)).size,
  };
}

/**
 * Warm-start: load the active pipeline in the background so the first
 * reflect call doesn't stall. Called from server.js on startup.
 */
function warmup() {
  getPipeline().catch(() => {});
}

module.exports = {
  MODELS, currentModelId, status, indexedEntryIds, indexedMemoryIds, pruneIndex,
  embed, embedMany, similarity,
  indexEntry, indexEntryInto, indexEntriesInto, querySimilar, entryVectors,
  indexMemory, indexMemoryInto, indexMemoriesInto, unindexMemory, queryMemoriesSimilar, getMemoryIndex,
  warmup, invalidateIndexCache, splitSharedIndex, copyIndexesTo, VECTRA_DIR, VECTRA_MEMORIES_DIR,
};
