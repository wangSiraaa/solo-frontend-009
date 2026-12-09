// Passenger-side public API client. No internal identifiers are used here.
const BASE = (() => {
  // Works whether served at the site root or under a path prefix (e.g. /shuttle/).
  // index.html declares <base href> so relative asset URLs resolve correctly; for
  // API calls we derive the mount prefix from that base.
  const b = document.querySelector('base');
  if (b && b.href) {
    const u = new URL(b.href, location.href);
    return u.pathname.replace(/index\.html$/, '').replace(/\/$/, '');
  }
  return '';
})();

async function jget(path) {
  const res = await fetch(BASE + path, { headers: { accept: 'application/json' } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error('request_failed');
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

async function jpost(path, body) {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error('request_failed');
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

export { BASE, jget, jpost };
