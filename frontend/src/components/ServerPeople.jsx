// Settings → People (home-server mode, admin only).
//
// The admin manages who has an account and hands out single-use invite
// links. It never touches anyone's journal: each one stays encrypted with its
// owner's password, so there's no "reset password" here — only that person's
// recovery key can do that.

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../utils/api';
import { useLanguage } from '../i18n/LanguageContext';

const st = {
  section: { marginBottom: '40px' },
  title: {
    fontSize: '10px', fontWeight: '700', letterSpacing: '0.1em', textTransform: 'uppercase',
    color: 'var(--muted)', marginBottom: '16px', paddingBottom: '8px', borderBottom: 'var(--border-style)',
  },
  hint: { fontSize: '12px', color: 'var(--muted)', lineHeight: 1.6, margin: '0 0 16px' },
  row: {
    display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 0',
    borderBottom: 'var(--border-style)', flexWrap: 'wrap',
  },
  name: { fontSize: '13px', color: 'var(--strong)', fontWeight: 500, flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' },
  meta: { fontSize: '11px', color: 'var(--muted)' },
  badge: {
    fontSize: '10px', fontWeight: 600, letterSpacing: '0.06em', textTransform: 'uppercase',
    color: 'var(--strong)', border: '1px solid var(--strong)', borderRadius: '999px', padding: '1px 8px', marginLeft: '8px',
  },
  btn: {
    background: 'none', border: 'var(--border-style)', borderRadius: '6px', color: 'var(--body)',
    fontSize: '12px', padding: '6px 12px', cursor: 'pointer', fontFamily: 'var(--font)',
  },
  danger: { color: '#c0392b', borderColor: '#e0c0be' }, // matches Settings' danger buttons
  input: {
    background: 'var(--white)', border: 'var(--border-style)', borderRadius: '6px', color: 'var(--strong)',
    fontSize: '13px', padding: '7px 10px', fontFamily: 'var(--font)', minWidth: 0, flex: '1 1 180px',
  },
  link: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', color: 'var(--strong)',
    background: 'var(--near-white)', border: 'var(--border-style)', borderRadius: '6px', padding: '10px 12px',
    overflowWrap: 'anywhere', userSelect: 'all', margin: '8px 0',
  },
  error: { fontSize: '12px', color: '#c0392b', margin: '8px 0' },
};

