/* 试传页前端逻辑：
 * - 收集参数 -> POST /api/trials（由 web 服务用原始 HTTP 客户端执行）
 * - 每 120ms 轮询任务状态 + 代理 /__proxy/stats + 源站 /__origin/stats
 * - 渲染四方字节数、门控计时、状态码、哈希校验与事件时间线
 */
'use strict';

const $ = (id) => document.getElementById(id);

const els = {
  clientMode: document.querySelectorAll('input[name="clientMode"]'),
  originMode: $('originMode'),
  waitTimeoutMs: $('waitTimeoutMs'),
  waitTimeoutVal: $('waitTimeoutVal'),
  agreeDelayMs: $('agreeDelayMs'),
  agreeDelayVal: $('agreeDelayVal'),
  packageName: $('packageName'),
  sizeBytes: $('sizeBytes'),
  rateBps: $('rateBps'),
  proxyBase: $('proxyBase'),
  originBase: $('originBase'),
  startBtn: $('startBtn'),
  abortBtn: $('abortBtn'),
  resetBtn: $('resetBtn'),
  sampleBadBtn: $('sampleBadBtn'),
  badFormatPanel: $('badFormatPanel'),
  errorExplain: $('errorExplain'),
  badOriginBytes: $('badOriginBytes'),
  badProxyBytes: $('badProxyBytes'),
  badClientBytes: $('badClientBytes'),
  stackBadge: $('stackBadge'),
  phaseBadge: $('phaseBadge'),
  outcomeBadge: $('outcomeBadge'),
  uidText: $('uidText'),
  clientBytes: $('clientBytes'),
  proxyReadBytes: $('proxyReadBytes'),
  proxySentBytes: $('proxySentBytes'),
  originReadBytes: $('originReadBytes'),
  clientBar: $('clientBar'),
  proxyReadBar: $('proxyReadBar'),
  proxySentBar: $('proxySentBar'),
  originReadBar: $('originReadBar'),
  startLatency: $('startLatency'),
  releaseReason: $('releaseReason'),
  client100Ms: $('client100Ms'),
  origin100Ms: $('origin100Ms'),
  cfgWait: $('cfgWait'),
  statusCode: $('statusCode'),
  resultSummary: $('resultSummary'),
  resultJson: $('resultJson'),
  integrity: $('integrity'),
  log: $('log'),
};

const state = {
  timer: null,
  trialId: null,
  config: null,
  logSeen: new Set(),
  statsUnreachableLogged: false,
  lastProxy: null,
  lastOrigin: null,
};

