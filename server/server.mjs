import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { verifySignature } from './handoff.mjs';
import { resolveBatch, clearResolverCache } from './resolve.mjs';
import * as store from './store.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIST = path.join(ROOT, 'dist');
const DIST_OPS = path.join(ROOT, 'dist-ops');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'internal', 'manifest.json'), 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const NO_CACHE = { 'cache-control': 'no-store' };
const SEC_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (c) => {
      total += c.length;
      if (total > limit) { reject(new Error('TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function bodyJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { return null; }
}

function sendJson(res, status, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...NO_CACHE, ...SEC_HEADERS, 'content-length': b.length });
  res.end(b);
}

function sendErrorPage(res, status) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>页面暂时不可用</title></head>
<body style="font-family:sans-serif;max-width:560px;margin:60px auto;color:#1b2733">
<h1 style="font-size:20px">页面暂时不可用</h1>
<p>请稍后重试。如预约已提交，可返回站点列表继续操作，或联系值班员核对受理状态。</p>
</body></html>`;
  const b = Buffer.from(html);
  res.writeHead(status, { 'content-type': MIME['.html'], ...NO_CACHE, ...SEC_HEADERS, 'content-length': b.length });
  res.end(b);
}

// Strictly whitelisted static serving. Rejects traversal, unknown extensions,
// and any source map. Only files inside the given base directory are served.
function safeFile(baseDir, relPath) {
  const norm = path.normalize(String(relPath)).replace(/^([/\\])+/, '');
  if (norm.includes('..') || path.isAbsolute(norm)) return null;
  const ext = path.extname(norm).toLowerCase();
  if (!MIME[ext]) return null;
  if (ext === '.map') return null;
  const full = path.join(baseDir, norm);
  if (!full.startsWith(baseDir + path.sep)) return null;
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return { full, ext };
}

function sendFile(res, file) {
  const b = fs.readFileSync(file.full);
  res.writeHead(200, { 'content-type': MIME[file.ext], ...NO_CACHE, ...SEC_HEADERS, 'content-length': b.length });
  res.end(b);
}

// Serve index.html with a base href matching the *actual* directory the
// visitor is in, so relative asset URLs resolve under root or prefix.
function sendIndex(res, baseDir, baseHref) {
  let html = fs.readFileSync(path.join(baseDir, 'index.html'), 'utf8');
  html = html.replace(/<base[^>]*>/i, `<base href="${baseHref}" />`);
  if (!/\<base/.test(html)) html = html.replace(/<head>/i, `<head><base href="${baseHref}" />`);
  const b = Buffer.from(html);
  res.writeHead(200, { 'content-type': MIME['.html'], ...NO_CACHE, ...SEC_HEADERS, 'content-length': b.length });
  res.end(b);
}

function reservationStatusById(id) {
  const r = store.getReservation(id);
  if (!r) return null;
  return { status: r.status, reason: r.reason || null, receiptSaveFailed: !!r.receiptSaveFailed, reissued: !!r.reissued };
}

// ---------------------------------------------------------------------------
// Public API (mounted on the passenger listener only).
// `relPath` is the path with any single leading mount prefix removed.
// ---------------------------------------------------------------------------
async function publicApi(req, res, relPath) {
  if (req.method === 'GET' && relPath === '/api/stations') {
    sendJson(res, 200, { stations: store.stationList() });
    return true;
  }
  if (req.method === 'POST' && relPath === '/api/reservations') {
    const body = await bodyJson(req);
    if (!body || typeof body.stationId !== 'string') { sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' }); return true; }
    const result = store.confirmReservation(body);
    if (!result.ok) { sendJson(res, 400, { ok: false, error: result.error }); return true; }
    sendJson(res, 200, { ok: true, duplicate: result.duplicate, reservation: result.reservation });
    return true;
  }
  if (req.method === 'GET' && relPath.startsWith('/api/reservations/')) {
    const id = decodeURIComponent(relPath.slice('/api/reservations/'.length));
    const r = store.getReservation(id);
    if (!r) { sendJson(res, 404, { ok: false, error: 'NOT_FOUND' }); return true; }
    sendJson(res, 200, { ok: true, reservation: store.publicView(r) });
    return true;
  }
  // Public-safe fault ingest: acknowledges only; echoes no source or locator.
  if (req.method === 'POST' && relPath === '/api/browser-faults') {
    const body = await bodyJson(req);
    if (!body) { sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' }); return true; }
    store.ingestFault(body);
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (relPath.startsWith('/api/') || relPath.startsWith('/internal/')) {
    sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Internal ops API (mounted on the internal listener only).
// ---------------------------------------------------------------------------
async function opsApi(req, res, relPath) {
  if (req.method === 'GET' && relPath === '/ops/api/build') {
    const pubBytes = fs.statSync(path.join(DIST, 'assets', MANIFEST.public.asset)).size;
    const opsBytes = fs.statSync(path.join(DIST_OPS, 'assets', MANIFEST.ops.asset)).size;
    sendJson(res, 200, { buildId: MANIFEST.public.buildId, opsBuildId: MANIFEST.ops.buildId, publicAsset: MANIFEST.public.asset, publicBytes: pubBytes, opsBytes });
    return true;
  }
  if (req.method === 'GET' && relPath === '/ops/api/faults') {
    sendJson(res, 200, { faults: store.faultList() });
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/locate') {
    const body = await bodyJson(req);
    if (!body || !Array.isArray(body.eventIds)) { sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' }); return true; }
    const all = store.faultList();
    const selected = all.filter((f) => body.eventIds.includes(f.eventId));
    const result = await resolveBatch(selected, reservationStatusById);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }
  if (req.method === 'GET' && relPath === '/ops/api/pending') {
    sendJson(res, 200, { pending: store.pendingContinuation() });
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/handoff/issue') {
    const body = await bodyJson(req);
    if (!body || typeof body.reservationId !== 'string') { sendJson(res, 400, { ok: false, reason: 'BAD_REQUEST' }); return true; }
    const r = store.issueHandoff(body.reservationId);
    sendJson(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/handoff/verify') {
    const body = await bodyJson(req);
    if (!body || typeof body.token !== 'string') { sendJson(res, 400, { ok: false, reason: 'BAD_REQUEST' }); return true; }
    const v = verifySignature(body.token);
    if (!v.ok) { sendJson(res, 200, { ok: false, reason: v.reason }); return true; }
    const r = store.verifyHandoffRecord(v.payload, body.station);
    sendJson(res, 200, r);
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/handoff/reissue') {
    const body = await bodyJson(req);
    if (!body || typeof body.token !== 'string') { sendJson(res, 400, { ok: false, reason: 'BAD_REQUEST' }); return true; }
    const v = verifySignature(body.token);
    if (!v.ok) { sendJson(res, 200, { ok: false, reason: v.reason }); return true; }
    const r = store.reissueOnce({ payload: v.payload, station: body.station });
    sendJson(res, 200, r);
    return true;
  }
  // Verification-only control surface; internal listener only.
  if (req.method === 'POST' && relPath === '/ops/api/reset') {
    store.resetAll();
    clearResolverCache();
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && relPath === "/ops/api/resolve-reset") {
    clearResolverCache();
    sendJson(res, 200, { ok: true });
    return true;
  }
  // Drive the receipt-save failure class deterministically during browser runs.
  if (req.method === 'POST' && relPath === '/ops/api/controls') {
    const body = await bodyJson(req);
    const controls = (body && body.controls) || {};
    fs.writeFileSync(path.join(ROOT, 'internal', 'controls.json'), JSON.stringify(controls));
    sendJson(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/seed') {
    const body = await bodyJson(req);
    const created = [];
    for (const item of (body && body.items) || []) {
      if (item.type === 'accepted') created.push(store.seedAcceptedWithReceipt(item).id);
      else if (item.type === 'pending') created.push(store.seedPendingNoReceipt(item).id);
      else if (item.type === 'rejected') created.push(store.seedRejected(item).id);
    }
    sendJson(res, 200, { ok: true, ids: created });
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/inject') {
    const body = await bodyJson(req);
    const r = store.injectFault(body);
    sendJson(res, 200, { ok: true, ...r });
    return true;
  }
  if (req.method === 'POST' && relPath === '/ops/api/patch-fault') {
    const body = await bodyJson(req);
    const r = store.patchFaultArtifact(body.eventId, body.artifact);
    sendJson(res, r.ok ? 200 : 404, r);
    return true;
  }
  if (relPath.startsWith('/ops/api/')) { sendJson(res, 404, { ok: false, error: 'NOT_FOUND' }); return true; }
  return false;
}

function makePublicHandler(mount) {
  const prefix = mount.replace(/^\/+|\/+$/g, ''); // e.g. "shuttle"
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { sendErrorPage(res, 400); return; }
      if (!pathname.startsWith('/')) { sendErrorPage(res, 404); return; }

      // Determine whether request is under the prefix, and the effective
      // directory for base-href + static resolution.
      const underPrefix = prefix && (pathname === '/' + prefix || pathname.startsWith('/' + prefix + '/'));
      let effective = pathname;
      let baseHref = '/';
      if (underPrefix) {
        effective = pathname.slice(prefix.length + 1) || '/'; // keep leading slash
        if (effective === '') effective = '/';
        baseHref = '/' + prefix + '/';
      } else if (pathname === '/' + prefix) {
        res.writeHead(301, { location: '/' + prefix + '/' }); res.end(); return;
      }
      if (!effective.startsWith('/')) effective = '/' + effective;

      // API/ingest on effective path.
      if (await publicApi(req, res, effective)) return;

      // Index pages.
      if (effective === '/' || effective === '/index.html') {
        sendIndex(res, DIST, baseHref);
        return;
      }

      // Static assets: served relative to DIST using effective path.
      const f = safeFile(DIST, effective);
      if (f) { sendFile(res, f); return; }

      // Unknown path: generic error page (no source, no internals).
      sendErrorPage(res, 404);
    } catch (e) {
      sendErrorPage(res, 500);
    }
  };
}

function makeInternalHandler() {
  return async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { sendErrorPage(res, 400); return; }
      if (await opsApi(req, res, pathname)) return;
      if (pathname === '/' || pathname === '/ops' || pathname === '/ops/') {
        sendIndex(res, DIST_OPS, '/ops/');
        return;
      }
      if (pathname.startsWith('/ops/assets/')) {
        const f = safeFile(path.join(DIST_OPS, 'assets'), pathname.slice('/ops/assets/'.length));
        if (f) { sendFile(res, f); return; }
      }
      sendErrorPage(res, 404);
    } catch (e) {
      sendErrorPage(res, 500);
    }
  };
}

function createServers({ publicPort, internalPort, mount = '/shuttle' }) {
  const pub = http.createServer(makePublicHandler(mount));
  const intl = http.createServer(makeInternalHandler());
  return { pub, intl, publicPort, internalPort };
}

export { createServers };
