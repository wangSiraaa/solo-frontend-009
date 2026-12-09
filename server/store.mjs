import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { signPayload } from './handoff.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const INTERNAL = path.join(ROOT, 'internal');
const FAULT_LOG = path.join(INTERNAL, 'faults.jsonl');
const CONTROLS = path.join(INTERNAL, 'controls.json');
fs.mkdirSync(INTERNAL, { recursive: true });
if (!fs.existsSync(FAULT_LOG)) fs.writeFileSync(FAULT_LOG, '');

// ------- Stations (business data) -------
const STATIONS = [
  { id: 'ST-01', name: '东门站', status: 'ACTIVE', capacity: 8 },
  { id: 'ST-02', name: '文化广场站', status: 'ACTIVE', capacity: 6 },
  { id: 'ST-03', name: '南湖站', status: 'ACTIVE', capacity: 5 },
  { id: 'ST-04', name: '西门站', status: 'ACTIVE', capacity: 7 },
  { id: 'ST-07', name: '山塘站', status: 'SUSPENDED', capacity: 0 }, // 停运
  { id: 'ST-08', name: '北站', status: 'ACTIVE', capacity: 6 },
];

const reservations = new Map();
const idem = new Map();          // idempotencyKey -> reservationId
const seenEvents = new Set();    // fault eventId dedupe
const faultRecords = [];         // deduped, in-memory
const nonces = new Map();        // nonce -> { reservationId, used }
let seq = 0;

function stationById(id) {
  return STATIONS.find((s) => s.id === id) || null;
}

function acceptedCount(stationId) {
  let n = 0;
  for (const r of reservations.values()) {
    if (r.stationId === stationId && r.status === 'ACCEPTED') n += r.partySize;
  }
  return n;
}

function remainingSeats(stationId) {
  const st = stationById(stationId);
  if (!st || st.status !== 'ACTIVE') return 0;
  return Math.max(0, st.capacity - acceptedCount(stationId));
}

function stationList() {
  return STATIONS.map((s) => ({
    id: s.id,
    name: s.name,
    status: s.status,
    remaining: s.status === 'ACTIVE' ? remainingSeats(s.id) : 0,
  }));
}

function makeReceipt(r, channel) {
  return {
    receiptNo: 'RCPT-' + String(r.seq).padStart(5, '0'),
    reservationId: r.id,
    stationId: r.stationId,
    stationName: stationById(r.stationId)?.name || r.stationId,
    passengerRef: r.passengerRef,
    partySize: r.partySize,
    channel,
    issuedAt: new Date().toISOString(),
  };
}

function readControls() {
  try {
    return JSON.parse(fs.readFileSync(CONTROLS, 'utf8'));
  } catch {
    return {};
  }
}

function receiptFaultRequested(passengerRef, idempotencyKey) {
  const c = readControls();
  if (c.failReceiptFor && Array.isArray(c.failReceiptFor) && c.failReceiptFor.includes(passengerRef)) return true;
  if (c.failReceiptForKeys && Array.isArray(c.failReceiptForKeys) && c.failReceiptForKeys.includes(idempotencyKey)) return true;
  return false;
}