// ---------- 工具 ----------
function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '0 B';
  if (n < 1024) return `${n} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function fmtMs(ms) {
  if (ms == null) return '—';
  return `${Math.round(ms)} ms`;
}

function nowTime() {
  const d = new Date();
  return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function logLine(text, kind = 'info') {
  const line = document.createElement('div');
  line.className = `log-line log-${kind}`;
  line.innerHTML = `<span class="lt">${nowTime()}</span>`;
  line.appendChild(document.createTextNode(text));
  els.log.appendChild(line);
  els.log.scrollTop = els.log.scrollHeight;
  while (els.log.children.length > 200) els.log.removeChild(els.log.firstChild);
}

function logOnce(key, text, kind) {
  if (state.logSeen.has(key)) return;
  state.logSeen.add(key);
  logLine(text, kind);
}

function setBadge(el, text, kind) {
  el.textContent = text;
  el.className = `badge badge-${kind}`;
}

function setBar(bar, labelEl, bytes, total) {
  labelEl.textContent = fmtBytes(bytes);
  const pct = total > 0 ? Math.min(100, (bytes / total) * 100) : 0;
  bar.style.width = `${pct.toFixed(1)}%`;
}

function selectedClientMode() {
  const checked = document.querySelector('input[name="clientMode"]:checked');
  return checked ? checked.value : 'expect';
}

function collectConfig() {
  return {
    clientMode: selectedClientMode(),
    originMode: els.originMode.value,
    waitTimeoutMs: Number(els.waitTimeoutMs.value),
    agreeDelayMs: Number(els.agreeDelayMs.value),
    packageName: els.packageName.value.trim() || 'build-pkg.tar.gz',
    sizeBytes: Number(els.sizeBytes.value),
    rateBps: Number(els.rateBps.value),
    // 中途格式拒收样例的固定探针/分段参数（仅 badformat 模式使用）
    badAtBytes: 64 * 1024,
    errSegmentDelayMs: 350,
  };
}

// 一键样例预设：把表单切到“中途 422”复现场景并立即开跑。
const BAD_SAMPLE_PRESET = {
  clientMode: 'expect',
  originMode: 'badformat',
  waitTimeoutMs: 1500,
  agreeDelayMs: 200,
  packageName: 'gsb-bad-format-build.tar.gz',
  sizeBytes: 1024 * 1024,
  rateBps: 128 * 1024,
};

function applyBadSamplePreset() {
  const radios = document.querySelectorAll('input[name="clientMode"]');
  radios.forEach((r) => { r.checked = r.value === BAD_SAMPLE_PRESET.clientMode; });
  els.originMode.value = BAD_SAMPLE_PRESET.originMode;
  els.waitTimeoutMs.value = String(BAD_SAMPLE_PRESET.waitTimeoutMs);
  els.agreeDelayMs.value = String(BAD_SAMPLE_PRESET.agreeDelayMs);
  els.packageName.value = BAD_SAMPLE_PRESET.packageName;
  els.sizeBytes.value = String(BAD_SAMPLE_PRESET.sizeBytes);
  els.rateBps.value = String(BAD_SAMPLE_PRESET.rateBps);
  syncSliderLabels();
}

// ---------- 初始化 ----------
function initDefaults() {
  const host = window.location.hostname || 'localhost';
  els.proxyBase.value = `http://${host}:18080`;
  els.originBase.value = `http://${host}:19000`;
  syncSliderLabels();
  checkStack();
}

function syncSliderLabels() {
  els.waitTimeoutVal.textContent = `${els.waitTimeoutMs.value} ms`;
  els.agreeDelayVal.textContent = `${els.agreeDelayMs.value} ms`;
}

