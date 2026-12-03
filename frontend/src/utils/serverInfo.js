// Is this Liminal a home server (LIMINAL_SERVER_MODE=1), and is the signed-in
// person its admin? Read once per page load from /api/auth/me.
import { useEffect, useState } from 'react';
import { apiFetch } from './api';

let cached = null;
let pending = null;

export function loadServerInfo() {
  if (cached) return Promise.resolve(cached);
  pending ||= apiFetch('/api/auth/me')
    .then((r) => (r.ok ? r.json() : {}))
    .then((me) => (cached = { serverMode: !!me?.server_mode, isAdmin: !!me?.is_admin }))
    .catch(() => ({ serverMode: false, isAdmin: false }))
    .finally(() => { pending = null; });
  return pending;
}

/** { serverMode, isAdmin } — both false until loaded (the desktop default). */
export function useServerInfo() {
  const [info, setInfo] = useState(cached || { serverMode: false, isAdmin: false });
  useEffect(() => {
    let live = true;
    loadServerInfo().then((i) => { if (live) setInfo(i); });
    return () => { live = false; };
  }, []);
  return info;
}

/** Forget the cached answer (another account may sign in next). */
export function resetServerInfo() {
  cached = null;
}
