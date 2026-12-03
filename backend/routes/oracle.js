const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const db = require('../database');
const llm = require('../services/llmService');
const memory = require('../services/memoryService');
const recall = require('../services/journalRecall');
const threadService = require('../services/threadService');
const { encryptField, safeDecrypt } = require('../services/rowCrypto');

router.use(requireAuth);

function parseTags(raw) {
  try { return JSON.parse(raw || '[]'); } catch { return []; }
}
// Titles are encrypted with the account's key (they're usually the opening
// words of the chat). Always called inside a signed-in request.
function sessionRow(row) {
  if (!row) return null;
  const userId = row.user_id ?? require('../services/settingsService').getCurrentUserId();
  return {
    ...row,
    title: safeDecrypt(userId, row.title),
    tags: parseTags(row.tags),
    auto_tags: parseTags(row.auto_tags),
  };
}

// Same dedupe + manual-wins rule as entries/notes — manual `tags` always
// shadows `auto_tags` so a tag never lives in both at once.
function normaliseTagPair(tags, autoTags) {
  const norm = (arr) => {
    const seen = new Set();
    const out = [];
    for (const t of (arr || [])) {
      const c = String(t || '').trim().toLowerCase();
      if (!c || seen.has(c)) continue;
      seen.add(c);
      out.push(c);
    }
    return out;
  };
  const manual = norm(tags);
  const manualSet = new Set(manual);
  const auto = norm(autoTags).filter((t) => !manualSet.has(t));
  return { tags: manual, auto_tags: auto };
}

// ── GET /api/oracle/sessions ───────────────────────────────────────────────
router.get('/sessions', (req, res) => {
  const sessions = db.prepare(`
    SELECT
      s.id, s.archetype, s.title, s.tag, s.tags, s.auto_tags, s.created_at,
      s.source_entry_id, s.source_note_id,
      COUNT(m.id) AS message_count,
      (SELECT content FROM oracle_messages
       WHERE session_id = s.id AND role = 'user'
       ORDER BY created_at ASC LIMIT 1) AS first_message
    FROM oracle_sessions s
    LEFT JOIN oracle_messages m ON m.session_id = s.id
    WHERE s.user_id = ?
    GROUP BY s.id
    ORDER BY s.created_at DESC
    LIMIT 50
  `).all(req.userId);
  res.json(sessions.map((s) => ({
    ...sessionRow(s),
    first_message: safeDecrypt(req.userId, s.first_message),
  })));
});

// ── GET /api/oracle/tags ───────────────────────────────────────────────────
router.get('/tags', (req, res) => {
  const rows = db
    .prepare("SELECT DISTINCT tag FROM oracle_sessions WHERE tag IS NOT NULL AND tag != '' AND user_id = ? ORDER BY tag")
    .all(req.userId);
  res.json(rows.map((r) => r.tag));
});

// ── DELETE /api/oracle/tags/:tag ──────────────────────────────────────────
router.delete('/tags/:tag', (req, res) => {
  db.prepare("UPDATE oracle_sessions SET tag = NULL WHERE tag = ? AND user_id = ?")
    .run(req.params.tag, req.userId);
  res.json({ success: true });
});