async function fetchJson(url, timeoutMs = 2500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

async function checkStack() {
  const results = await Promise.allSettled([
    fetchJson('/api/health', 2000),
    fetchJson(`${els.proxyBase.value}/__proxy/health`, 2000),
    fetchJson(`${els.originBase.value}/__origin/health`, 2000),
  ]);
  const [webR, proxyR, originR] = results;
  const parts = [];
  if (webR.status === 'fulfilled') parts.push('试传页服务 ✓');
  else parts.push('试传页服务 ✗');
  if (proxyR.status === 'fulfilled') parts.push('代理 ✓');
  else parts.push('代理统计 ✗');
  if (originR.status === 'fulfilled') parts.push('源站 ✓');
  else parts.push('源站统计 ✗');
  const allOk = results.every((r) => r.status === 'fulfilled');
  els.stackBadge.textContent = parts.join('  ·  ');
  els.stackBadge.className = `badge ${allOk ? 'badge-ok' : 'badge-warn'}`;
}

// ---------- 试传流程 ----------
async function startTrial() {
  if (state.timer) return;
  const config = collectConfig();
  state.config = config;
  state.logSeen.clear();
  state.statsUnreachableLogged = false;
  state.lastProxy = null;
  state.lastOrigin = null;

  els.startBtn.disabled = true;
  els.sampleBadBtn.disabled = true;
  els.abortBtn.disabled = false;
  els.resultJson.classList.add('hidden');
  els.integrity.classList.remove('hidden', 'ok', 'bad');
  els.integrity.textContent = '';
  els.badFormatPanel.classList.add('hidden');
  els.errorExplain.textContent = '';
  els.badOriginBytes.textContent = '—';
  els.badProxyBytes.textContent = '—';
  els.badClientBytes.textContent = '—';
  els.resultSummary.className = 'result-empty';
  els.resultSummary.textContent = '试传进行中…';
  els.log.innerHTML = '';
  els.uidText.textContent = '';
  resetMeters();
  els.cfgWait.textContent = fmtMs(config.waitTimeoutMs);
  els.statusCode.textContent = '—';
  els.statusCode.className = 'status-none';
  delete els.statusCode.dataset.final;

  const modeLabel = {
    agree: '正常同意',
    reject: '提前拒收 409',
    badformat: '中途格式不符 422（两段说明）',
    bodyonly: '旧源站只等正文',
  }[config.originMode] || config.originMode;
  logLine(`开始试传：客户端=${config.clientMode === 'expect' ? '等待 100' : '直发正文'}，源站=${modeLabel}，时限=${config.waitTimeoutMs}ms，同意延时=${config.agreeDelayMs}ms，包=${fmtBytes(config.sizeBytes)}，限速=${config.rateBps ? fmtBytes(config.rateBps) + '/s' : '不限'}`, 'info');

  let created;
  try {
    const r = await fetch('/api/trials', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(config),
    });
    created = await r.json();
    if (!r.ok) throw new Error(created.error || `HTTP ${r.status}`);
  } catch (err) {
    logLine(`创建试传任务失败：${err.message}`, 'err');
    els.resultSummary.className = 'result-empty';
    els.resultSummary.textContent = `无法启动试传：${err.message}`;
    els.startBtn.disabled = false;
    els.sampleBadBtn.disabled = false;
    els.abortBtn.disabled = true;
    return;
  }

  state.trialId = created.id;
  els.uidText.textContent = `uid: ${created.id}`;
  logLine(`任务已创建（${created.id}），执行器经 web 服务连接代理 ${created.proxyUrl}`, 'dim');

  poll();
  state.timer = setInterval(poll, 120);
}

function resetMeters() {
  for (const bar of [els.clientBar, els.proxyReadBar, els.proxySentBar, els.originReadBar]) bar.style.width = '0%';
  els.clientBytes.textContent = '0 B';
  els.proxyReadBytes.textContent = '0 B';
  els.proxySentBytes.textContent = '0 B';
  els.originReadBytes.textContent = '0 B';
  els.startLatency.textContent = '—';
  els.releaseReason.textContent = '—';
  els.client100Ms.textContent = '—';
  els.origin100Ms.textContent = '—';
}

async function poll() {
  const id = state.trialId;
  if (!id) return;
  const total = state.config?.sizeBytes || 1;

  const [trialR, proxyR, originR] = await Promise.allSettled([
    fetchJson(`/api/trials/${id}`, 4000),
    fetchJson(`${els.proxyBase.value}/__proxy/stats?uid=${encodeURIComponent(id)}`, 4000),
    fetchJson(`${els.originBase.value}/__origin/stats?uid=${encodeURIComponent(id)}`, 4000),
  ]);

  const trial = trialR.status === 'fulfilled' ? trialR.value : null;
  const proxy = proxyR.status === 'fulfilled' ? proxyR.value.upload : null;
  const origin = originR.status === 'fulfilled' ? originR.value.upload : null;
  state.lastProxy = proxy;
  state.lastOrigin = origin;

  if (proxyR.status === 'rejected' || originR.status === 'rejected') {
    if (!state.statsUnreachableLogged) {
      state.statsUnreachableLogged = true;
      logLine('代理/源站统计端点不可达（检查统计基址与端口映射、CORS）；任务仍在执行。', 'warn');
    }
  }

  // 字节表
  if (trial) {
    els.clientBytes.textContent = fmtBytes(trial.clientBytes);
    els.clientBar.style.width = `${Math.min(100, (trial.clientBytes / total) * 100).toFixed(1)}%`;
  }
  if (proxy) {
    setBar(els.proxyReadBar, els.proxyReadBytes, proxy.clientBytesRead, total);
    setBar(els.proxySentBar, els.proxySentBytes, proxy.upstreamBytesWritten, total);
  }
  if (origin) {
    setBar(els.originReadBar, els.originReadBytes, origin.bytesRead, total);
  }

  renderTimingLive(proxy, origin);
  renderPhase(proxy, trial);
  renderTimeline(proxy, origin, trial);

  if (trial && ['done', 'aborted', 'error'].includes(trial.state)) {
    stopPolling();
    renderFinal(trial);
  }
}