function newReservationId() {
  return 'RES-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// ------- Reservation flow -------
function publicView(r) {
  return {
    reservationId: r.id,
    stationId: r.stationId,
    stationName: stationById(r.stationId)?.name || r.stationId,
    status: r.status,                 // ACCEPTED | REJECTED
    reason: r.reason || null,         // STATION_SUSPENDED | NO_SEATS | null
    receipt: r.receipt,               // object or null
    receiptSaveFailed: !!r.receiptSaveFailed,
  };
}

function confirmReservation({ stationId, passengerRef, partySize, idempotencyKey }) {
  passengerRef = String(passengerRef || '').trim().slice(0, 40) || '匿名乘客';
  partySize = Number.isInteger(partySize) && partySize > 0 ? Math.min(partySize, 6) : 1;

  // Idempotency: repeat confirmation with the same key must not make a 2nd reservation.
  if (idempotencyKey && idem.has(idempotencyKey)) {
    return { ok: true, duplicate: true, reservation: publicView(reservations.get(idem.get(idempotencyKey))) };
  }

  const st = stationById(stationId);
  if (!st) return { ok: false, error: 'UNKNOWN_STATION' };

  const base = {
    id: newReservationId(),
    seq: ++seq,
    stationId,
    passengerRef,
    partySize,
    createdAt: new Date().toISOString(),
  };

  let r;
  if (st.status === 'SUSPENDED') {
    // Failure class 1: reservation refused at a suspended station (not accepted).
    r = { ...base, status: 'REJECTED', reason: 'STATION_SUSPENDED', receipt: null, receiptSaveFailed: false };
  } else if (remainingSeats(stationId) < partySize) {
    r = { ...base, status: 'REJECTED', reason: 'NO_SEATS', receipt: null, receiptSaveFailed: false };
  } else {
    // Accepted reservation; attempt to persist the passenger receipt locally.
    r = { ...base, status: 'ACCEPTED', reason: null, receipt: null, receiptSaveFailed: false, reissued: false };
    if (receiptFaultRequested(passengerRef, idempotencyKey)) {
      // Failure class 2: receipt save fails after confirmation (accepted, receipt lost).
      r.receiptSaveFailed = true;
      r.receipt = null;
    } else {
      r.receipt = makeReceipt(r, 'ORIGINAL');
    }
  }

  reservations.set(r.id, r);
  if (idempotencyKey) idem.set(idempotencyKey, r.id);
  return { ok: true, duplicate: false, reservation: publicView(r) };
}

function getReservation(id) {
  return reservations.get(id) || null;
}

// ------- Fault ingestion (dedupe by eventId) -------
function ingestFault(rec) {
  if (!rec || typeof rec.eventId !== 'string' || typeof rec.kind !== 'string') {
    return { accepted: false, reason: 'MALFORMED' };
  }
  if (seenEvents.has(rec.eventId)) {
    return { accepted: false, duplicate: true };
  }
  const clean = {
    eventId: rec.eventId,
    kind: rec.kind,
    reservationId: String(rec.reservationId || ''),
    stationId: String(rec.stationId || ''),
    artifact: {
      asset: String(rec.artifact?.asset || ''),
      line: Number(rec.artifact?.line || 0),
      column: Number(rec.artifact?.column || rec.artifact?.col || 0),
      buildId: String(rec.artifact?.buildId || ''),
    },
    reportedAt: new Date().toISOString(),
  };
  seenEvents.add(clean.eventId);
  faultRecords.push(clean);
  fs.appendFileSync(FAULT_LOG, JSON.stringify(clean) + '\n');
  return { accepted: true, duplicate: false };
}

function faultList() {
  return faultRecords.slice();
}

// ------- Handoff receipt (internal, minimal) -------
function issueHandoff(reservationId) {
  const r = reservations.get(reservationId);
  if (!r) return { ok: false, reason: 'NOT_FOUND' };
  if (r.status !== 'ACCEPTED') return { ok: false, reason: 'NOT_ACCEPTED' };
  if (!r.receiptSaveFailed || r.receipt) return { ok: false, reason: 'NOT_PENDING' };
  const nonce = crypto.randomBytes(9).toString('base64url');
  nonces.set(nonce, { reservationId, used: false });
  // Minimal material: only what continuation + locating need.
  const token = signPayload({ v: 1, r: reservationId, s: r.stationId, n: nonce });
  return { ok: true, token, reservationId, stationId: r.stationId };
}

// ------- Pending continuation list -------
function pendingContinuation() {
  return [...reservations.values()]
    .filter((r) => r.status === 'ACCEPTED' && r.receiptSaveFailed && !r.reissued && !r.receipt)
    .map((r) => ({
      reservationId: r.id,
      stationId: r.stationId,
      stationName: stationById(r.stationId)?.name || r.stationId,
      passengerRef: r.passengerRef,
      partySize: r.partySize,
      createdAt: r.createdAt,
    }));
}

// ------- Successor continuation (atomic, once only) -------
// Critical section is synchronous (no await between check and commit), so two
// concurrent HTTP requests cannot both commit on Node's single event loop.
//
// `station` is the successor's stated shift station. A mismatch (vs the
// handoff's encoded station and the reservation's station) refuses continuation.
function reissueOnce({ payload, station }) {
  const non = nonces.get(payload.n);
  if (!non) return { ok: false, reason: 'UNKNOWN_HANDOFF' };
  if (non.reservationId !== payload.r) return { ok: false, reason: 'HANDOFF_MISMATCH' };
  const r = reservations.get(payload.r);
  if (!r) return { ok: false, reason: 'NOT_FOUND' };
  if (non.used) return { ok: false, reason: 'HANDOFF_ALREADY_USED' };
  if (station && station !== r.stationId) return { ok: false, reason: 'STATION_MISMATCH' };
  if (payload.s !== r.stationId) return { ok: false, reason: 'STATION_MISMATCH' };
  if (r.status !== 'ACCEPTED') return { ok: false, reason: 'NOT_ACCEPTED' };
  if (r.receipt) return { ok: false, reason: 'ALREADY_REISSUED' }; // only once
  // Commit atomically.
  non.used = true;
  r.receipt = makeReceipt(r, 'REISSUED');
  r.reissued = true;
  r.receiptSaveFailed = false;
  return {
    ok: true,
    receipt: r.receipt,
    reservation: {
      reservationId: r.id, stationId: r.stationId,
      stationName: stationById(r.stationId)?.name || r.stationId,
      status: r.status, partySize: r.partySize, passengerRef: r.passengerRef,
      alreadyReissued: true, handoffUsed: true,
    },
  };
}

function verifyHandoffRecord(payload, station) {
  const non = nonces.get(payload.n);
  if (!non || non.reservationId !== payload.r) return { ok: false, reason: 'UNKNOWN_HANDOFF' };
  const r = reservations.get(payload.r);
  if (!r) return { ok: false, reason: 'NOT_FOUND' };
  if (station && station !== r.stationId) return { ok: false, reason: 'STATION_MISMATCH' };
  if (payload.s !== r.stationId) return { ok: false, reason: 'STATION_MISMATCH' };
  if (r.status !== 'ACCEPTED') return { ok: false, reason: 'NOT_ACCEPTED' };
  return {
    ok: true,
    reservation: {
      reservationId: r.id,
      stationId: r.stationId,
      stationName: stationById(r.stationId)?.name || r.stationId,
      status: r.status,
      partySize: r.partySize,
      passengerRef: r.passengerRef,
      alreadyReissued: !!r.reissued,
      handoffUsed: non.used,
    },
  };
}

function resetAll() {
  reservations.clear();
  idem.clear();
  seenEvents.clear();
  faultRecords.length = 0;
  nonces.clear();
  seq = 0;
  fs.writeFileSync(FAULT_LOG, '');
}

// ------- Seeding helpers (internal, for verification batches) -------
function createRaw({ stationId, passengerRef, partySize, status, reason, withReceipt, receiptSaveFailed }) {
  const base = {
    id: newReservationId(),
    seq: ++seq,
    stationId,
    passengerRef: String(passengerRef || '匿名乘客').slice(0, 40),
    partySize: Number.isInteger(partySize) ? partySize : 1,
    createdAt: new Date().toISOString(),
    status,
    reason: reason || null,
    receipt: null,
    receiptSaveFailed: !!receiptSaveFailed,
    reissued: false,
  };
  if (withReceipt) base.receipt = makeReceipt(base, 'ORIGINAL');
  reservations.set(base.id, base);
  return base;
}

function seedAcceptedWithReceipt({ stationId, passengerRef, partySize }) {
  return createRaw({ stationId, passengerRef, partySize, status: 'ACCEPTED', withReceipt: true });
}

function seedPendingNoReceipt({ stationId, passengerRef, partySize }) {
  return createRaw({ stationId, passengerRef, partySize, status: 'ACCEPTED', receiptSaveFailed: true });
}

function seedRejected({ stationId, passengerRef, partySize, reason }) {
  return createRaw({ stationId, passengerRef, partySize, status: 'REJECTED', reason: reason || 'STATION_SUSPENDED' });
}

function getFault(eventId) {
  return faultRecords.find((f) => f.eventId === eventId) || null;
}

function patchFaultArtifact(eventId, patch) {
  const f = getFault(eventId);
  if (!f) return { ok: false, reason: 'NOT_FOUND' };
  f.artifact = { ...f.artifact, ...(patch || {}) };
  return { ok: true, artifact: f.artifact };
}

function injectFault(rec) {
  return ingestFault(rec);
}

export {
  STATIONS, stationById, stationList, remainingSeats,
  confirmReservation, getReservation, publicView,
  ingestFault, injectFault, faultList, pendingContinuation,
  issueHandoff, reissueOnce, verifyHandoffRecord, resetAll,
  seedAcceptedWithReceipt, seedPendingNoReceipt, seedRejected,
  getFault, patchFaultArtifact,
  FAULT_LOG,
};
