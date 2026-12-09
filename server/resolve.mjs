import fs from 'node:fs';
import path from 'node:path';
import { SourceMapConsumer } from 'source-map';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MAPS = path.join(ROOT, 'internal', 'maps');
const MANIFEST = path.join(ROOT, 'internal', 'manifest.json');

const cache = new Map(); // mapFileName -> { consumer, bytes }
let bytesReadSinceReset = 0;

function manifest() {
  return JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
}

// The only acceptable public artifact identity is the actual emitted public
// bundle from the current build. Anything else (wrong buildId, another asset,
// missing/mismatched identity) is rejected as a provenance failure.
function knownArtifact(artifact) {
  if (!artifact || typeof artifact.asset !== 'string' || typeof artifact.buildId !== 'string') return null;
  const m = manifest().public;
  if (artifact.asset !== m.asset || artifact.buildId !== m.buildId) return null;
  const mapFile = m.asset + '.map';
  const full = path.join(MAPS, mapFile);
  if (!fs.existsSync(full)) return null;
  return { asset: m.asset, buildId: m.buildId, mapFile, full };
}

async function loadConsumer(info) {
  if (cache.has(info.mapFile)) return cache.get(info.mapFile);
  const buf = fs.readFileSync(info.full);
  bytesReadSinceReset += buf.length;
  const consumer = await new SourceMapConsumer(buf.toString('utf8'));
  const entry = { consumer, bytes: buf.length };
  cache.set(info.mapFile, entry);
  return entry;
}

// Resolve one fault record's public artifact coordinate to the original
// business location. A provenance or mapping failure rejects only that record.
async function resolveOne(rec, reservationStatusById) {
  const info = knownArtifact(rec.artifact);
  if (!info) return { ok: false, reason: 'UNKNOWN_ARTIFACT', eventId: rec.eventId };
  const entry = await loadConsumer(info);
  let pos = entry.consumer.originalPositionFor({
    line: Math.max(1, Number(rec.artifact.line) || 1),
    column: Math.max(0, (Number(rec.artifact.column) || 1) - 1),
  });
  if (pos && typeof pos.then === 'function') pos = await pos;
  if (!pos || !pos.source || pos.line == null) {
    return { ok: false, reason: 'UNMAPPED', eventId: rec.eventId };
  }
  // Look up the reservation's acceptance state (for operator reconciliation).
  const rs = rec.reservationId && reservationStatusById ? reservationStatusById(rec.reservationId) : null;
  return {
    ok: true,
    eventId: rec.eventId,
    reservationId: rec.reservationId,
    stationId: rec.stationId,
    kind: rec.kind,
    publicArtifact: { asset: info.asset, buildId: info.buildId, line: rec.artifact.line, column: rec.artifact.column },
    original: { source: pos.source, line: pos.line, column: pos.column, name: pos.name || null },
    reservation: rs,
  };
}

async function resolveBatch(records, reservationStatusById) {
  const before = bytesReadSinceReset;
  const results = [];
  for (const rec of records) results.push(await resolveOne(rec, reservationStatusById));
  return {
    results,
    bytesRead: bytesReadSinceReset - before,
    totalBytesRead: bytesReadSinceReset,
    cachedMapBytes: [...cache.values()].reduce((a, c) => a + c.bytes, 0),
  };
}

function resetResolverStats() { bytesReadSinceReset = 0; }

function clearResolverCache() {
  cache.clear();
  bytesReadSinceReset = 0;
}

export { resolveBatch, knownArtifact, resetResolverStats, clearResolverCache };
