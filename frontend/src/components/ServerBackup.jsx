// Settings → Data → Back up (home-server mode).
//
// The desktop app writes backups into a folder on your computer. On a home
// server the folder is on the server: the admin picks the top folder and each
// person picks their own folder inside it (Automatic backups, below). This
// also lets you download your own encrypted .liminal file. Both open with
// your password, and restore here or in the desktop app. The server also
// takes its own nightly backups of everyone's data; that's the admin's side.

import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/api';
import { useLanguage } from '../i18n/LanguageContext';

function AutoBackup({ Section, Field, Btn, inputStyle, showToast }) {
  const { t } = useLanguage();
  const [info, setInfo] = useState(null);
  const [browse, setBrowse] = useState(null); // { path, folders } while picking
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch('/api/settings/auto-backup').then((r) => r.json()).then(setInfo).catch(() => {});
  }, []);

  async function call(path, method = 'GET', body) {
    const res = await apiFetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || t('settings.backupFailed'));
    return data;
  }

  async function run(kind, fn) {
    setBusy(kind);
    setError('');
    try { await fn(); } catch (err) { setError(err.message); } finally { setBusy(''); }
  }

  const open = (rel) => run('browse', async () => {
    setBrowse(await call(`/api/settings/auto-backup/folders?path=${encodeURIComponent(rel)}`));
  });
  const choose = () => run('save', async () => {
    setInfo(await call('/api/settings/auto-backup', 'PUT', { folder: browse.path }));
    setBrowse(null);
    showToast?.(t('autoBackup.saved'));
  });
  const setKeep = (keep) => run('keep', async () => {
    setInfo(await call('/api/settings/auto-backup', 'PUT', { keep }));
    showToast?.(t('settings.backupSettingsSaved'));
  });
  const backupNow = () => run('now', async () => {
    setInfo(await call('/api/settings/auto-backup/run', 'POST'));
    showToast?.(t('autoBackup.done'));
  });

  if (!info?.enabled) return null;
  const crumbs = (rel) => [info.label, ...(rel ? rel.split('/') : [])];
  const when = info.lastAt ? new Date(info.lastAt).toLocaleString() : null;
  const pathStyle = { fontSize: '13px', wordBreak: 'break-word' };
  const linkBtn = { background: 'none', border: 'none', padding: 0, color: 'inherit', textDecoration: 'underline', cursor: 'pointer', font: 'inherit' };

  return (
    <Section title={t('autoBackup.title')}>
      <Field hint={t('autoBackup.hint').replace('{keep}', info.keep)}>
        {!browse ? (
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ ...pathStyle, flex: '1 1 220px' }}>
              {t('autoBackup.savingTo')} <strong>{[...crumbs(info.folder), ...info.sub.split('/')].join(' › ')}</strong>
            </span>
            <Btn disabled={!!busy} onClick={() => open(info.folder)}>{t('autoBackup.change')}</Btn>
          </div>
        ) : (
          <div style={{ border: '1px solid var(--border, rgba(127,127,127,0.3))', borderRadius: '8px', padding: '10px' }}>
            <div style={{ ...pathStyle, marginBottom: '8px' }}>
              {crumbs(browse.path).map((name, i, arr) => {
                const rel = browse.path.split('/').filter(Boolean).slice(0, i).join('/');
                return (
                  <span key={i}>
                    {i < arr.length - 1
                      ? <button type="button" style={linkBtn} onClick={() => open(rel)}>{name}</button>
                      : <strong>{name}</strong>}
                    {i < arr.length - 1 && ' › '}
                  </span>
                );
              })}
            </div>
            <div style={{ maxHeight: '200px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '2px' }}>
              {browse.folders.length === 0 && <span style={{ fontSize: '12px', color: 'var(--muted)' }}>{t('autoBackup.noSubfolders')}</span>}
              {browse.folders.map((name) => (
                <button key={name} type="button" disabled={!!busy}
                  style={{ ...linkBtn, textDecoration: 'none', textAlign: 'left', padding: '4px 6px', borderRadius: '4px' }}
                  onClick={() => open(browse.path ? `${browse.path}/${name}` : name)}>
                  📁 {name}
                </button>
              ))}
            </div>
            <div style={{ fontSize: '12px', color: 'var(--muted)', margin: '8px 0' }}>
              {t('autoBackup.willSave').replace('{path}', [...crumbs(browse.path), ...info.sub.split('/')].join(' › '))}
            </div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <Btn primary disabled={!!busy} onClick={choose}>{busy === 'save' ? t('settings.working') : t('autoBackup.useFolder')}</Btn>
              <Btn disabled={!!busy} onClick={() => setBrowse(null)}>{t('autoBackup.cancel')}</Btn>
            </div>
          </div>
        )}
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '12px' }}>
          <span style={{ fontSize: '13px', flex: '1 1 200px' }}>
            {when ? t('autoBackup.last').replace('{when}', when).replace('{count}', info.count) : t('autoBackup.none')}
          </span>
          <Btn disabled={!!busy || !info.ready} onClick={backupNow}>
            {busy === 'now' ? t('settings.working') : t('autoBackup.now')}
          </Btn>
        </div>
        {info.available === false && <div style={{ fontSize: '12px', color: 'var(--danger, #c0392b)', marginTop: '6px' }}>{t('autoBackup.unavailable').replace('{label}', info.label)}</div>}
        {!info.ready && <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '6px' }}>{t('autoBackup.notReady')}</div>}
        {error && <div style={{ fontSize: '12px', color: '#c0392b', marginTop: '8px' }} role="alert">{error}</div>}
      </Field>
      <Field label={t('settings.maxBackups')} hint={t('settings.maxBackupsHint')}>
        <select style={inputStyle} value={String(info.keep)} disabled={!!busy} onChange={(e) => setKeep(e.target.value)}>
          {[...new Set([5, 10, 15, 20, info.keep])].sort((a, b) => a - b).map((n) => (
            <option key={n} value={String(n)}>{n}</option>
          ))}
        </select>
      </Field>
    </Section>
  );
}

export default function ServerBackup(props) {
  return (
    <>
      <AutoBackup {...props} />
      <DownloadBackup {...props} />
    </>
  );
}

function DownloadBackup({ Section, Field, Btn, inputStyle, showToast }) {
  const { t } = useLanguage();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function download(e) {
    e?.preventDefault();
    if (!password) return;
    setBusy(true);
    setError('');
    try {
      const res = await apiFetch('/api/settings/backup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || t('settings.backupFailed'));
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1]
        || `liminal-backup-${new Date().toISOString().slice(0, 10)}.liminal`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      setPassword('');
      showToast?.(t('serverBackup.done'));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title={t('serverBackup.title')}>
      <Field hint={t('serverBackup.hint')}>
        <form onSubmit={download} style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            type="password"
            autoComplete="current-password"
            style={{ ...inputStyle, flex: '1 1 200px', minWidth: 0 }}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('serverBackup.passwordPlaceholder')}
            aria-label={t('serverBackup.passwordPlaceholder')}
          />
          <Btn type="submit" disabled={busy || !password}>
            {busy ? t('settings.working') : t('serverBackup.download')}
          </Btn>
        </form>
        {error && <div style={{ fontSize: '12px', color: '#c0392b', marginTop: '8px' }} role="alert">{error}</div>}
      </Field>
    </Section>
  );
}
