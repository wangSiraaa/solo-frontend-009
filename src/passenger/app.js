// Passenger reservation board.
// Business logic lives at stable, source-mapped positions so an internal
// operator can map a real browser failure artifact back to the originating
// business location and reconcile the reservation. No raw source is exposed.
import { BASE, jget, jpost } from './api.js';

const state = { stations: [], selected: null, partySize: 1, passengerRef: '', idemKey: '', lastResult: null };

function el(id) { return document.getElementById(id); }
function uid(p) { return p + Math.random().toString(36).slice(2, 10); }

function renderStations() {
  const list = el('station-list');
  if (!list) return;
  list.innerHTML = '';
  for (const s of state.stations) {
    const li = document.createElement('button');
    li.type = 'button';
    li.className = 'station' + (s.status === 'ACTIVE' ? '' : ' suspended');
    li.dataset.stationId = s.id;
    li.innerHTML =
      '<span class="station-name">' + s.name + ' <small>' + s.id + '</small></span>' +
      '<span class="station-meta">' + (s.status === 'ACTIVE' ? '余位 ' + s.remaining : '<b class="outage">停运</b>') + '</span>';
    li.addEventListener('click', () => selectStation(s));
    list.appendChild(li);
  }
}

function selectStation(s) {
  state.selected = s;
  state.idemKey = uid('idem-');
  el('seat-panel').hidden = false;
  el('result-panel').hidden = true;
  el('station-title').textContent = s.name;
  el('station-sub').textContent = s.id;
  el('remaining').textContent = s.status === 'ACTIVE' ? '余位 ' + s.remaining : '本班次停运，暂不接单';
  el('party-size').value = state.partySize;
  el('passenger-ref').value = state.passengerRef;
}

async function loadStations() {
  try {
    const data = await jget('/api/stations');
    state.stations = data.stations;
    renderStations();
  } catch (e) {
    showNotice('站点列表暂时无法加载，请稍后再试。', 'error');
  }
}

async function confirmReservation() {
  if (!state.selected) return;
  const partySize = Number(el('party-size').value) || 1;
  const passengerRef = String(el('passenger-ref').value || '').trim();
  state.partySize = partySize;
  state.passengerRef = passengerRef;
  if (!state.idemKey) state.idemKey = uid('idem-');

  setBusy(true);
  try {
    const data = await jpost('/api/reservations', {
      stationId: state.selected.id, passengerRef, partySize, idempotencyKey: state.idemKey,
    });
    state.lastResult = data;
    renderResult(data.reservation, data.duplicate);
    surfaceReservationOutcome(data.reservation);
    return data;
  } catch (e) {
    showNotice('预约确认暂时未完成，请稍后在“我的预约”中回查。', 'error');
    surfaceReservationOutcome({ reservationId: '', stationId: state.selected ? state.selected.id : '', status: 'ERROR', reason: 'NETWORK', receiptSaveFailed: false });
    return null;
  } finally {
    setBusy(false);
  }
}

// Single business location where every non-happy reservation outcome is
// surfaced (suspended-station refusal, receipt-save failure, network error).
// Both failure classes therefore resolve to the same original source position.
function surfaceReservationOutcome(r) {
  const isFault = r.status !== 'ACCEPTED' || r.receiptSaveFailed;
  if (!isFault) return;
  const origin = new Error('reservation-outcome'); // captures the business position below
  reportFault(r.status === 'REJECTED' ? 'reservation-refused' : 'receipt-save-failed', r.reservationId, r.stationId, origin);
}

function renderResult(r, duplicate) {
  const panel = el('result-panel');
  panel.hidden = false;
  panel.dataset.reservationId = r.reservationId;
  panel.dataset.status = r.status;
  const statusEl = el('result-status');
  const bodyEl = el('result-body');

  if (r.status === 'REJECTED') {
    statusEl.textContent = '未受理';
    statusEl.className = 'status rejected';
    const why = r.reason === 'STATION_SUSPENDED'
      ? '该站点当前停运，本次预约未被受理，不占用余位。您可以返回站点列表选择其他站点。'
      : '该班次余位不足，本次预约未被受理。您可以减少人数或选择其他站点。';
    bodyEl.innerHTML = '<p class="explain">' + why + '</p>' +
      '<button type="button" class="back" id="back-to-list">返回站点列表</button>';
    bindBack();
    return;
  }

  statusEl.textContent = '已受理';
  statusEl.className = 'status accepted';
  let html = '';
  if (r.receipt) {
    html = '<div class="receipt" data-receipt-no="' + r.receipt.receiptNo + '">' +
      '<h3>预约回执</h3>' +
      '<div class="row"><span>回执号</span><b>' + r.receipt.receiptNo + '</b></div>' +
      '<div class="row"><span>预约编号</span><b>' + r.receipt.reservationId + '</b></div>' +
      '<div class="row"><span>站点</span><b>' + r.receipt.stationName + ' (' + r.receipt.stationId + ')</b></div>' +
      '<div class="row"><span>人数</span><b>' + r.receipt.partySize + '</b></div>' +
      '<div class="row"><span>乘客</span><b>' + r.receipt.passengerRef + '</b></div></div>';
  } else if (r.receiptSaveFailed) {
    html = '<p class="explain warn">预约已受理，但乘客回执暂时未能保存。请保留预约编号 <b>' +
      r.reservationId + '</b>，值班员可据此为您核对受理状态。</p>';
  }
  const dup = duplicate ? '<p class="explain">已存在同一笔预约，本次未重复生成。</p>' : '';
  bodyEl.innerHTML = html + dup + '<button type="button" class="back" id="back-to-list">返回站点列表</button>';
  bindBack();
}

