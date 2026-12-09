// Internal operations board (on-call + successor local entry).
// This deployment is served only on the internal port; it reads internal
// source maps through the ops API and never ships raw source in its bundle.
const API = '/ops/api';

async function j(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json().catch(() => ({ ok: false, error: 'BAD_JSON' }));
}

function el(id) { return document.getElementById(id); }
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const ui = { faults: [], lastLocate: null };

async function loadFaults() {
  const data = await j('GET', '/faults');
  ui.faults = data.faults || [];
  renderFaults();
}

function renderFaults() {
  const box = el('fault-list');
  box.innerHTML = '';
  if (!ui.faults.length) { box.innerHTML = '<p class="empty">暂无故障记录</p>'; return; }
  for (const f of ui.faults) {
    const row = document.createElement('div');
    row.className = 'fault';
    row.dataset.eventId = f.eventId;
    row.innerHTML =
      '<div class="fault-head"><b>' + esc(f.kind) + '</b><span class="ev">' + esc(f.eventId) + '</span></div>' +
      '<div class="fault-meta">预约 ' + esc(f.reservationId || '—') + ' · 站点 ' + esc(f.stationId || '—') + '</div>' +
      '<div class="fault-art">产物 ' + esc(f.artifact.asset || '—') + ' @ ' +
      esc(f.artifact.line) + ':' + esc(f.artifact.column) + ' · ' + esc(f.artifact.buildId || '—') + '</div>' +
      '<div class="fault-actions"><button class="locate">定位</button></div>' +
      '<div class="fault-result" hidden></div>';
    row.querySelector('.locate').addEventListener('click', () => locateOne(f, row));
    box.appendChild(row);
  }
}

async function locateOne(f, row) {
  const out = row.querySelector('.fault-result');
  out.hidden = false;
  const data = await j('POST', '/locate', { eventIds: [f.eventId] });
  const r = (data.results || [])[0] || { ok: false, reason: 'NO_RESULT' };
  if (!r.ok) {
    out.className = 'fault-result rejected';
    out.textContent = '无法定位：' + (r.reason || 'UNKNOWN');
    return;
  }
  out.className = 'fault-result ok';
  out.innerHTML =
    '<div>原始业务位置：<code>' + esc(r.original.source) + ':' + esc(r.original.line) + ':' + esc(r.original.column) + '</code></div>' +
    '<div>受理状态：<b class="' + (r.reservation && r.reservation.status === 'ACCEPTED' ? 'acc' : 'rej') + '">' +
    esc(r.reservation ? r.reservation.status : 'UNKNOWN') + '</b>' +
    (r.reservation && r.reservation.reason ? '（' + esc(r.reservation.reason) + '）' : '') + '</div>';
}

async function locateAll() {
  const ids = ui.faults.map((f) => f.eventId);
  const data = await j('POST', '/locate', { eventIds: ids });
  const summary = el('locate-summary');
  const results = data.results || [];
  const okCount = results.filter((r) => r.ok).length;
  summary.hidden = false;
  summary.innerHTML =
    '<p>批量定位：' + okCount + '/' + results.length + ' 条成功。' +
    '读取内部材料 <b>' + data.bytesRead + '</b> 字节。</p>' +
    results.map((r) => '<div class="line">' + esc(r.eventId) + ' → ' +
      (r.ok ? esc(r.original.source) + ':' + esc(r.original.line) + ':' + esc(r.original.column)
            : '拒绝(' + esc(r.reason) + ')') + '</div>').join('');
}

async function loadPending() {
  const data = await j('GET', '/pending');
  renderPending(data.pending || []);
}

function renderPending(list) {
  const box = el('pending-list');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<p class="empty">暂无待续办预约</p>'; return; }
  for (const p of list) {
    const row = document.createElement('div');
    row.className = 'pending';
    row.dataset.reservationId = p.reservationId;
    row.innerHTML =
      '<div><b>' + esc(p.reservationId) + '</b> · ' + esc(p.stationName) + ' (' + esc(p.stationId) + ')</div>' +
      '<div class="fault-meta">乘客 ' + esc(p.passengerRef) + ' · ' + esc(p.partySize) + ' 人</div>' +
      '<div class="fault-actions"><button class="issue">生成交接回执</button></div>' +
      '<div class="handoff-token" hidden></div>';
    row.querySelector('.issue').addEventListener('click', () => issueHandoff(p.reservationId, row));
    box.appendChild(row);
  }
}