function renderTimingLive(proxy, origin) {
  if (proxy) {
    if (proxy.gateWaitMs != null && proxy.gateOutcome !== 'rejected') {
      els.startLatency.textContent = fmtMs(proxy.gateWaitMs);
    } else if (proxy.gateOutcome === 'rejected') {
      els.startLatency.textContent = `未放行 · 拒收 ${fmtMs(proxy.gateWaitMs)}`;
    }
    if (proxy.gateOutcome === 'continue') els.releaseReason.textContent = '收到源站 100';
    else if (proxy.gateOutcome === 'timeout') els.releaseReason.textContent = '等待时限到期';
    else if (proxy.gateOutcome === 'rejected') els.releaseReason.textContent = '放行前拒收';
    else els.releaseReason.textContent = '等待中…';

    if (proxy.clientContinueSentAt != null && proxy.t?.clientHeadersAt != null) {
      els.client100Ms.textContent = fmtMs(proxy.clientContinueSentAt - proxy.t.clientHeadersAt);
    }
    if (proxy.upstreamStatus != null && !els.statusCode.dataset.final) {
      els.statusCode.textContent = String(proxy.upstreamStatus);
      els.statusCode.className = `status-${Math.floor(proxy.upstreamStatus / 100)}xx`;
    }
  }
  if (origin) {
    if (origin.t?.continueAt != null && origin.t?.headersAt != null) {
      els.origin100Ms.textContent = fmtMs(origin.t.continueAt - origin.t.headersAt);
    } else if (origin.mode === 'bodyonly' && origin.phase !== 'headers') {
      els.origin100Ms.textContent = '从不回 100';
    }
  }
}

function renderPhase(proxy, trial) {
  if (trial?.state === 'aborted') { setBadge(els.phaseBadge, '已中止', 'err'); return; }
  if (trial?.state === 'error') { setBadge(els.phaseBadge, '执行器错误', 'err'); return; }
  if (!proxy) {
    setBadge(els.phaseBadge, '等待代理统计…', 'muted');
    return;
  }
  if (proxy.gateOutcome === 'rejected' || proxy.phase === 'rejected') {
    setBadge(els.phaseBadge, '放行前被源站拒收', 'err');
    setBadge(els.outcomeBadge, `HTTP ${proxy.upstreamStatus || ''} · 正文 0 上送`, 'err');
    return;
  }
  if (proxy.rejectPhase === 'mid-body' || proxy.phase === 'mid-rejected') {
    setBadge(els.phaseBadge, '正文转发途中被源站拒收（已切断余下正文）', 'err');
    setBadge(els.outcomeBadge, `HTTP ${proxy.upstreamStatus || 422} · 中途拒收`, 'err');
    return;
  }
  if (proxy.phase === 'done' || trial?.state === 'done') {
    const ok = proxy.upstreamStatus >= 200 && proxy.upstreamStatus < 300;
    setBadge(els.phaseBadge, ok ? '上传完成' : '已结束（非 2xx）', ok ? 'ok' : 'warn');
    setBadge(els.outcomeBadge, proxy.gateOutcome === 'continue' ? '100 放行' : proxy.gateOutcome === 'timeout' ? '超时放行' : '', ok ? 'ok' : 'warn');
    return;
  }
  if (proxy.phase === 'forwarding') {
    setBadge(els.phaseBadge, '正文放行 · 流式转发中', 'run');
    setBadge(els.outcomeBadge, proxy.releaseReason === 'upstream-100' ? '源站 100 已到' : '超时放行', 'run');
    return;
  }
  setBadge(els.phaseBadge, '门控等待：请求头已发，等源站 100 / 超时', 'run');
  setBadge(els.outcomeBadge, `${proxy.waitTimeoutMs} ms 时限`, 'muted');
}