// ── PUT /api/oracle/sessions/:id/tag ──────────────────────────────────────
router.put('/sessions/:id/tag', (req, res) => {
  const session = db.prepare('SELECT id FROM oracle_sessions WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const { tag } = req.body;
  db.prepare('UPDATE oracle_sessions SET tag = ? WHERE id = ?').run(tag || null, session.id);
  res.json({ success: true });
});

// ── PUT /api/oracle/sessions/:id/tags ─────────────────────────────────────
router.put('/sessions/:id/tags', (req, res) => {
  const session = db.prepare('SELECT id, tags, auto_tags FROM oracle_sessions WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const { tags, auto_tags } = req.body;
  // Merge with existing for the field that wasn't passed, then normalise.
  const existingTags = tags !== undefined ? tags : parseTags(session.tags);
  const existingAuto = auto_tags !== undefined ? auto_tags : parseTags(session.auto_tags);
  const normalised = normaliseTagPair(existingTags, existingAuto);
  db.prepare('UPDATE oracle_sessions SET tags = ?, auto_tags = ? WHERE id = ?')
    .run(JSON.stringify(normalised.tags), JSON.stringify(normalised.auto_tags), session.id);
  res.json({ success: true });
});

// ── POST /api/oracle/sessions/import ──────────────────────────────────────
// Import a finished Q&A pair (e.g. from Home Quick Ask) without calling LLM.
router.post('/sessions/import', (req, res) => {
  const { question, answer, archetype = 'Direct Friend' } = req.body;
  if (!question?.trim() || !answer?.trim()) {
    return res.status(400).json({ error: 'question and answer are required' });
  }

  const sessionResult = db.prepare(
    'INSERT INTO oracle_sessions (user_id, archetype, title) VALUES (?, ?, ?)'
  ).run(req.userId, archetype, encryptField(req.userId, question.trim().slice(0, 80)));

  const sessionId = sessionResult.lastInsertRowid;

  db.prepare(
    'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
  ).run(sessionId, 'user', encryptField(req.userId, question.trim()), archetype);

  db.prepare(
    'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
  ).run(sessionId, 'assistant', encryptField(req.userId, answer.trim()), archetype);

  const session = db.prepare('SELECT * FROM oracle_sessions WHERE id = ?').get(sessionId);
  res.json(sessionRow(session));
});

// ── POST /api/oracle/sessions ──────────────────────────────────────────────
router.post('/sessions', (req, res) => {
  const { archetype = 'Auto', sourceEntryId, sourceNoteId } = req.body;

  // Inherit the title from the source entry/note so the linked chat is
  // identifiable in the sessions list instead of showing "New conversation".
  // Title/body columns are encrypted at rest — decrypt before using as a label.
  let title = null;
  if (sourceEntryId) {
    const src = db.prepare('SELECT title FROM entries WHERE id = ? AND user_id = ?').get(sourceEntryId, req.userId);
    const decTitle = src ? safeDecrypt(req.userId, src.title) : null;
    if (decTitle) title = decTitle;
  } else if (sourceNoteId) {
    const src = db.prepare('SELECT title, body FROM notes WHERE id = ? AND user_id = ?').get(sourceNoteId, req.userId);
    const decTitle = src ? safeDecrypt(req.userId, src.title) : null;
    const decBody = src ? safeDecrypt(req.userId, src.body) : null;
    if (decTitle) {
      title = decTitle;
    } else if (decBody) {
      // Notes often have no title — fall back to the first line of body (plain text, trimmed to 80)
      const firstLine = String(decBody).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (firstLine) title = firstLine;
    }
  }

  try {
    const result = db.prepare(
      'INSERT INTO oracle_sessions (user_id, archetype, source_entry_id, source_note_id, title) VALUES (?, ?, ?, ?, ?)'
    ).run(req.userId, archetype, sourceEntryId || null, sourceNoteId || null, encryptField(req.userId, title));
    const sessionId = result.lastInsertRowid;

    // Bidirectional link: update the source entry/note with the new session id
    if (sourceEntryId) {
      db.prepare('UPDATE entries SET linked_session_id = ? WHERE id = ? AND user_id = ?')
        .run(sessionId, sourceEntryId, req.userId);
    }
    if (sourceNoteId) {
      db.prepare('UPDATE notes SET linked_session_id = ? WHERE id = ? AND user_id = ?')
        .run(sessionId, sourceNoteId, req.userId);
    }

    const session = db.prepare('SELECT * FROM oracle_sessions WHERE id = ?').get(sessionId);
    res.json(sessionRow(session));
  } catch (err) {
    console.error('[oracle] POST /sessions insert failed:', err && err.message, err && err.code);
    res.status(500).json({ error: err && err.message });
  }
});

// ── GET /api/oracle/sessions/:id ──────────────────────────────────────────
router.get('/sessions/:id', (req, res) => {
  const session = db.prepare(
    'SELECT * FROM oracle_sessions WHERE id = ? AND user_id = ?'
  ).get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const messages = db.prepare(
    'SELECT * FROM oracle_messages WHERE session_id = ? ORDER BY created_at ASC'
  ).all(session.id).map((m) => ({ ...m, content: safeDecrypt(req.userId, m.content) }));

  res.json({ ...sessionRow(session), messages });
});

// ── GET /api/oracle/linked-session?entryId=&noteId= ─────────────────────
router.get('/linked-session', (req, res) => {
  const { entryId, noteId } = req.query;
  let session = null;
  if (entryId) {
    session = db.prepare(
      'SELECT * FROM oracle_sessions WHERE source_entry_id = ? AND user_id = ?'
    ).get(entryId, req.userId);
  } else if (noteId) {
    session = db.prepare(
      'SELECT * FROM oracle_sessions WHERE source_note_id = ? AND user_id = ?'
    ).get(noteId, req.userId);
  }
  if (!session) return res.json({ session: null });
  res.json({ session: sessionRow(session) });
});

// Chat replies: short by default (the prompt asks for 1–2 sentences), but a
// journal lookup or big reflective question now gets a full answer, so the
// token cap is an upper bound rather than the target. num_ctx 16K leaves room
// for recalled journal excerpts and themes without Ollama trimming the
// system prompt.
const CHAT_LLM_OPTIONS = { maxTokens: 1200, numCtx: 16384 };

// What the journal recall searches with: the last few things the user said,
// not just the latest line — "can you look through my entries?" carries no
// topic on its own; the topic is in the message before it.
function recallContext(history) {
  const recent = history.filter((m) => m.role === 'user').slice(-3).map((m) => m.content.trim());
  const text = recent.join('\n');
  return text.length > 1500 ? text.slice(-1500) : text;
}

// ── POST /api/oracle/sessions/:id/seed ────────────────────────────────────
// Seed a linked session from a reflection's closing question, so "talk about
// this" lands the user in a conversation already in progress rather than a
// blank chat. Inserts the question as an assistant message (no LLM call — we
// already have the text), then, if the user wrote an answer, inserts it as
// their reply and generates Liminal's response to it.
// Body: { question: string, answer?: string, archetype?: string }
router.post('/sessions/:id/seed', async (req, res) => {
  const { question, answer, archetype } = req.body || {};
  if (!question?.trim()) return res.status(400).json({ error: 'question is required' });

  const session = db.prepare(
    'SELECT * FROM oracle_sessions WHERE id = ? AND user_id = ?'
  ).get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  // Only seed an empty session — re-opening an existing conversation must not
  // duplicate the question or replay the answer.
  const existing = db.prepare(
    'SELECT COUNT(*) AS n FROM oracle_messages WHERE session_id = ?'
  ).get(session.id).n;
  if (existing > 0) return res.json({ seeded: false, reason: 'session already has messages' });

  const activeArchetype = archetype || session.archetype;

  db.prepare(
    'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
  ).run(session.id, 'assistant', encryptField(req.userId, question.trim()), activeArchetype);

  if (!answer?.trim()) return res.json({ seeded: true, answered: false });

  db.prepare(
    'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
  ).run(session.id, 'user', encryptField(req.userId, answer.trim()), activeArchetype);

  try {
    const history = [
      { role: 'assistant', content: question.trim() },
      { role: 'user', content: answer.trim() },
    ];
    const meta = {};
    const systemPrompt = await memory.buildOracleSystemPrompt(req.userId, activeArchetype, session, recallContext(history), meta);
    const reply = recall.linkEntryCitations(req.userId,
      (await llm.callWithHistoryAndTools(systemPrompt, history, CHAT_LLM_OPTIONS)).trim(), meta.recalled);
    if (reply) {
      db.prepare(
        'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
      ).run(session.id, 'assistant', encryptField(req.userId, reply), activeArchetype);
    }
    res.json({ seeded: true, answered: true, replied: !!reply });
  } catch (err) {
    // The question + answer are already saved; a failed reply just means the
    // user opens the chat and can continue manually.
    console.error('[oracle] seed reply failed:', err.message);
    res.json({ seeded: true, answered: true, replied: false });
  }
});

// ── POST /api/oracle/sessions/:id/messages ────────────────────────────────
router.post('/sessions/:id/messages', async (req, res) => {
  const { content, archetype } = req.body;
  if (!content?.trim()) return res.status(400).json({ error: 'content is required' });

  const session = db.prepare(
    'SELECT * FROM oracle_sessions WHERE id = ? AND user_id = ?'
  ).get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const activeArchetype = archetype || session.archetype;

  // Update session archetype if it changed
  if (archetype && archetype !== session.archetype) {
    db.prepare('UPDATE oracle_sessions SET archetype = ? WHERE id = ?').run(archetype, session.id);
  }

  // Save the user message
  const userMsgResult = db.prepare(
    'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
  ).run(session.id, 'user', encryptField(req.userId, content.trim()), activeArchetype);

  // Auto-generate title from first user message
  const msgCount = db.prepare(
    "SELECT COUNT(*) AS n FROM oracle_messages WHERE session_id = ? AND role = 'user'"
  ).get(session.id).n;
  if (msgCount === 1) {
    const title = content.trim().slice(0, 80);
    db.prepare('UPDATE oracle_sessions SET title = ? WHERE id = ?').run(encryptField(req.userId, title), session.id);
  }

  // Load full conversation history, filtering out empty responses. Messages on
  // disk are encrypted per-user, so we decrypt before handing them to the LLM.
  // No row cap — Ollama enforces num_ctx and trims oldest turns gracefully when
  // the prompt exceeds the window. A SQL LIMIT here previously dropped the
  // user's just-inserted message once a session passed 30 messages, producing
  // empty model responses that looked like refusals.
  const history = db.prepare(
    "SELECT role, content FROM oracle_messages WHERE session_id = ? AND content != '' ORDER BY created_at ASC"
  ).all(session.id).map((m) => ({ ...m, content: safeDecrypt(req.userId, m.content) }));

  try {
    // Pass the user's recent messages as the retrieval context so memory and
    // journal recall pull what's topically relevant, not a static blob.
    const meta = {};
    const systemPrompt = await memory.buildOracleSystemPrompt(req.userId, activeArchetype, session, recallContext(history), meta);
    const answer = await llm.callWithHistoryAndTools(systemPrompt, history, CHAT_LLM_OPTIONS);
    // Turn entry references into links (only this user's entries the chat was
    // shown, now or earlier in this conversation; see journalRecall).
    const trimmed = recall.linkEntryCitations(req.userId, answer.trim(), meta.recalled,
      history.flatMap((m) => recall.citedIds(m.content)));

    if (!trimmed) {
      return res.status(502).json({ error: 'Model returned an empty response. Try again or switch models in Settings.' });
    }

    const assistantResult = db.prepare(
      'INSERT INTO oracle_messages (session_id, role, content, archetype) VALUES (?, ?, ?, ?)'
    ).run(session.id, 'assistant', encryptField(req.userId, trimmed), activeArchetype);

    const assistantMsg = db.prepare(
      'SELECT * FROM oracle_messages WHERE id = ?'
    ).get(assistantResult.lastInsertRowid);

    res.json({ ...assistantMsg, content: safeDecrypt(req.userId, assistantMsg.content) });

    // Rosary bead: thread this conversation into the graph. Throttled so a
    // 30-turn chat doesn't fire 30 LLM match calls — thread on the 1st
    // assistant reply, then every 5th (5, 10, 15…) to catch shape changes.
    const assistantCount = db.prepare(
      "SELECT COUNT(*) AS n FROM oracle_messages WHERE session_id = ? AND role = 'assistant'"
    ).get(session.id).n;
    if (assistantCount === 1 || (assistantCount > 0 && assistantCount % 5 === 0)) {
      const userId = req.userId;
      setImmediate(() => {
        threadService.threadSingleItem('conversation', session.id, userId).catch((err) => {
          console.error('[oracle] thread bead failed:', err.message);
        });
      });
    }

    // Life updates told to the chat ("she was born last night!") update the
    // memories the same way journal entries do. Liminal's previous line goes
    // along as context so a bare "yes, she's here" can be read.
    const said = content.trim();
    if (said.length >= 25) {
      const userId = req.userId;
      const prev = history[history.length - 2];
      const context = prev?.role === 'assistant' ? recall.stripEntryCitations(prev.content).slice(-600) : '';
      setImmediate(() => {
        memory.extractAndStoreMemories(said, '', userId, null, { source: 'conversation', context }).catch((err) => {
          console.error('[oracle] memory update from chat failed:', err.message);
        });
      });
    }
  } catch (err) {
    // Roll back the user message on failure
    db.prepare('DELETE FROM oracle_messages WHERE id = ?').run(userMsgResult.lastInsertRowid);
    console.error('[oracle]', err.message);
    res.status(500).json({ error: 'Failed to generate response', detail: err.message });
  }
});

// ── DELETE /api/oracle/sessions/:id ───────────────────────────────────────
router.delete('/sessions/:id', (req, res) => {
  const session = db.prepare(
    'SELECT id FROM oracle_sessions WHERE id = ? AND user_id = ?'
  ).get(req.params.id, req.userId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  // Clear any inbound entry / note links that point at this session before
  // dropping it. Without this, `entries.linked_session_id` and
  // `notes.linked_session_id` stay set to the now-orphaned session id and
  // the journal entry keeps showing a "Continue conversation" affordance
  // that opens a ghost session.
  db.prepare('UPDATE entries SET linked_session_id = NULL WHERE linked_session_id = ? AND user_id = ?')
    .run(session.id, req.userId);
  db.prepare('UPDATE notes SET linked_session_id = NULL WHERE linked_session_id = ? AND user_id = ?')
    .run(session.id, req.userId);
  db.prepare(`DELETE FROM thread_nodes WHERE content_type = 'conversation' AND content_id = ?
              AND thread_id IN (SELECT id FROM threads WHERE user_id = ?)`).run(session.id, req.userId);
  db.prepare('DELETE FROM oracle_sessions WHERE id = ?').run(session.id);
  res.json({ success: true });
});

module.exports = router;