function when(ts) {
  if (!ts) return '—';
  const d = new Date(String(ts).includes('T') ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export default function ServerPeople({ showToast }) {
  const { t } = useLanguage();
  const [users, setUsers] = useState([]);
  const [invites, setInvites] = useState([]);
  const [note, setNote] = useState('');
  const [newLink, setNewLink] = useState('');
  const [removing, setRemoving] = useState(null); // { id, username }
  const [confirmName, setConfirmName] = useState('');
  const [error, setError] = useState('');
  const [backups, setBackups] = useState(null);
  const [backingUp, setBackingUp] = useState(false);

  const load = useCallback(async () => {
    try {
      const [u, i, b] = await Promise.all([
        apiFetch('/api/admin/users').then((r) => r.json()),
        apiFetch('/api/admin/invites').then((r) => r.json()),
        apiFetch('/api/admin/backups').then((r) => r.json()).catch(() => null),
      ]);
      setUsers(u.users || []);
      setInvites(i.invites || []);
      setBackups(b);
    } catch { setError(t('people.loadFailed')); }
  }, [t]);
  useEffect(() => { load(); }, [load]);

  async function call(url, opts = {}) {
    setError('');
    const res = await apiFetch(url, {
      ...opts,
      headers: { 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function makeInvite() {
    try {
      const data = await call('/api/admin/invites', { method: 'POST', body: { note } });
      setNewLink(data.link);
      setNote('');
      load();
    } catch (err) { setError(err.message); }
  }

  async function copyLink() {
    // The clipboard needs HTTPS (or localhost); the link is selectable either way.
    try { await navigator.clipboard.writeText(newLink); showToast?.(t('people.linkCopied')); }
    catch { showToast?.(t('people.copyByHand')); }
  }

  async function revoke(id) {
    try { await call(`/api/admin/invites/${id}`, { method: 'DELETE' }); load(); }
    catch (err) { setError(err.message); }
  }

  async function setAdmin(u, isAdmin) {
    try { await call(`/api/admin/users/${u.id}/admin`, { method: 'POST', body: { is_admin: isAdmin } }); load(); }
    catch (err) { setError(err.message); }
  }

  async function remove() {
    try {
      await call(`/api/admin/users/${removing.id}`, { method: 'DELETE', body: { confirm_username: confirmName } });
      showToast?.(t('people.removed', { name: removing.username }));
      setRemoving(null);
      setConfirmName('');
      load();
    } catch (err) { setError(err.message); }
  }

  async function backupNow() {
    setBackingUp(true);
    try { await call('/api/admin/backups/run', { method: 'POST' }); showToast?.(t('people.backupDone')); load(); }
    catch (err) { setError(err.message); }
    finally { setBackingUp(false); }
  }

  const openInvites = invites.filter((i) => i.status === 'open');

  return (
    <>
      <div style={st.section}>
        <div style={st.title}>{t('people.title')}</div>
        <p style={st.hint}>{t('people.hint')}</p>
        {users.map((u) => (
          <div key={u.id} style={st.row}>
            <div style={st.name}>
              {u.username}
              {u.is_admin && <span style={st.badge}>{t('people.admin')}</span>}
              {u.is_you && <span style={{ ...st.meta, marginLeft: '8px' }}>{t('people.you')}</span>}
              <div style={st.meta}>{t('people.joined', { date: when(u.created_at) })} · {t('people.lastSeen', { date: when(u.last_login) })}</div>
            </div>
            {!u.is_you && (
              <>
                <button type="button" style={st.btn} onClick={() => setAdmin(u, !u.is_admin)}>
                  {u.is_admin ? t('people.removeAdmin') : t('people.makeAdmin')}
                </button>
                <button type="button" style={{ ...st.btn, ...st.danger }} onClick={() => { setRemoving(u); setConfirmName(''); }}>
                  {t('people.remove')}
                </button>
              </>
            )}
          </div>
        ))}
        {removing && (
          <div style={{ marginTop: '16px' }}>
            <p style={st.hint}>{t('people.removeConfirm', { name: removing.username })}</p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input style={st.input} value={confirmName} onChange={(e) => setConfirmName(e.target.value)} placeholder={removing.username} aria-label={t('people.typeName')} />
              <button type="button" style={{ ...st.btn, ...st.danger }} disabled={confirmName.toLowerCase() !== removing.username.toLowerCase()} onClick={remove}>
                {t('people.removeForever')}
              </button>
              <button type="button" style={st.btn} onClick={() => setRemoving(null)}>{t('common.cancel')}</button>
            </div>
          </div>
        )}
      </div>

      <div style={st.section}>
        <div style={st.title}>{t('people.invitesTitle')}</div>
        <p style={st.hint}>{t('people.invitesHint')}</p>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <input style={st.input} value={note} maxLength={80} onChange={(e) => setNote(e.target.value)} placeholder={t('people.notePlaceholder')} aria-label={t('people.notePlaceholder')} />
          <button type="button" style={st.btn} onClick={makeInvite}>{t('people.makeInvite')}</button>
        </div>
        {newLink && (
          <div style={{ marginTop: '12px' }}>
            <div style={st.link}>{newLink}</div>
            <button type="button" style={st.btn} onClick={copyLink}>{t('people.copyLink')}</button>
            <p style={{ ...st.hint, marginTop: '8px' }}>{t('people.linkOnce')}</p>
          </div>
        )}
        {openInvites.length > 0 && (
          <div style={{ marginTop: '16px' }}>
            {openInvites.map((i) => (
              <div key={i.id} style={st.row}>
                <div style={st.name}>
                  {i.note || t('people.untitledInvite')}
                  <div style={st.meta}>{t('people.expires', { date: when(i.expires_at) })}</div>
                </div>
                <button type="button" style={st.btn} onClick={() => revoke(i.id)}>{t('people.revoke')}</button>
              </div>
            ))}
          </div>
        )}
        {error && <div style={st.error} role="alert">{error}</div>}
      </div>

      {backups && (
        <div style={st.section}>
          <div style={st.title}>{t('people.backupsTitle')}</div>
          {backups.configured ? (
            <>
              <p style={st.hint}>
                {t('people.backupsHint', { time: backups.time, keep: backups.keep })}
                {' '}{backups.encrypted ? t('people.backupsEncrypted') : t('people.backupsNotEncrypted')}
              </p>
              <div style={st.row}>
                <div style={st.name}>
                  {backups.files[0]?.file || t('people.backupsNone')}
                  <div style={st.meta}>
                    {backups.lastError ? t('people.backupsFailed', { error: backups.lastError }) : t('people.backupsCount', { n: backups.files.length })}
                  </div>
                </div>
                <button type="button" style={st.btn} disabled={backingUp || backups.running} onClick={backupNow}>
                  {backingUp || backups.running ? t('settings.working') : t('people.backupNow')}
                </button>
              </div>
            </>
          ) : (
            <p style={st.hint}>{t('people.backupsOff')}</p>
          )}
        </div>
      )}
    </>
  );
}