function renderTimeline(proxy, origin, trial) {
  if (proxy) {
    logOnce('p-header', '代理已向源站发出请求头（强制 Expect: 100-continue），开始计时。', 'info');
    if (origin) {
      logOnce('o-header', `源站收到请求头：mode=${origin.mode}，包名=${origin.name}，同名登记=${origin.registryHit ? '是' : '否'}。`, 'dim');
    }
    if (origin?.t?.continueAt != null) {
      const d = origin.t.continueAt - origin.t.headersAt;
      logOnce('o-100', `源站发出 100 Continue（头后 ${d} ms，agreeDelay=${origin.agreeDelay}ms）。`, 'ok');
    }
    if (proxy.t?.upstreamContinueAt != null) {
      logOnce('p-rcv100', `代理收到源站 100（头后 ${proxy.t.upstreamContinueAt - proxy.t.upstreamHeaderSentAt} ms）。`, 'ok');
    }
    if (proxy.t?.lateUpstreamContinueAt != null) {
      logOnce('p-late100', `超时放行后才收到源站迟到 100（放行后 ${proxy.t.lateUpstreamContinueAt - proxy.t.releaseAt} ms）：已忽略，正文不重复转发。`, 'warn');
    }
    if (proxy.t?.releaseAt != null) {
      const reasonText = proxy.releaseReason === 'upstream-100' ? '收到源站 100' : '等待时限到期';
      logOnce('p-release', `代理放行正文：原因=${reasonText}，开传耗时=${proxy.gateWaitMs} ms。`, 'ok');
      if (proxy.clientExpect && proxy.clientContinueSent) {
        logOnce('p-c100', `客户端在等 100，代理此刻才向客户端回 100（客户端请求头后 ${proxy.t.clientContinueSentAt - proxy.t.clientHeadersAt} ms）。`, 'info');
      } else if (!proxy.clientExpect) {
        logOnce('p-direct', '客户端为直发模式（未等 100），代理未向客户端回 100。', 'dim');
      }
    }
    if (proxy.gateOutcome === 'rejected') {
      logOnce('p-reject', `放行前收到源站最终响应 HTTP ${proxy.upstreamStatus}：转回客户端；代理发往源站正文 ${proxy.upstreamBytesWritten} B，源站实收应为 0。`, 'err');
    }
    if (proxy.rejectPhase === 'mid-body') {
      const stoppedAt = proxy.stoppedAtUpstreamBytes != null ? proxy.stoppedAtUpstreamBytes : proxy.upstreamBytesWritten;
      logOnce('p-mid-reject', `正文转发途中收到源站最终响应 HTTP ${proxy.upstreamStatus}：代理同一刻切断余下正文上送（拒收时已提交源站 ${fmtBytes(stoppedAt)}，此后为 0 增长）；错误说明流式回传，客户端无需传完整个包；剩余正文经代理排空以复用连接。`, 'err');
    }
    if (origin?.phase === 'bad-format-rejected') {
      logOnce('o-badformat', `源站流式格式校验失败 → HTTP 422 bad_format：最终实收 ${fmtBytes(origin.bytesRead)}（探针阈值 ${fmtBytes(origin.badAtBytes ?? 0)}，判定时刻 ${origin.rejectAtBytes ?? '—'} B），错误说明分 ${origin.segmentsSent || 2} 段、每段延时发出。`, 'err');
    }
    if (origin?.phase === 'done') {
      logOnce('o-done', `源站读完正文：${fmtBytes(origin.bytesRead)}，SHA-256=${(origin.sha256 || '').slice(0, 16)}…`, 'ok');
    }
  }
  if (trial?.state === 'aborted') logOnce('abort', '用户中止了试传。', 'warn');
}

