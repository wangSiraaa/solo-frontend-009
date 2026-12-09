import crypto from 'node:crypto';

// Internal, local-only secret used to make handoff receipts tamper-evident.
// It lives only in the internal deployment; it is never sent to passengers.
const SECRET = process.env.HANDOFF_SECRET || 'welfare-shuttle-internal-handoff-v1';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function signPayload(obj) {
  const payload = b64url(JSON.stringify(obj));
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest().subarray(0, 12);
  return payload + '.' + b64url(sig);
}

// Returns { ok:true, payload } or { ok:false, reason }.
// Payload shape: { v, r (reservationId), s (stationId), n (nonce) }
// Only what is needed to continue the handoff and locate the reservation.
function verifySignature(token) {
  if (typeof token !== 'string') return { ok: false, reason: 'MALFORMED' };
  const dot = token.lastIndexOf('.');
  if (dot < 1) return { ok: false, reason: 'MALFORMED' };
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  let expected;
  try {
    expected = b64url(
      crypto.createHmac('sha256', SECRET).update(payload).digest().subarray(0, 12)
    );
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'TAMPERED' };
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'MALFORMED' };
  }
  if (!obj || obj.v !== 1 || typeof obj.r !== 'string' || typeof obj.s !== 'string' || typeof obj.n !== 'string') {
    return { ok: false, reason: 'MALFORMED' };
  }
  return { ok: true, payload: obj };
}

function newNonce() {
  return b64url(crypto.randomBytes(9)); // 12 chars, one-time use
}

export { signPayload, verifySignature, newNonce };
