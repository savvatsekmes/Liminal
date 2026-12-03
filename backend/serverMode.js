// Home-server mode (Docker / headless, many people using one install from
// their browsers). Off unless LIMINAL_SERVER_MODE=1, so the desktop apps
// behave exactly as before.
//
//   LIMINAL_SERVER_MODE=1          turn server mode on
//   LIMINAL_ALLOWED_HOSTS=a,b      extra host names the network guard accepts,
//                                  e.g. liminal.example.ts.net. A leading dot
//                                  (".example.ts.net") accepts any subdomain.
//   LIMINAL_TRUST_PROXY=1          behind `tailscale serve` or Caddy on the
//                                  same machine: trust X-Forwarded-* from it

const SERVER_MODE = process.env.LIMINAL_SERVER_MODE === '1';

function parseHosts(raw) {
  return String(raw || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter(Boolean);
}

const EXTRA_HOSTS = parseHosts(process.env.LIMINAL_ALLOWED_HOSTS);

function extraHostAllowed(host) {
  return EXTRA_HOSTS.some((h) => (h.startsWith('.') ? host.endsWith(h) : host === h));
}

module.exports = {
  SERVER_MODE,
  EXTRA_HOSTS,
  extraHostAllowed,
  TRUST_PROXY: process.env.LIMINAL_TRUST_PROXY === '1',
};