async function issueHandoff(reservationId, row) {
  const out = row.querySelector('.handoff-token');
  const data = await j('POST', '/handoff/issue', { reservationId });
  out.hidden = false;
  if (!data.ok) { out.textContent = '无法生成：' + (data.reason || 'ERROR'); return; }
  const link = location.origin + '/?handoff=' + encodeURIComponent(data.token) +
    '&station=' + encodeURIComponent(data.stationId);
    out.innerHTML = '<label>交接回执（交给 ' + esc(data.stationId) + ' 接班员）</label>' +
    '<textarea readonly rows="2">' + esc(data.token) + '</textarea>' +
    '<div class="small">字数 ' + data.token.length + ' · 冷打开链接 <code>' + esc(link) + '</code></div>' +
    '<a class="open" href="' + esc(link) + '" target="_blank" rel="noopener">在接班员入口打开</a>';
}

// ------- Successor handoff reader -------
async function verifyHandoff(token, station) {
  const data = await j('POST', '/handoff/verify', { token, station });
  showHandoffResult(data, token, station, false);
  return data;
}

async function reissueHandoff(token, station) {
  const data = await j('POST', '/handoff/reissue', { token, station });
  showHandoffResult(data, token, station, true);
  return data;
}

function showHandoffResult(data, token, station, isReissue) {
  const out = el('handoff-result');
  out.hidden = false;
  out.dataset.ready = '1';
  window.__handoffReady = true;
  window.__handoffReadyAt = performance.now();
  if (!data.ok) {
    out.className = 'handoff-result rejected';
    out.innerHTML = '<p>核验未通过：<b>' + esc(data.reason || 'UNKNOWN') + '</b>，不予补发。</p>';
    window.__handoffOutcome = { ok: false, reason: data.reason };
    return;
  }
  const r = data.reservation;
  let html =
    '<h3>接班员核验</h3>' +
    '<div class="kv"><span>预约编号</span><b>' + esc(r.reservationId) + '</b></div>' +
    '<div class="kv"><span>站点</span><b>' + esc(r.stationName) + ' (' + esc(r.stationId) + ')</b></div>' +
    '<div class="kv"><span>受理状态</span><b>' + esc(r.status) + '</b></div>' +
    '<div class="kv"><span>人数</span><b>' + esc(r.partySize) + '</b></div>' +
    '<div class="kv"><span>交接回执已用</span><b>' + (r.handoffUsed ? '是' : '否') + '</b></div>';
  if (isReissue) {
    if (data.receipt) {
      html += '<div class="reissued">补发成功 · 回执号 <b>' + esc(data.receipt.receiptNo) + '</b></div>';
    } else {
      html += '<p class="rejected-text">续办未通过：' + esc(data.reason || 'ERROR') + '</p>';
    }
  } else {
    html += '<div class="fault-actions"><button id="do-reissue">续办（补发乘客回执）</button></div>';
  }
  out.className = 'handoff-result ' + (isReissue && data.receipt ? 'ok' : (data.ok ? '' : 'rejected'));
  out.innerHTML = html;
  const btn = el('do-reissue');
  if (btn) btn.addEventListener('click', () => reissueHandoff(token, station));
  window.__handoffOutcome = {
    ok: true,
    reissued: !!(isReissue && data.receipt),
    receiptNo: data.receipt ? data.receipt.receiptNo : null,
    reservationId: r.reservationId,
    status: r.status,
  };
}

function initHandoffForm() {
  const form = el('handoff-form');
  if (!form) return;
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const token = el('handoff-token-input').value.trim();
    const station = el('handoff-station').value.trim();
    verifyHandoff(token, station);
  });
}

async function boot() {
  initHandoffForm();
  const p = new URLSearchParams(location.search);
  const token = p.get('handoff');
  const station = p.get('station');
  if (token && station) {
    // Cold open a handoff receipt: verify immediately so the result becomes
    // visible without operator interaction.
    await verifyHandoff(token, station);
  }
  const loads = [loadFaults(), loadPending(), loadBuild()];
  await Promise.all(loads);
  window.__opsReady = true;
}

async function loadBuild() {
  const data = await j('GET', '/build');
  const info = el('build-info');
  if (info) {
    info.innerHTML =
      '构建 <code>' + esc(data.buildId) + '</code> · 公开脚本 ' + esc(data.publicBytes) +
      ' 字节 · 内部脚本 ' + esc(data.opsBytes) + ' 字节';
  }
}

document.addEventListener('DOMContentLoaded', () => { boot(); });