function bindBack() {
  const b = el('back-to-list');
  if (b) b.addEventListener('click', () => {
    el('seat-panel').hidden = true;
    el('result-panel').hidden = true;
    state.idemKey = uid('idem-');
    renderStations();
  });
}

async function lookupReservation() {
  const id = String(el('lookup-id').value || '').trim();
  const out = el('lookup-result');
  if (!id) { out.hidden = false; out.textContent = '请输入预约编号'; return; }
  try {
    const data = await jget('/api/reservations/' + encodeURIComponent(id));
    const r = data.reservation;
    out.hidden = false;
    let html = '<p class="explain">预约编号 <b>' + r.reservationId + '</b> · 站点 ' + r.stationName + ' · ';
    if (r.status === 'ACCEPTED') {
      html += '状态 <b class="acc">已受理</b></p>';
      html += r.receipt
        ? '<div class="receipt" data-receipt-no="' + r.receipt.receiptNo + '"><div class="row"><span>回执号</span><b>' + r.receipt.receiptNo + '</b></div><div class="row"><span>人数</span><b>' + r.receipt.partySize + '</b></div></div>'
        : '<p class="explain warn">已受理，但回执暂未保存。请联系值班员核对。</p>';
    } else {
      html += '状态 <b class="rej">未受理</b>（' + (r.reason === 'STATION_SUSPENDED' ? '站点停运' : '余位不足') + '）</p>';
    }
    out.className = '';
    out.innerHTML = html;
  } catch (e) {
    out.hidden = false;
    out.className = 'notice error';
    out.textContent = '未找到该预约，请核对预约编号。';
  }
}

function showNotice(msg, kind) {
  const n = el('notice');
  if (!n) return;
  n.textContent = msg;
  n.className = 'notice ' + (kind || '');
  n.hidden = false;
}
function setBusy(b) {
  const btn = el('confirm-btn');
  if (btn) { btn.disabled = b; btn.textContent = b ? '提交中…' : '确认预约'; }
}

// Build + send a browser fault record carrying the public artifact identity
// (asset basename, line, column, buildId) and a stable event identity. The
// public endpoint only acknowledges; it returns no source or locator data.
function reportFault(kind, reservationId, stationId, err) {
  try {
    const error = err || new Error(kind);
    const frames = String(error.stack || '').split('\n');
    const frameLine = frames.find((l) => /assets\/[\w.-]+\.js:\d+:\d+/.test(l)) || '';
    const m = frameLine.match(/assets\/([\w.-]+\.js):(\d+):(\d+)/);
    if (!m) return null;
    const asset = m[1];
    const buildId = asset.replace(/^app\./, '').replace(/\.js$/, '');
    const record = {
      eventId: 'EVT-' + uid('') + '-' + Date.now().toString(36),
      kind, reservationId: reservationId || '', stationId: stationId || '',
      artifact: { asset, line: Number(m[2]), column: Number(m[3]), buildId },
    };
    fetch(BASE + '/api/browser-faults', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(record), keepalive: true,
    }).catch(() => {});
    window.__lastFault = record;
    return record;
  } catch { return null; }
}

function boot() {
  const confirmBtn = el('confirm-btn');
  if (confirmBtn) confirmBtn.addEventListener('click', confirmReservation);
  const back = el('back-btn');
  if (back) back.addEventListener('click', () => {
    el('seat-panel').hidden = true; el('result-panel').hidden = true; state.idemKey = uid('idem-');
  });
  const lookupBtn = el('lookup-btn');
  if (lookupBtn) lookupBtn.addEventListener('click', lookupReservation);
  const lookupInput = el('lookup-id');
  if (lookupInput) lookupInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') lookupReservation(); });
  state.idemKey = uid('idem-');
  loadStations();
  // Whitebox hooks used only by delivery verification; not linked in the UI.
  window.__shuttle = { state, confirmReservation, reportFault, renderStations, lookupReservation };
}
document.addEventListener('DOMContentLoaded', boot);
window.addEventListener('load', () => setTimeout(() => { window.__shuttleReady = true; }, 0));
