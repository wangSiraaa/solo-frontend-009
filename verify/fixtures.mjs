// Verification fixtures: synthesizes public-safe fault envelopes and internal
// handoff material from the *current* build's public artifact identity.
//
// The public shareable material (fault envelopes) is intentionally tiny and
// contains no source, no source maps, no internal paths. The 100-event sample
// must total <= 64 KiB.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'internal', 'manifest.json'), 'utf8'));

function rid() { return 'RES-' + crypto.randomBytes(4).toString('hex').toUpperCase(); }
function eid(i) { return 'EVT-' + String(i).padStart(4, '0') + '-' + crypto.randomBytes(3).toString('hex'); }

// Public envelope: only what a public report legitimately needs.
function publicEnvelope({ eventId, kind, reservationId, stationId }) {
  const a = MANIFEST.public;
  return {
    eventId,
    kind,
    reservationId,
    stationId,
    artifact: { asset: a.asset, buildId: a.buildId, line: 1, column: 1 },
  };
}

// Build a deterministic 100-event sample: a mix of two failure classes.
function sampleEvents(count = 100) {
  const kinds = ['reservation-refused', 'receipt-save-failed'];
  const stations = ['ST-07', 'ST-02', 'ST-01', 'ST-03', 'ST-08'];
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(publicEnvelope({
      eventId: eid(i),
      kind: kinds[i % 2],
      reservationId: rid(),
      stationId: stations[i % stations.length],
    }));
  }
  return out;
}

function writeFixtures() {
  const dir = path.join(ROOT, 'fixtures');
  fs.mkdirSync(dir, { recursive: true });
  const events = sampleEvents(100);
  fs.writeFileSync(path.join(dir, 'sample-events.json'), JSON.stringify(events, null, 2));
  const bytes = fs.statSync(path.join(dir, 'sample-events.json')).size;
  return { events, bytes };
}

export { sampleEvents, publicEnvelope, writeFixtures, MANIFEST };
