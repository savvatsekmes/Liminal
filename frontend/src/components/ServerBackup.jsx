// Settings → Data → Back up (home-server mode).
//
// The desktop app writes backups into a folder on your computer. On a home
// server the browser has no folder to pick, so this downloads your own
// encrypted .liminal file instead. It opens with your password, and can be
// restored here or in the desktop app. The server also takes its own nightly
// backups of everyone's data; that's the admin's side.

import { useState } from 'react';
import { apiFetch } from '../utils/api';
import { useLanguage } from '../i18n/LanguageContext';

export default function ServerBackup({ Section, Field, Btn, inputStyle, showToast }) {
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
