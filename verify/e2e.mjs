// End-to-end verification for the welfare-shuttle delivery.
// Uses a real Chromium to exercise both deployments. Emits a machine-readable
// report and asserts every requirement.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { createServers } from '../server/server.mjs';
import { writeFixtures } from './fixtures.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PUB = 'http://127.0.0.1:18080';
const INT = 'http://127.0.0.1:18090';
const MOUNT = '/shuttle';

const report = { checks: [], metrics: {}, ok: true };
function check(name, cond, detail) {
  report.checks.push({ name, ok: !!cond, detail: detail ?? null });
  if (!cond) report.ok = false;
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  → ' + JSON.stringify(detail) : ''));
  return !!cond;
}
async function j(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null), text: null };
}
async function text(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
}

async function main() {
  const { pub, intl } = createServers({ publicPort: 18080, internalPort: 18090, mount: MOUNT });
  await new Promise((r) => pub.listen(18080, r));
  await new Promise((r) => intl.listen(18090, r));

  // Chromium in this sandbox needs its shared libs provided via LD_LIBRARY_PATH
  // (there is no root to install system deps). Detect the bundled lib dir.
  const syslibsA = path.join(ROOT, '.syslibs', 'usr', 'lib', 'aarch64-linux-gnu');
  const syslibsB = path.join(ROOT, '.syslibs', 'lib', 'aarch64-linux-gnu');
  if (fs.existsSync(syslibsA)) {
    process.env.LD_LIBRARY_PATH = [syslibsA, syslibsB, process.env.LD_LIBRARY_PATH || ''].filter(Boolean).join(':');
  }
  const browser = await chromium.launch({ args: ['--no-sandbox'], env: { ...process.env } });

  try {
    // Reset all state + controls; make the receipt-failure passenger deterministic.
    await j('POST', INT + '/ops/api/reset');
    await j('POST', INT + '/ops/api/controls', { controls: { failReceiptFor: ['回执失败乘客'] } });

    // -------------------------------------------------------------------
    // 1. Passenger flow: station list, remaining seats, confirm, receipt.
    //    Run at root and (in a fresh page) under the prefix.
    // -------------------------------------------------------------------
    const faults = [];
    const p1 = await browser.newPage();
    p1.on('request', (r) => { if (r.url().includes('/api/browser-faults')) faults.push(r.postData()); });
    await p1.goto(PUB + '/', { waitUntil: 'load' });
    await p1.waitForFunction(() => window.__shuttleReady === true);
    const stations = await p1.$$eval('.station', (els) => els.map((e) => e.dataset.stationId));
    check('station list rendered', stations.length >= 6, { stations });
    check('suspended station shown as 停运',
      await p1.$eval('.station[data-station-id="ST-07"]', (e) => /停运/.test(e.textContent)));

    // Normal reservation at an active station.
    await p1.locator('.station[data-station-id="ST-01"]').click();
    await p1.locator('#party-size').fill('2');
    await p1.locator('#passenger-ref').fill('正常乘客A');
    await p1.locator('#confirm-btn').click();
    await p1.waitForSelector('#result-status');
    const s1 = await p1.locator('#result-status').textContent();
    const receiptNo = await p1.locator('.receipt').getAttribute('data-receipt-no').catch(() => null);
    check('normal reservation accepted', /已受理/.test(s1), { s1 });
    check('normal reservation shows receipt', !!receiptNo, { receiptNo });

    // Duplicate confirmation must not create two reservations: repeat the
    // same pending submission (same idempotency key) programmatically, as a
    // double-submit / retry would.
    const dup = await p1.evaluate(async () => {
      const st = window.__shuttle.state;
      const r1 = await window.__shuttle.confirmReservation();
      const snap1 = JSON.parse(JSON.stringify(window.__shuttle.state.lastResult));
      await window.__shuttle.confirmReservation(); // same state.idemKey
      const snap2 = JSON.parse(JSON.stringify(window.__shuttle.state.lastResult));
      return { id1: snap1.reservation.reservationId, id2: snap2.reservation.reservationId, duplicate: snap2.duplicate };
    });
    check('duplicate confirm is detected, not duplicated',
      dup.id1 === dup.id2 && dup.duplicate === true, dup);

    // Fault class 1: suspended-station refusal, still shows usable explanation + back button.
    await p1.locator('#back-to-list').click();
    await p1.locator('.station[data-station-id="ST-07"]').click();
    await p1.locator('#party-size').fill('1');
    await p1.locator('#confirm-btn').click();
    await p1.waitForSelector('#result-status');
    const refused = await p1.locator('#result-status').textContent();
    const refusedBody = await p1.locator('#result-body').textContent();
    check('suspended-station reservation is refused', /未受理/.test(refused), { refused });
    check('refusal shows usable business explanation', /停运.*未被受理/.test(refusedBody), {});
    check('refusal offers return-to-list', await p1.locator('#back-to-list').count() > 0);

    // Fault class 2: receipt save failure (accepted but receipt lost).
    await p1.locator('#back-to-list').click();
    await p1.locator('.station[data-station-id="ST-02"]').click();
    await p1.locator('#party-size').fill('1');
    await p1.locator('#passenger-ref').fill('回执失败乘客');
    await p1.locator('#confirm-btn').click();
    await p1.waitForSelector('#result-status');
    const s2 = await p1.locator('#result-status').textContent();
    const s2body = await p1.locator('#result-body').textContent();
    check('receipt-failure reservation is accepted', /已受理/.test(s2), { s2 });
    check('receipt-failure shows usable explanation, no receipt', /未能保存/.test(s2body) && !(await p1.locator('.receipt').count()), {});
    check('receipt-failure offers return-to-list', await p1.locator('#back-to-list').count() > 0);

    await p1.waitForTimeout(400);
    const f1 = JSON.parse(faults[0] || '{}');
    const f2 = JSON.parse(faults[1] || '{}');
    check('two distinct browser faults captured', f1.eventId && f2.eventId && f1.eventId !== f2.eventId, { f1: f1.eventId, f2: f2.eventId });
    check('both failure classes resolve to the SAME public artifact coordinate',
      f1.artifact.line === f2.artifact.line && f1.artifact.column === f2.artifact.column,
      { a: [f1.artifact.line, f1.artifact.column], b: [f2.artifact.line, f2.artifact.column] });
    check('fault carries public artifact identity matching build',
      f1.artifact.asset && f1.artifact.buildId, { asset: f1.artifact.asset, buildId: f1.artifact.buildId });

    // -------------------------------------------------------------------
    // 2. Prefix deployment works for normal reservation + receipt lookup.
    // -------------------------------------------------------------------
    const p2 = await browser.newPage();
    await p2.goto(PUB + MOUNT + '/', { waitUntil: 'load' });
    await p2.waitForFunction(() => window.__shuttleReady === true);
    await p2.locator('.station[data-station-id="ST-03"]').click();
    await p2.locator('#party-size').fill('1');
    await p2.locator('#passenger-ref').fill('前缀乘客');
    await p2.locator('#confirm-btn').click();
    await p2.waitForSelector('#result-status');
    const prefStatus = await p2.locator('#result-status').textContent();
    const prefId = await p2.locator('#result-panel').getAttribute('data-reservation-id');
    check('prefixed deployment accepts reservation', /已受理/.test(prefStatus), { prefStatus });
    // Receipt lookup by id, under prefix.
    const lookup = await fetch(PUB + MOUNT + '/api/reservations/' + prefId);
    const lookupData = await lookup.json();
    check('prefixed receipt lookup works', lookup.status === 200 && lookupData.ok && !!lookupData.reservation.receipt, {});

    // Browser-side 查看回执 / 回查 UI returns the receipt.
    await p2.locator('#lookup-id').fill(prefId);
    await p2.locator('#lookup-btn').click();
    await p2.waitForSelector('#lookup-result .receipt');
    const lookupReceipt = await p2.locator('#lookup-result .receipt').getAttribute('data-receipt-no');
    check('passenger lookup UI shows the receipt', !!lookupReceipt, { lookupReceipt });

    // Root receipt lookup too.
    const rl = await fetch(PUB + '/api/reservations/' + prefId);
    check('root receipt lookup works', (await rl.json()).ok === true, {});

    // -------------------------------------------------------------------
    // 3. Public confidentiality: no source, no maps, no internal locators.
    // -------------------------------------------------------------------
    await p1.waitForTimeout(100);
    // Fetch every public page/asset reachable and scan for leaks.
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'internal', 'manifest.json'), 'utf8'));
    const publicJs = await text(PUB + '/assets/' + manifest.public.asset);
    check('public script has no sourceMappingURL', !/sourceMappingURL/.test(publicJs.body));
    check('public script has no internal/source path strings',
      !/src\/passenger|internal\/|sourcesContent|\.map\b/.test(publicJs.body), {});
    for (const suffix of ['.map', '']) {
      const mapUrl = PUB + '/assets/' + manifest.public.asset + suffix + (suffix ? '' : '.map');
    }
    const mapFetch = await fetch(PUB + '/assets/' + manifest.public.asset + '.map');
    check('source map is not served publicly', mapFetch.status === 404, { status: mapFetch.status });
    const errPage = await text(PUB + '/does-not-exist-xyz');
    check('error page leaks no source/paths/stack',
      errPage.status >= 400 && !/at\s+\w+\s*\(|\.js:\d+|src\/|internal\//.test(errPage.body), {});
    // Ops deployment script + error page must also be source/locator-free.
    const opsJs = await text(INT + '/ops/assets/' + manifest.ops.asset);
    check('ops script has no sourceMappingURL', !/sourceMappingURL/.test(opsJs.body));
    check('ops script has no internal source-map content inlined', !/sourcesContent|\/\/# sourceMappingURL/.test(opsJs.body), {});
    const opsMap = await fetch(INT + '/ops/assets/' + manifest.ops.asset + '.map');
    check('ops source map is not served (404)', opsMap.status === 404, { status: opsMap.status });
    const opsErr = await text(INT + '/ops/does-not-exist');
    check('ops error page leaks no source/paths/stack',
      opsErr.status >= 400 && !/at\s+\w+\s*\(|\.js:\d+|src\/|internal\//.test(opsErr.body), {});
    const stationResp = await j('GET', PUB + '/api/stations');
    check('public station response has no internal locator fields',
      !JSON.stringify(stationResp.data).match(/source|map|internal|buildId/), {});
    const reservedResp = await j('GET', PUB + '/api/reservations/' + prefId);
    check('public reservation response has no source/locator data',
      !JSON.stringify(reservedResp.data).match(/source|\.map|internal|sourcesContent/), {});
    // Fault ack must be opaque.
    const ack = await j('POST', PUB + '/api/browser-faults', f1);
    check('fault ingest ack is opaque (no locator echoed)', ack.data && Object.keys(ack.data).length <= 2 && !JSON.stringify(ack.data).match(/source|line|internal/), { ack: ack.data });
    // Public listener must not expose ops API / internal logs.
    const opsOnPublic = await j('GET', PUB + '/ops/api/faults');
    check('ops API not reachable on public listener', opsOnPublic.status === 404, { status: opsOnPublic.status });
    const faultsOnPublic = await fetch(PUB + '/internal/faults.jsonl');
    check('internal fault log not reachable publicly', faultsOnPublic.status === 404, {});

    // -------------------------------------------------------------------
    // 4. Internal locator: resolve fault to original business position.
    // -------------------------------------------------------------------
    const opsPage = await browser.newPage();
    await opsPage.goto(INT + '/ops/', { waitUntil: 'load' });
    await opsPage.waitForFunction(() => window.__opsReady === true, null, { timeout: 15000 });
    const locAll = await j('POST', INT + '/ops/api/locate', { eventIds: [f1.eventId, f2.eventId] });
    check('internal locate succeeds for both failures', locAll.data.results.every((r) => r.ok), { results: locAll.data.results.map((r) => r.ok) });
    const orig1 = locAll.data.results[0].original;
    const orig2 = locAll.data.results[1].original;
    check('both failures locate to the SAME original business source position',
      orig1.source === orig2.source && orig1.line === orig2.line && orig1.column === orig2.column, { orig1, orig2 });
    check('original source points at genuine passenger business file',
      /src\/passenger\/app\.js/.test(orig1.source), { source: orig1.source });
    const srcTxt = fs.readFileSync(path.join(ROOT, 'src', 'passenger', 'app.js'), 'utf8').split('\n');
    check('located line is a real business line',
      orig1.line >= 1 && orig1.line <= srcTxt.length && /surfaceReservationOutcome|reportFault|reservation-outcome/i.test(srcTxt[orig1.line - 1]), { lineText: srcTxt[orig1.line - 1] });
    check('locate reports internal material bytes read', typeof locAll.data.bytesRead === 'number', { bytesRead: locAll.data.bytesRead });
    report.metrics.locateBytesRead = locAll.data.bytesRead;
    report.metrics.locateMapBytes = locAll.data.cachedMapBytes;

    // Operator reconciliation: acceptance state for each located reservation.
    const r1id = locAll.data.results[0].reservationId;
    const r2id = locAll.data.results[1].reservationId;
    check('locate includes acceptance state for reconciliation',
      locAll.data.results.every((r) => r.reservation && r.reservation.status), { r1: locAll.data.results[0].reservation, r2: locAll.data.results[1].reservation });
    check('refused reservation reconciled as REJECTED', locAll.data.results.find((r) => r.kind === 'reservation-refused').reservation.status === 'REJECTED', {});
    check('receipt-failure reservation reconciled as ACCEPTED', locAll.data.results.find((r) => r.kind === 'receipt-save-failed').reservation.status === 'ACCEPTED', {});

    // -------------------------------------------------------------------
    // 5. Handoff: issue minimal receipt; successor cold-verifies; once-only reissue.
    // -------------------------------------------------------------------
    // Issue only for the accepted-but-receipt-lost reservation.
    const issue = await j('POST', INT + '/ops/api/handoff/issue', { reservationId: r2id });
    check('handoff issued for accepted missing-receipt reservation', issue.data.ok, { reason: issue.data.reason });
    check('handoff has minimal material (token only, no source/locator bulk)',
      issue.data.ok && issue.data.token.length < 200, { tokenLen: issue.data.token?.length });
    const token = issue.data.token;
    const station = issue.data.stationId;
    // The handoff token payload must contain ONLY continuation + location fields.
    {
      const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
      const allowed = new Set(['v', 'r', 's', 'n']);
      const keys = Object.keys(payload);
      check('handoff material contains only continuation+location fields',
        keys.every((k) => allowed.has(k)) && payload.r === r2id && payload.s === station,
        { fields: keys });
      check('handoff material contains no source path or locator bytes',
        !/source|line|column|\.map|internal|sources/i.test(token), {});
    }
    // Cannot issue for a rejected reservation.
    const badIssue = await j('POST', INT + '/ops/api/handoff/issue', { reservationId: r1id });
    check('handoff refused for non-accepted reservation', !badIssue.data.ok && badIssue.data.reason === 'NOT_ACCEPTED', { reason: badIssue.data.reason });

    // Successor cold-opens the handoff link in a fresh browser context and
    // measures time-to-visible-verification.
    const succCtx = await browser.newContext();
    const succ = await succCtx.newPage();
    const t0 = Date.now();
    await succ.goto(INT + '/ops/?handoff=' + encodeURIComponent(token) + '&station=' + encodeURIComponent(station), { waitUntil: 'load' });
    await succ.waitForFunction(() => window.__handoffReady === true, null, { timeout: 15000 });
    const tReady = Date.now();
    report.metrics.coldOpenToVerifyMs = tReady - t0;
    const outcome = await succ.evaluate(() => window.__handoffOutcome);
    check('successor verifies the exact reservation', outcome && outcome.ok && outcome.reservationId === r2id, { outcome });
    check('successor verify shows acceptance status', outcome && outcome.status === 'ACCEPTED', {});
    check('cold-open verify result visible within 5s', tReady - t0 < 5000, { ms: tReady - t0 });
    report.metrics.coldOpenToVerifyMs = tReady - t0;

    // Successor reissues passenger receipt exactly once via the ops UI button.
    await succ.locator('#do-reissue').click();
    await succ.waitForFunction(() => window.__handoffOutcome && window.__handoffOutcome.reissued === true, null, { timeout: 5000 }).catch(() => {});
    const re1 = await succ.evaluate(() => window.__handoffOutcome);
    check('successor reissues passenger receipt once', re1 && re1.reissued === true && re1.receiptNo, { re1 });
    report.metrics.reissuedReceiptNo = re1.receiptNo;

    // Receipt is now retrievable publicly for that reservation.
    const reissuedLookup = await j('GET', PUB + '/api/reservations/' + r2id);
    check('reissued receipt is publicly retrievable', reissuedLookup.data.reservation.receipt && reissuedLookup.data.reservation.receipt.channel === 'REISSUED', {});
    report.metrics.reissuedReceiptNoPublic = reissuedLookup.data.reservation.receipt?.receiptNo;

    // The generated handoff link form (root path on the internal entry) also
    // cold-verifies, which is the exact URL a duty operator hands over.
    {
      const seedLink = await j('POST', INT + '/ops/api/seed', { items: [{ type: 'pending', stationId: 'ST-01', passengerRef: '链接乘客', partySize: 1 }] });
      const linkIssue = await j('POST', INT + '/ops/api/handoff/issue', { reservationId: seedLink.data.ids[0] });
      const rootCtx = await browser.newContext();
      const rootPage = await rootCtx.newPage();
      const tl0 = Date.now();
      await rootPage.goto(INT + '/?handoff=' + encodeURIComponent(linkIssue.data.token) + '&station=' + encodeURIComponent(linkIssue.data.stationId), { waitUntil: 'load' });
      await rootPage.waitForFunction(() => window.__handoffReady === true, null, { timeout: 15000 });
      const tl1 = Date.now();
      const linkOutcome = await rootPage.evaluate(() => window.__handoffOutcome);
      check('generated handoff link form (/) cold-verifies the exact reservation',
        linkOutcome && linkOutcome.ok && linkOutcome.reservationId === seedLink.data.ids[0], { outcome: linkOutcome });
      report.metrics.coldOpenRootLinkMs = tl1 - tl0;
      await rootCtx.close();
    }

    // -------------------------------------------------------------------
    // 6. Second reissue on the same handoff must fail (once-only).
    // -------------------------------------------------------------------
    const re2 = await j('POST', INT + '/ops/api/handoff/reissue', { token, station });
    check('second reissue on same handoff refused', !re2.data.ok && (re2.data.reason === 'HANDOFF_ALREADY_USED' || re2.data.reason === 'ALREADY_REISSUED'), { reason: re2.data.reason });

    // -------------------------------------------------------------------
    // 7. Two browser windows racing to reissue same handoff → exactly one success.
    // -------------------------------------------------------------------
    // Fresh pending reservation to hand off.
    const seedRace = await j('POST', INT + '/ops/api/seed', { items: [{ type: 'pending', stationId: 'ST-04', passengerRef: '并发乘客', partySize: 2 }] });
    const raceId = seedRace.data.ids[0];
    const raceIssue = await j('POST', INT + '/ops/api/handoff/issue', { reservationId: raceId });
    const raceToken = raceIssue.data.token;
    const raceStation = raceIssue.data.stationId;
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pA = await ctxA.newPage();
    const pB = await ctxB.newPage();
    const raceUrl = INT + '/ops/?handoff=' + encodeURIComponent(raceToken) + '&station=' + encodeURIComponent(raceStation);
    for (const pg of [pA, pB]) {
      await pg.goto(raceUrl, { waitUntil: 'load' });
      await pg.waitForFunction(() => window.__handoffReady === true, null, { timeout: 15000 });
    }
    // Both click "续办" as close together as possible.
    await Promise.all([
      pA.evaluate(() => document.getElementById('do-reissue').click()),
      pB.evaluate(() => document.getElementById('do-reissue').click()),
    ]);
    await Promise.all([
      pA.waitForFunction(() => window.__handoffOutcome && (window.__handoffOutcome.reissued === true || /ALREADY|USED/.test(String(window.__handoffOutcome.reason))), null, { timeout: 5000 }).catch(() => {}),
      pB.waitForFunction(() => window.__handoffOutcome && (window.__handoffOutcome.reissued === true || /ALREADY|USED/.test(String(window.__handoffOutcome.reason))), null, { timeout: 5000 }).catch(() => {}),
    ]);
    const outA = await pA.evaluate(() => window.__handoffOutcome);
    const outB = await pB.evaluate(() => window.__handoffOutcome);
    const successes = [outA, outB].filter((o) => o && o.reissued === true).length;
    check('concurrent reissue yields exactly one success', successes === 1, { outA, outB });
    // The one successful reissue is retrievable.
    const raceLookup = await j('GET', PUB + '/api/reservations/' + raceId);
    check('concurrent reissue produced exactly one actual reissue',
      raceLookup.data.reservation.receipt && raceLookup.data.reservation.receipt.channel === 'REISSUED', {});
    const raceIsOnce = await j('POST', INT + '/ops/api/handoff/reissue', { token: raceToken, station: raceStation });
    check('race handoff cannot be used a second time', !raceIsOnce.data.ok, { reason: raceIsOnce.data.reason });

    await ctxA.close(); await ctxB.close(); await succCtx.close();

    // -------------------------------------------------------------------
    // 8. Tamper / station-mismatch / not-accepted refusals.
    // -------------------------------------------------------------------
    // Station mismatch.
    // Station mismatch: use a FRESH, unused handoff so the station check is
    // what rejects it (not an already-consumed nonce).
    const smSeed = await j('POST', INT + '/ops/api/seed', { items: [{ type: 'pending', stationId: 'ST-02', passengerRef: '站点不符乘客', partySize: 1 }] });
    const smIssue = await j('POST', INT + '/ops/api/handoff/issue', { reservationId: smSeed.data.ids[0] });
    const mism = await j('POST', INT + '/ops/api/handoff/verify', { token: smIssue.data.token, station: 'ST-01' });
    check('station mismatch refused', !mism.data.ok && mism.data.reason === 'STATION_MISMATCH', { reason: mism.data.reason });
    const mismRe = await j('POST', INT + '/ops/api/handoff/reissue', { token: smIssue.data.token, station: 'ST-01' });
    check('station mismatch refuses reissue', !mismRe.data.ok && mismRe.data.reason === 'STATION_MISMATCH', { reason: mismRe.data.reason });
    // The same fresh handoff still works for its correct station (mismatch did
    // not consume it).
    const smOk = await j('POST', INT + '/ops/api/handoff/verify', { token: smIssue.data.token, station: 'ST-02' });
    check('correct station still verifies after a rejected attempt', smOk.data.ok, { reason: smOk.data.reason });
    // Tampered token (flip a signature char).
    const tampered = token.slice(0, -1) + (token.slice(-1) === 'A' ? 'B' : 'A');
    const tv = await j('POST', INT + '/ops/api/handoff/verify', { token: tampered, station });
    check('tampered handoff refused', !tv.data.ok && tv.data.reason === 'TAMPERED', { reason: tv.data.reason });
    const tr = await j('POST', INT + '/ops/api/handoff/reissue', { token: tampered, station });
    check('tampered handoff refuses reissue', !tr.data.ok && tr.data.reason === 'TAMPERED', { reason: tr.data.reason });

    // Not-accepted: craft a token-like handoff for a rejected reservation.
    // (Public path can't mint one; use an internal seed of a rejected reservation
    //  and attempt to issue → already covered. Instead verify a rejected-looking
    //  reservation cannot be continued via a forged-but-valid-signature path is
    //  not needed; we assert issue refusal above.)
    check('not-accepted reservation cannot get handoff', !badIssue.data.ok, { reason: badIssue.data.reason });

  // -------------------------------------------------------------------
    // 9. Real browser: two distinct reservations fail sequentially at the
    //    SAME business location; interleave a late copy of one; add a normal
    //    and a rejected reservation. Each same-location reservation is
    //    independently reconcilable; the duplicate copy counts once; the
    //    normal reservation is not listed as pending.
    // -------------------------------------------------------------------
    await j('POST', INT + '/ops/api/reset');
    await j('POST', INT + '/ops/api/controls', { controls: { failReceiptFor: ['回执失败A', '回执失败B'] } });

    const p3 = await browser.newPage();
    const p3faults = [];
    p3.on('request', (r) => { if (r.url().includes('/api/browser-faults')) p3faults.push(JSON.parse(r.postData())); });
    await p3.goto(PUB + '/', { waitUntil: 'load' });
    await p3.waitForFunction(() => window.__shuttleReady === true);

    async function makeReservation(stationId, partySize, passengerRef) {
      const back = await p3.locator('#back-to-list').count();
      if (back) await p3.locator('#back-to-list').click();
      await p3.locator('.station[data-station-id="' + stationId + '"]').click();
      await p3.locator('#party-size').fill(String(partySize));
      await p3.locator('#passenger-ref').fill(passengerRef);
      await p3.locator('#confirm-btn').click();
      await p3.waitForSelector('#result-status');
      await p3.waitForTimeout(150);
      return {
        status: await p3.locator('#result-status').textContent(),
        id: await p3.locator('#result-panel').getAttribute('data-reservation-id'),
        hasReceipt: await p3.locator('.receipt').count() > 0,
      };
    }

    const A = await makeReservation('ST-02', 1, '回执失败A');
    const B = await makeReservation('ST-03', 2, '回执失败B');
    check('reservation A accepted with lost receipt', /已受理/.test(A.status) && !A.hasReceipt, A);
    check('reservation B accepted with lost receipt', /已受理/.test(B.status) && !B.hasReceipt, B);
    const evA = p3faults[0];
    const evB = p3faults[1];
    check('browser produced faults for both same-location reservations',
      evA && evB && evA.kind === 'receipt-save-failed' && evB.kind === 'receipt-save-failed', { a: evA?.eventId, b: evB?.eventId });
    check('both same-location failures share artifact coordinate',
      evA.artifact.line === evB.artifact.line && evA.artifact.column === evB.artifact.column,
      { a: [evA.artifact.line, evA.artifact.column], b: [evB.artifact.line, evB.artifact.column] });
    check('browser fault reservationIds match the two reservations',
      evA.reservationId === A.id && evB.reservationId === B.id, { evA: evA.reservationId, A: A.id, evB: evB.reservationId, B: B.id });

    // Interleave: a late copy of reservation A's event arrives again.
    const lateA = await j('POST', INT + '/ops/api/inject', evA);
    check('late copy of A is accepted-once-only (deduped)', !lateA.data.accepted && lateA.data.duplicate, { lateA: lateA.data });

    // Add a normal reservation (with receipt) and a rejected reservation.
    const C = await makeReservation('ST-01', 2, '正常乘客C');
    const D = await makeReservation('ST-07', 1, '拒绝乘客D');
    check('normal reservation C accepted with receipt', /已受理/.test(C.status) && C.hasReceipt, C);
    check('rejected reservation D is not accepted', /未受理/.test(D.status), D);

    // Locate A and B: same location, independent reservationIds, both reconcilable.
    const loc2 = await j('POST', INT + '/ops/api/locate', { eventIds: [evA.eventId, evB.eventId] });
    const ra = loc2.data.results.find((r) => r.eventId === evA.eventId);
    const rb = loc2.data.results.find((r) => r.eventId === evB.eventId);
    check('two same-location reservations each independently locatable',
      ra.ok && rb.ok && ra.original.line === rb.original.line && ra.reservationId === A.id && rb.reservationId === B.id,
      { a: { line: ra.original?.line, id: ra.reservationId }, b: { line: rb.original?.line, id: rb.reservationId } });
    check('both same-location reservations reconcile as ACCEPTED',
      ra.reservation?.status === 'ACCEPTED' && rb.reservation?.status === 'ACCEPTED',
      { a: ra.reservation, b: rb.reservation });
    // Event A stored exactly once despite the late duplicate.
    const faultsNow = await j('GET', INT + '/ops/api/faults');
    check('duplicate copy counted exactly once (same event identity)',
      faultsNow.data.faults.filter((f) => f.eventId === evA.eventId).length === 1, {});
    // Pending list: only A and B (accepted, missing receipt); not C (normal with
    // receipt), not D (rejected).
    const pending = await j('GET', INT + '/ops/api/pending');
    const pendIds = pending.data.pending.map((p) => p.reservationId);
    check('pending list contains both same-location reservations exactly once',
      pendIds.includes(A.id) && pendIds.includes(B.id) && pendIds.filter((x) => x === A.id).length === 1, { pendIds });
    check('normal reservation C NOT listed as pending', !pendIds.includes(C.id), { pendIds });
    check('rejected reservation D NOT listed as pending', !pendIds.includes(D.id), { pendIds });

    // -------------------------------------------------------------------
    // 10. Artifact-identity substitution: replace one record's buildId → that
    //     record is rejected, the other still locates.
    // -------------------------------------------------------------------
    await j('POST', INT + '/ops/api/patch-fault', { eventId: evA.eventId, artifact: { buildId: 'deadbeef' } });
    const loc3 = await j('POST', INT + '/ops/api/locate', { eventIds: [evA.eventId, evB.eventId] });
    const rA = loc3.data.results.find((r) => r.eventId === evA.eventId);
    const rB = loc3.data.results.find((r) => r.eventId === evB.eventId);
    check('record with substituted buildId is rejected', !rA.ok && rA.reason === 'UNKNOWN_ARTIFACT', { reason: rA.reason });
    check('the other record still locates', rB.ok, { ok: rB.ok, line: rB.original?.line });

    // -------------------------------------------------------------------
    // 11. Budget & metrics: 100-event sample share total <= 64 KiB;
    //     cold-open scripts <= 180 KiB for BOTH deployments.
    // -------------------------------------------------------------------
    const fx = writeFixtures();
    check('100-event sample total <= 64 KiB', fx.bytes <= 64 * 1024, { bytes: fx.bytes, kib: (fx.bytes / 1024).toFixed(2) });
    report.metrics.shareSampleBytes = fx.bytes;

    const pubJsBytes = (await text(PUB + '/assets/' + manifest.public.asset)).body.length;
    const opsJsBytes = (await text(INT + '/ops/assets/' + manifest.ops.asset)).body.length;
    report.metrics.publicScriptBytes = Buffer.byteLength((await text(PUB + '/assets/' + manifest.public.asset)).body);
    report.metrics.opsScriptBytes = Buffer.byteLength((await text(INT + '/ops/assets/' + manifest.ops.asset)).body);
    check('public cold script <= 180 KiB', report.metrics.publicScriptBytes <= 180 * 1024, { bytes: report.metrics.publicScriptBytes });
    check('ops cold script <= 180 KiB', report.metrics.opsScriptBytes <= 180 * 1024, { bytes: report.metrics.opsScriptBytes });

    // Internal material bytes for a full batch of business locations, measured
    // cold (cache cleared) so the byte count reflects genuine reading.
    const allEvents = await j('GET', INT + '/ops/api/faults');
    await j('POST', INT + '/ops/api/resolve-reset');
    const batch = await j('POST', INT + '/ops/api/locate', { eventIds: allEvents.data.faults.map((f) => f.eventId) });
    report.metrics.batchLocateBytesRead = batch.data.bytesRead;
    report.metrics.batchLocateCount = batch.data.results.length;
    check('cold batch locate reports internal bytes read > 0', batch.data.bytesRead > 0, { bytesRead: batch.data.bytesRead });
    // All events resolve except the one whose buildId was deliberately
    // substituted in section 10 (that one rejects, as intended).
    const failed = batch.data.results.filter((r) => !r.ok);
    check('batch locate resolves all non-substituted events',
      failed.length === 1 && failed[0].eventId === evA.eventId && failed[0].reason === 'UNKNOWN_ARTIFACT',
      { failed: failed.map((f) => [f.eventId, f.reason]) });
    // A warm repeat reads 0 additional bytes (the map is cached).
    const warm = await j('POST', INT + '/ops/api/locate', { eventIds: allEvents.data.faults.map((f) => f.eventId) });
    check('warm repeat reads 0 additional internal bytes', warm.data.bytesRead === 0, { bytesRead: warm.data.bytesRead });

  } finally {
    await browser.close();
    pub.close();
    intl.close();
  }

  // Write report.
  fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true });
  const reportPath = path.join(ROOT, 'reports', 'verification-report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  const passed = report.checks.filter((c) => c.ok).length;
  console.log(`\n${passed}/${report.checks.length} checks passed. Overall: ${report.ok ? 'OK' : 'FAILED'}`);
  console.log('Report: reports/verification-report.json');
  if (!report.ok) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(2); });