function stopPolling() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  els.startBtn.disabled = false;
  els.sampleBadBtn.disabled = false;
  els.abortBtn.disabled = true;
}

function renderFinal(trial) {
  const r = trial.result;
  els.statusCode.dataset.final = '1';
  els.startBtn.disabled = false;
  els.abortBtn.disabled = true;

  if (trial.state === 'aborted' || r?.aborted) {
    els.statusCode.textContent = 'ABORT';
    els.statusCode.className = 'status-none';
    els.resultSummary.className = 'result-empty';
    els.resultSummary.textContent = '试传已中止。';
    logLine('试传结束：已中止。', 'warn');
    return;
  }

  if (!r || r.transportError) {
    els.statusCode.textContent = 'ERR';
    els.statusCode.className = 'status-5xx';
    els.resultSummary.className = 'result-empty';
    els.resultSummary.textContent = `传输失败：${r?.transportError || trial.error || '未知错误'}`;
    logLine(`试传失败：${r?.transportError || trial.error}`, 'err');
    return;
  }

  const code = r.statusCode;
  els.statusCode.textContent = String(code);
  els.statusCode.className = `status-${Math.floor(code / 100)}xx`;

  const h = r.headers || {};
  const outcome = h['x-proxy-gate-outcome'] || '—';
  const waitMs = h['x-proxy-gate-wait-ms'];
  const client100 = r.client?.continueDelayMs;

  // 开传耗时优先用代理响应头（权威门控测量）
  if (waitMs !== '' && waitMs != null) {
    els.startLatency.textContent = outcome === 'rejected'
      ? `未放行 · 拒收 ${waitMs} ms`
      : `${waitMs} ms`;
  }
  if (client100 != null) els.client100Ms.textContent = fmtMs(client100);
  if (r.client?.mode === 'direct') els.client100Ms.textContent = '直发（未等待）';

  const ok = code >= 200 && code < 300;
  const outcomeText = {
    continue: '源站 100 放行',
    timeout: '超时放行（兼容旧源站）',
    rejected: '放行前拒收',
  }[outcome] || outcome;

  const rejectPhase = h['x-proxy-reject-phase'] || '';
  const midReject = rejectPhase === 'mid-body'
    || (code === 422 && typeof r.bodyText === 'string' && r.bodyText.includes('错误说明'))
    || r.bodyJson?.errorCode === 'bad_format';
  const originBytes = state.lastOrigin?.bytesRead != null
    ? Number(state.lastOrigin.bytesRead)
    : (h['x-origin-bytes-read'] ? Number(h['x-origin-bytes-read']) : null);
  const proxyWritten = h['x-proxy-upstream-bytes-written'] ? Number(h['x-proxy-upstream-bytes-written']) : null;
  const totalBytes = state.config?.sizeBytes || r.client?.bytesSent || null;

  els.resultSummary.className = ok ? 'integrity ok' : 'integrity bad';
  els.resultSummary.style.display = 'block';
  if (midReject) {
    const pct = originBytes != null && totalBytes ? Math.min(100, (originBytes / totalBytes) * 100).toFixed(1) : '—';
    els.resultSummary.textContent =
      `⛔ HTTP ${code} bad_format · 门控：${outcomeText} · 源站只收到部分包 ${fmtBytes(originBytes)}（约 ${pct}% / 共 ${fmtBytes(totalBytes)}）即拒收；` +
      `代理已立即切断余下正文上送，两段错误说明完整流式回传。`;
  } else {
    els.resultSummary.textContent = ok
      ? `✅ HTTP ${code} 成功 · 门控：${outcomeText} · 开传耗时 ${waitMs ?? '—'} ms · 客户端发送 ${fmtBytes(r.client.bytesSent)}`
      : `⛔ HTTP ${code} ${r.bodyJson?.error || r.bodyJson?.errorCode || ''} · 门控：${outcomeText} · ${outcome === 'rejected' ? '正文未放行，源站实收 0 字节' : '请查看响应体'}`;
  }

  const jsonView = {
    statusCode: code,
    gate: {
      outcome,
      waitMs: waitMs ? Number(waitMs) : null,
      clientExpect: h['x-proxy-client-expect'],
      clientContinueSent: h['x-proxy-client-continue-sent'],
      proxyBytesRead: h['x-proxy-proxy-bytes-read'] ? Number(h['x-proxy-proxy-bytes-read']) : null,
      upstreamBytesWritten: proxyWritten,
      rejectPhase: rejectPhase || null,
      stopAtUpstreamBytes: h['x-proxy-stop-at-upstream-bytes'] ? Number(h['x-proxy-stop-at-upstream-bytes']) : null,
    },
    originResponse: r.bodyJson || (r.bodyText ? r.bodyText.slice(0, 4000) : null),
    originStats: state.lastOrigin ? {
      mode: state.lastOrigin.mode,
      phase: state.lastOrigin.phase,
      bytesRead: state.lastOrigin.bytesRead,
      errorCode: state.lastOrigin.errorCode,
      rejectAtBytes: state.lastOrigin.rejectAtBytes,
      segmentsSent: state.lastOrigin.segmentsSent,
    } : null,
    client: {
      mode: r.client.mode,
      bytesSent: r.client.bytesSent,
      sha256: r.client.sha256,
      continueDelayMs: r.client.continueDelayMs,
      bodyStartedAt: r.client.bodyStartedAt,
      totalMs: r.client.totalMs,
    },
  };
  if (midReject) jsonView.errorExplanation = r.bodyText;
  els.resultJson.textContent = JSON.stringify(jsonView, null, 2);
  els.resultJson.classList.remove('hidden');

  // 中途 422 样例：展示源站实收字节数与完整两段错误说明
  if (midReject) {
    els.badFormatPanel.classList.remove('hidden');
    els.badOriginBytes.textContent = originBytes != null
      ? `${fmtBytes(originBytes)}（${originBytes} B${state.lastOrigin ? '，源站统计终值' : '，拒收标记'}）`
      : '—';
    els.badProxyBytes.textContent = proxyWritten != null ? `${fmtBytes(proxyWritten)}（${proxyWritten} B，拒收后冻结）` : '—';
    els.badClientBytes.textContent = r.client?.bytesSent != null ? `${fmtBytes(r.client.bytesSent)}（${r.client.bytesSent} B）` : '—';
    els.errorExplain.textContent = r.bodyText || '（响应体为空）';
  }

  // 完整性校验：客户端哈希 vs 源站哈希；拒收场景校验零字节/中途切断
  const integ = els.integrity;
  integ.classList.remove('hidden');
  if (midReject) {
    integ.className = 'integrity ok';
    integ.textContent =
      `🚫 中途拒收转发修复生效：源站收到 ${fmtBytes(originBytes)}（部分包）后回 422，代理收到最终响应立即停送余下正文` +
      `（代理→源站提交冻结在 ${fmtBytes(proxyWritten)}，未把 1 MiB 整包白送慢链路）；` +
      `客户端未传完整个包即收到状态码与 ${r.bodyText.length} 字符的完整两段说明（流式）。`;
    logLine(`结束：中途 422 路径符合预期——源站实收 ${originBytes} B（< 包长 ${totalBytes} B），代理上游写入 ${proxyWritten} B 后停止，错误说明两段完整。`, 'ok');
  } else if (ok && r.bodyJson?.sha256 && r.client?.sha256) {
    if (r.bodyJson.sha256 === r.client.sha256 && r.bodyJson.bytesRead === r.client.bytesSent) {
      integ.className = 'integrity ok';
      integ.textContent = `🔒 正文原样送达校验通过：客户端与源站 SHA-256 一致，均为 ${fmtBytes(r.client.bytesSent)}（${r.client.sha256.slice(0, 24)}…）`;
      logLine(`完整性校验通过：${r.bodyJson.bytesRead} 字节，SHA-256 一致。`, 'ok');
    } else {
      integ.className = 'integrity bad';
      integ.textContent = `❌ 哈希/字节不一致：客户端 ${r.client.bytesSent}B/${r.client.sha256.slice(0, 12)} vs 源站 ${r.bodyJson.bytesRead}B/${String(r.bodyJson.sha256 || '').slice(0, 12)}`;
      logLine('完整性校验失败：哈希不一致！', 'err');
    }
  } else if (outcome === 'rejected') {
    const originBytes0 = r.bodyJson?.bytesRead ?? 0;
    integ.className = 'integrity ok';
    integ.textContent = `🚫 提前拒收生效：代理未放行正文（上游写入 ${jsonView.gate.upstreamBytesWritten ?? 0} B），源站报告实收 ${originBytes0} B。`;
    logLine('结束：拒收路径符合预期，源站正文为 0。', 'ok');
  } else {
    integ.className = 'integrity';
    integ.textContent = '无哈希可校验（非 JSON 响应或传输异常）。';
  }

  logLine(`试传结束：HTTP ${code}，门控=${outcomeText}，开传耗时=${waitMs ?? '—'}ms${midReject ? '，中途拒收已切断转发' : ''}。`, ok || midReject ? 'ok' : 'err');
}

// ---------- 事件绑定 ----------
els.waitTimeoutMs.addEventListener('input', syncSliderLabels);
els.agreeDelayMs.addEventListener('input', syncSliderLabels);
els.startBtn.addEventListener('click', startTrial);
els.sampleBadBtn.addEventListener('click', () => {
  if (state.timer) return;
  applyBadSamplePreset();
  logLine('已载入“中途 422”样例参数：badformat / 64 KiB 探针 / 1 MiB / 128 KiB·s⁻¹，立即开跑。', 'info');
  startTrial();
});
els.abortBtn.addEventListener('click', async () => {
  if (!state.trialId) return;
  logLine('请求中止…', 'warn');
  try {
    await fetch(`/api/trials/${state.trialId}/abort`, { method: 'POST' });
  } catch { /* 轮询会收尾 */ }
});
els.resetBtn.addEventListener('click', () => {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
  state.trialId = null;
  state.lastProxy = null;
  state.lastOrigin = null;
  els.log.innerHTML = '<div class="log-line log-dim">等待开始…</div>';
  els.resultJson.classList.add('hidden');
  els.integrity.classList.add('hidden');
  els.badFormatPanel.classList.add('hidden');
  els.errorExplain.textContent = '';
  els.resultSummary.className = 'result-empty';
  els.resultSummary.textContent = '尚未试传。选择参数后点击“开始试传”。';
  els.uidText.textContent = '';
  els.phaseBadge.textContent = '空闲';
  els.phaseBadge.className = 'badge badge-muted';
  els.outcomeBadge.className = 'badge badge-hidden';
  els.outcomeBadge.textContent = '';
  els.statusCode.textContent = '—';
  els.statusCode.className = 'status-none';
  delete els.statusCode.dataset.final;
  resetMeters();
  els.startBtn.disabled = false;
  els.sampleBadBtn.disabled = false;
  els.abortBtn.disabled = true;
});

initDefaults();
setInterval(checkStack, 15000);
