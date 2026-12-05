// 分站 HTTP/1.1 反向代理（Node.js 内置模块，零依赖）。
//
// 核心职责：
//   1. 只处理定长（Content-Length）上传；chunked / 缺长度直接 501/411。
//   2. 无论客户端是否直接发正文，代理向源站发请求头时一律带
//      `Expect: 100-continue`，且先发头、不发正文。
//   3. 从“请求头发出”起算：收到源站 100，或等待时限到期，才放行正文。
//   4. 若客户端在等 100（客户端请求带 Expect，代理通过 checkContinue 接管、
//      抑制 Node 自动 100），只在放行那一刻给客户端回 100。
//   5. 放行前收到源站最终响应（拒收，如同名包 409）：把源站状态码/响应体
//      原样转回客户端；代理从未向源站写正文，源站实收 0 字节。
//   6. 放行后正文转发途中收到最终拒收（如源站流式校验格式不符回 422）：
//      Meter 立即进入丢弃模式、unpipe 切断 meter->upReq 上游腿（余下正文不再
//      上送，已交给传输层的前缀允许到达），req->meter 腿继续背压排空客户端
//      剩余正文以复用 keep-alive 连接；源站状态码与流式错误体由独立管线逐段
//      回传，客户端无需传完整个包；上游响应收完后才销毁上游套接字。
//   7. 超时放行兼容不回 100、只等正文的旧源站；放行后迟到的 100 仅记录、
//      忽略，门控一次性触发，正文只转发一遍。
//   8. 正文用显式两段 pipe + 计数/限速 Transform 透传并背压，代理内存不随
//      包长增长。
//
// 可观测：GET /__proxy/stats?uid=... 返回单次试传的实时字节数与各时刻。

import http from 'node:http';
import { Transform, pipeline } from 'node:stream';
import crypto from 'node:crypto';

const PORT = Number(process.env.PROXY_PORT || 8080);
const ORIGIN_URL = process.env.ORIGIN_URL || 'http://origin:9000';
const DEFAULT_WAIT_MS = Number(process.env.PROXY_DEFAULT_WAIT_MS || 1500);
const MAX_WAIT_MS = Number(process.env.PROXY_MAX_WAIT_MS || 15000);
const ORIGIN = new URL(ORIGIN_URL);

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// ---------------- 统计注册表 ----------------

/** @type {Map<string, object>} uid -> 实时上下文 */
const active = new Map();
/** @type {object[]} 已结束试传的快照（最新在末尾，封顶 50） */
const history = [];

function snapshot(st) {
  return {
    uid: st.uid,
    phase: st.phase,
    clientExpect: st.clientExpect,
    clientContinueSent: st.clientContinueSent,
    waitTimeoutMs: st.waitTimeoutMs,
    rateBps: st.rateBps,
    method: st.method,
    path: st.path,
    name: st.name,
    releaseReason: st.releaseReason,
    gateOutcome: st.gateOutcome,
    gateWaitMs: st.gateWaitMs,
    clientBytesRead: st.clientBytesRead,
    upstreamBytesWritten: st.upstreamBytesWritten,
    upstreamStatus: st.upstreamStatus,
    clientStatus: st.clientStatus,
    // 拒收阶段：null=正常流程；'early'=门控放行前拒收（正文 0 上送）；
    // 'mid-body'=放行转发途中收到最终拒收（立即切断剩余正文上送）。
    rejectPhase: st.rejectPhase || null,
    stoppedAtUpstreamBytes: st.stoppedAtUpstreamBytes ?? null,
    midRejectLatencyMs: st.midRejectLatencyMs ?? null,
    clientBodyDrained: Boolean(st.clientBodyDrained),
    error: st.error,
    t: { ...st.t },
    mem: process.memoryUsage(),
  };
}

function pushHistory(st) {
  const snap = snapshot(st);
  history.push(snap);
  while (history.length > 50) history.shift();
  active.delete(st.uid);
  return snap;
}

function corsHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,OPTIONS,POST,PUT',
    'access-control-allow-headers': '*',
    ...extra,
  };
}

function sendJson(res, statusCode, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, corsHeaders({
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  }));
  res.end(body);
}

// ---------------- 计数 + 限速 Transform ----------------
// 进入时统计“代理从客户端读到的字节”；按配置速率调度输出，输出前统计
// “代理提交给源站的字节”。异步 _transform 的回调与 pipeline 背压联动，
// 不会把整个包缓存进内存。
class MeterTransform extends Transform {
  constructor(st) {
    super({ highWaterMark: 64 * 1024 });
    this.st = st;
    this.bps = st.rateBps || 0;
    this.nextDue = 0;
    // 正在按限速定时器等待交付的块：{ callback }，stopUpstream 时释放/丢弃。
    this.pending = null;
    this._timer = null;
  }

  _transform(chunk, _encoding, callback) {
    // 无论是否已拒收，从客户端读到的字节都计数（拒收后这部分是排空丢弃）。
    this.st.clientBytesRead += chunk.length;

    // 中途拒收已发生：本块只计数、直接丢弃，不再向源站写一个字节；
    // 但必须调用 callback 让 req -> meter 这条腿的背压继续运转，
    // 从而把客户端剩余正文排空（连接可复用）。
    if (this.st.upstreamStopped) {
      callback();
      return;
    }

    const deliver = () => {
      this.pending = null;
      this._timer = null;
      if (this.destroyed) {
        callback(new Error('meter destroyed before paced chunk delivered'));
        return;
      }
      // 等待限速期间代理收到了源站中途拒收：丢弃本块（它尚未交给传输层）。
      if (this.st.upstreamStopped) {
        callback();
        return;
      }
      this.st.upstreamBytesWritten += chunk.length;
      callback(null, chunk);
    };

    this.pending = { callback };

    if (!this.bps) {
      deliver();
      return;
    }

    const now = Date.now();
    if (this.nextDue < now) this.nextDue = now;
    const due = this.nextDue + (chunk.length / this.bps) * 1000;
    this.nextDue = due;
    const waitMs = due - now;
    if (waitMs > 0) {
      // 单块最大等待封顶 10s，避免异常配置卡死。
      this._timer = setTimeout(deliver, Math.min(waitMs, 10_000));
    } else {
      deliver();
    }
  }

  // 源站在正文转发途中回最终拒收（如 422）：立即停止把余下正文送向源站。
  // 已进入 upReq 写缓冲/内核发送缓冲的块属于“已交给传输层”，仍可能到达；
  // 这里清掉尚未交付的限速定时器并释放其 _transform 回调（丢弃该在途块）。
  stopUpstream() {
    if (this.st.upstreamStopped) return;
    this.st.upstreamStopped = true;
    this.st.stoppedAtUpstreamBytes = this.st.upstreamBytesWritten;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      // 以无数据方式完成本次 _transform：该块被丢弃，管线继续排空客户端。
      try { p.callback(); } catch { /* noop */ }
    }
  }

  _destroy(err, callback) {
    if (this._timer) clearTimeout(this._timer);
    this.pending = null;
    callback(err);
  }
}

// ---------------- 主处理 ----------------

const server = http.createServer((req, res) => {
  handleRequest(req, res, false);
});

// 关键：注册 checkContinue 后，带 Expect 的请求只触发本事件，Node 不会
// 自动回 100。我们把客户端的 100 延迟到代理门控放行时才发出。
server.on('checkContinue', (req, res) => {
  handleRequest(req, res, true);
});

async function handleRequest(req, res, clientExpect) {
  const url = new URL(req.url, 'http://127.0.0.1');

  // 本地可观测端点
  if (url.pathname === '/__proxy/health' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      service: 'proxy',
      port: PORT,
      origin: ORIGIN_URL,
      defaultWaitMs: DEFAULT_WAIT_MS,
      uptimeSec: Math.round(process.uptime()),
      node: process.version,
    });
    return;
  }

  if (url.pathname === '/__proxy/stats' && req.method === 'GET') {
    if (url.searchParams.get('gc') === '1' && typeof global.gc === 'function') {
      global.gc();
    }
    const uid = url.searchParams.get('uid');
    if (uid) {
      const live = active.get(uid);
      if (live) {
        sendJson(res, 200, { found: true, state: 'active', upload: snapshot(live) });
        return;
      }
      const done = history.find((h) => h.uid === uid);
      sendJson(res, done ? 200 : 404, {
        found: Boolean(done),
        state: done ? 'finished' : 'unknown',
        upload: done || null,
      });
      return;
    }
    sendJson(res, 200, {
      active: [...active.values()].map(snapshot),
      current: history.length ? history[history.length - 1] : (active.size ? snapshot([...active.values()].at(-1)) : null),
      history: history.slice(-20),
      gcAvailable: typeof global.gc === 'function',
      mem: process.memoryUsage(),
    });
    return;
  }

  if (req.method === 'OPTIONS' && url.pathname.startsWith('/__proxy/')) {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  const bodyMethod = ['POST', 'PUT', 'PATCH'].includes(req.method);
  const hasChunked = Boolean(req.headers['transfer-encoding']);
  const clRaw = req.headers['content-length'];
  const cl = Number(clRaw);
  const hasLength = clRaw !== undefined && clRaw !== '' && Number.isFinite(cl) && cl >= 0;

  // 只处理定长上传。
  if (bodyMethod && hasChunked) {
    sendJson(res, 501, {
      ok: false,
      error: 'fixed_length_only',
      detail: '代理只支持 Content-Length 定长上传，不支持 Transfer-Encoding: chunked。',
    });
    return;
  }
  if (bodyMethod && !hasLength) {
    sendJson(res, 411, {
      ok: false,
      error: 'content_length_required',
      detail: '代理只处理带 Content-Length 的定长上传。',
    });
    return;
  }

  if (bodyMethod && hasLength) {
    proxyFixedLengthUpload(req, res, { url, clientExpect, contentLength: cl });
  } else {
    proxyBodyless(req, res, url);
  }
}

// 透传无正文请求（GET/HEAD/DELETE 等），不做 100 门控。
function proxyBodyless(req, res, url) {
  const headers = buildUpstreamHeaders(req.headers, false);
  const upReq = http.request({
    hostname: ORIGIN.hostname,
    port: Number(ORIGIN.port || 80),
    method: req.method,
    path: req.url,
    headers,
  });
  upReq.on('response', (upRes) => relayUpstreamResponse(upRes, res, null));
  upReq.on('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'upstream_error', detail: err.message });
    else res.destroy();
  });
  pipeline(req, upReq, () => {});
}

function buildUpstreamHeaders(inHeaders, forceExpect) {
  const out = {};
  for (const [key, value] of Object.entries(inHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    if (lower.startsWith('x-proxy-')) continue; // 代理内部控制头不下发
    out[key] = value;
  }
  if (forceExpect) out.expect = '100-continue'; // 关键：代理对源站永远先带 Expect
  out.host = `${ORIGIN.hostname}:${ORIGIN.port || 80}`;
  return out;
}

function clampWaitMs(raw) {
  let n = Number(raw);
  if (!Number.isFinite(n)) n = DEFAULT_WAIT_MS;
  return Math.max(0, Math.min(MAX_WAIT_MS, Math.round(n)));
}

function proxyFixedLengthUpload(req, res, { url, clientExpect, contentLength }) {
  const uid = String(req.headers['x-upload-id'] || `proxy-${crypto.randomUUID()}`);
  const waitTimeoutMs = clampWaitMs(req.headers['x-proxy-wait-timeout-ms']);
  let rateBps = Number(req.headers['x-proxy-upstream-rate-bps'] || 0);
  if (!Number.isFinite(rateBps) || rateBps < 0) rateBps = 0;
  rateBps = Math.min(rateBps, 100 * 1024 * 1024);

  const nameMatch = url.pathname.match(/^\/packages\/([^/]+)$/);
  const st = {
    uid,
    phase: 'headers-received',
    clientExpect: Boolean(clientExpect),
    clientContinueSent: false,
    waitTimeoutMs,
    rateBps,
    method: req.method,
    path: req.url,
    name: nameMatch ? decodeURIComponent(nameMatch[1]) : url.searchParams.get('name') || '',
    contentLength,
    releaseReason: null,
    gateOutcome: null,
    gateWaitMs: null,
    clientBytesRead: 0,
    upstreamBytesWritten: 0,
    upstreamStatus: null,
    clientStatus: null,
    error: null,
    // 中途拒收控制：upstreamStopped=true 后 Meter 只计数丢弃，不再写源站。
    upstreamStopped: false,
    stoppedAtUpstreamBytes: null,
    rejectPhase: null, // 'early'（放行前）| 'mid-body'（转发途中）
    midRejectLatencyMs: null, // 发请求头 -> 收到中途最终响应的耗时
    clientBodyDrained: false,
    t: {
      clientHeadersAt: Date.now(),
      upstreamHeaderSentAt: null,
      upstreamContinueAt: null,
      lateUpstreamContinueAt: null,
      releaseAt: null,
      clientContinueSentAt: null,
      upstreamResponseAt: null,
      upstreamResponseEndAt: null,
      clientResponseEndAt: null,
      finishedAt: null,
    },
  };
  active.set(uid, st);

  const log = (event, extra = {}) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'proxy', uid, event, ...extra }));
  };
  log('upload_begin', { clientExpect: st.clientExpect, waitTimeoutMs, rateBps, bytes: contentLength, path: st.path });

  let released = false;
  let settled = false;
  let gateTimer = null;
  let meter = null;
  // 正文管线（req -> Meter -> upReq）是否已经结束；用于区分“放行后正常响应”
  // 与“正文还在转发途中、源站提前给最终响应（中途拒收）”。
  let bodyPipelineDone = false;

  const upstreamHeaders = buildUpstreamHeaders(req.headers, true);
  const upReq = http.request({
    hostname: ORIGIN.hostname,
    port: Number(ORIGIN.port || 80),
    method: req.method,
    path: req.url,
    headers: upstreamHeaders,
  });

  // 发出请求头（只发头），并从这一刻起算等待时限。
  upReq.flushHeaders();
  st.t.upstreamHeaderSentAt = Date.now();
  log('upstream_headers_sent', { waitTimeoutMs });

  const finishOnce = (clientStatus) => {
    if (settled) return;
    settled = true;
    st.t.finishedAt = Date.now();
    st.clientStatus = clientStatus ?? st.clientStatus;
    if (st.phase === 'forwarding') st.phase = 'done';
    if (gateTimer) clearTimeout(gateTimer);
    pushHistory(st);
    log('upload_finish', {
      phase: st.phase,
      gateOutcome: st.gateOutcome,
      releaseReason: st.releaseReason,
      gateWaitMs: st.gateWaitMs,
      clientBytesRead: st.clientBytesRead,
      upstreamBytesWritten: st.upstreamBytesWritten,
      upstreamStatus: st.upstreamStatus,
      clientStatus: st.clientStatus,
      error: st.error,
    });
  };

  // 放行：一次性门控。
  const releaseGate = (reason) => {
    if (released || settled) return;
    released = true;
    st.releaseReason = reason;
    st.gateOutcome = reason === 'upstream-100' ? 'continue' : 'timeout';
    st.t.releaseAt = Date.now();
    st.gateWaitMs = st.t.releaseAt - st.t.upstreamHeaderSentAt;
    if (gateTimer) clearTimeout(gateTimer);
    log('gate_release', { reason, gateWaitMs: st.gateWaitMs });

    // 客户端若在等 100，此刻才回 100（只回一次）。
    if (st.clientExpect && !st.clientContinueSent) {
      st.clientContinueSent = true;
      st.t.clientContinueSentAt = Date.now();
      res.writeContinue();
      log('client_continue_sent', { afterHeaderMs: st.t.clientContinueSentAt - st.t.clientHeadersAt });
    }

    st.phase = 'forwarding';
    startBodyPipeline();
  };

  // 等待到期 -> 放行（兼容只等正文的旧源站）。
  gateTimer = setTimeout(() => releaseGate('timeout'), waitTimeoutMs);
  if (typeof gateTimer.unref === 'function') gateTimer.unref();

  // 源站 100：放行前到达则按 100 放行；放行后迟到则只记录（正文只传一遍）。
  upReq.on('continue', () => {
    if (st.t.upstreamContinueAt == null) st.t.upstreamContinueAt = Date.now();
    if (!released) {
      releaseGate('upstream-100');
    } else {
      st.t.lateUpstreamContinueAt = Date.now();
      log('late_upstream_continue_ignored', {
        lateAfterReleaseMs: st.t.lateUpstreamContinueAt - st.t.releaseAt,
      });
    }
  });

  // 源站最终响应：
  //   - 门控未放行：放行前拒收（如同名 409），代理从未写正文；
  //   - 已放行且正文管线仍在跑：正文中途拒收（如格式不符 422），
  //     立即切断剩余正文上送，并把响应体流式转回客户端；
  //   - 正文管线已结束：正常响应（200 等）直接回传。
  upReq.on('response', (upRes) => {
    st.t.upstreamResponseAt = Date.now();
    st.upstreamStatus = upRes.statusCode;
    log('upstream_response', { status: upRes.statusCode, released, bodyPipelineDone });

    if (!released) {
      handleEarlyRejection(upRes);
    } else if (!bodyPipelineDone) {
      handleMidUploadRejection(upRes);
    } else {
      relayUpstreamResponse(upRes, res, st, finishOnce);
    }
  });

  upReq.on('error', (err) => {
    st.error = err.message;
    log('upstream_error', { error: err.message, code: err.code, midRejected: st.rejectPhase === 'mid-body' });
    // 中途拒收之后上游连接被源站重置/提前关闭属预期收尾：422 响应由独立的
    // upRes -> res 管线回传，绝不能在此 destroy 客户端响应连接。
    if (st.rejectPhase === 'mid-body') {
      return;
    }
    if (!res.headersSent) {
      try {
        sendJson(res, 502, { ok: false, error: 'upstream_error', detail: err.message, uid });
      } catch { /* 响应已关闭 */ }
      finishOnce(502);
    } else {
      try { res.destroy(); } catch { /* noop */ }
      finishOnce(st.upstreamStatus || 502);
    }
  });

  // 客户端中途断开：清理上游。
  res.on('close', () => {
    if (!res.writableFinished) {
      if (gateTimer) clearTimeout(gateTimer);
      try { upReq.destroy(); } catch { /* noop */ }
      if (!settled) {
        st.phase = 'aborted';
        st.error = st.error || 'client closed connection';
        finishOnce(st.clientStatus);
      }
    }
  });
  req.on('error', (err) => {
    st.error = err.message;
    log('client_request_error', { error: err.message });
  });

  // 正文转发用显式两段 pipe：req(客户端正文) -> meter(计数/限速/拒收丢弃)
  // -> upReq(源站请求)。不使用三合一 pipeline，是为了中途拒收时能只切断
  // “meter -> upReq”上游腿、同时保留 “req -> meter” 把客户端剩余正文排空
  // （keep-alive 连接可复用），并避免 pipeline 级联销毁客户端流。
  function startBodyPipeline() {
    meter = new MeterTransform(st);

    req.pipe(meter);
    meter.pipe(upReq);

    let chainSettled = false;
    const settleChain = (err, where) => {
      if (chainSettled) return;
      chainSettled = true;
      bodyPipelineDone = true;
      st.clientBodyDrained = Boolean(req.complete);
      if (!err) {
        log('body_pipeline_complete', {
          clientBytesRead: st.clientBytesRead,
          upstreamBytesWritten: st.upstreamBytesWritten,
          clientBodyDrained: st.clientBodyDrained,
        });
        return;
      }
      // 中途拒收路径下客户端/计量腿的提前关闭是排空收尾的预期结果；
      // 422 响应由 relayUpstreamResponse 的独立管线回传，不动 res。
      if (st.rejectPhase === 'mid-body') {
        log('body_chain_end_after_mid_reject', {
          where, error: err.message, code: err.code,
          clientBytesRead: st.clientBytesRead, upstreamBytesWritten: st.upstreamBytesWritten,
          clientBodyDrained: st.clientBodyDrained,
        });
        return;
      }
      // 客户端中止/计量流错误等：若响应尚未开始，尝试 502；否则销毁。
      st.error = st.error || err.message;
      log('body_pipeline_error', { where, error: err.message, code: err.code });
      if (!res.headersSent && !settled && !res.destroyed) {
        try {
          sendJson(res, 502, { ok: false, error: 'body_forward_failed', detail: err.message, uid });
        } catch { /* 响应套接字已关闭 */ }
        finishOnce(502);
      } else if (!res.writableEnded && !res.destroyed) {
        try { res.destroy(); } catch { /* noop */ }
        finishOnce(st.upstreamStatus || st.clientStatus || 502);
      }
    };

    meter.on('error', (err) => settleChain(err, 'meter'));
    req.on('error', (err) => settleChain(err, 'req'));
    // upReq 的 error 由上方统一处理器负责（含 mid-aware 分支）。
    // 正常路径下请求全部写出（pipe 已在 req/meter 结束后调用 upReq.end()），
    // 'finish' 标记正文腿完成，供 response 事件区分正常响应与中途拒收。
    upReq.on('finish', () => { bodyPipelineDone = true; });
    req.on('end', () => { st.clientBodyDrained = true; });
  }

  // 放行后、正文仍在转发途中收到源站最终拒收（典型：源站流式校验发现格式不符
  // 回 422，且错误说明分多段发出）。修复要点：
  //   1. 立刻让 Meter 进入丢弃模式：清掉限速待发块，之后每个客户端块只计数、
  //      不再 push 给上游（已进入 upReq/内核发送缓冲的字节属于“已交给传输层”，
  //      允许到达源站）；
  //   2. meter.unpipe(upReq) 切断上游腿并移除 pipe 的 end 传播——绝不能让管线
  //      以“Content-Length=全包、实写=前缀”的截断请求去 end 上游连接，那会使
  //      源站解析失步、连接/agent 复用串流；
  //   3. req -> meter 这条腿保留：丢弃模式的 Meter 以背压读空客户端剩余正文，
  //      req 最终 complete，客户端若复用 keep-alive 连接，本次正文已排空，
  //      连接可直接承载下一个请求；
  //   4. 源站响应（状态码 + 流式错误体）由独立 pipeline(upRes, res) 逐段回传，
  //      不等待客户端传完整个包；
  //   5. 等 upRes 读完（错误说明全部收齐）后才 upReq.destroy() 清理上游套接字；
  //      该销毁只影响 proxy->origin 腿，不影响正在发往客户端的响应。
  function handleMidUploadRejection(upRes) {
    st.phase = 'mid-rejected';
    st.rejectPhase = 'mid-body';
    // 注意：st.gateWaitMs 保持“发头 -> 门控放行”的门控耗时（releaseGate 已设置），
    // 中途拒收的往返耗时单独记录到 midRejectLatencyMs，避免页面把拒收时延误显示为开传耗时。
    st.midRejectLatencyMs = st.t.upstreamResponseAt - st.t.upstreamHeaderSentAt;
    st.gateOutcome = st.gateOutcome || (st.releaseReason === 'upstream-100' ? 'continue' : 'timeout');
    if (gateTimer) clearTimeout(gateTimer);
    log('mid_upload_rejection_stop_forwarding', {
      status: upRes.statusCode,
      gateWaitMs: st.gateWaitMs,
      midRejectLatencyMs: st.midRejectLatencyMs,
      clientBytesReadAtReject: st.clientBytesRead,
      upstreamBytesWrittenAtReject: st.upstreamBytesWritten,
    });

    if (meter) meter.stopUpstream();
    if (meter) {
      try { meter.unpipe(upReq); } catch { /* noop */ }
    }
    bodyPipelineDone = true; // 上游正文腿已按拒收终止

    relayUpstreamResponse(upRes, res, st, finishOnce, { midBody: true });

    const destroyUpstream = () => {
      try { upReq.destroy(); } catch { /* noop */ }
    };
    upRes.on('end', destroyUpstream);
    upRes.on('error', destroyUpstream);
  }

  // 放行前收到拒收：转回源站状态码；丢弃（计数）客户端可能已直发的正文，
  // 但绝不向源站写正文。
  function handleEarlyRejection(upRes) {
    st.phase = 'rejected';
    st.rejectPhase = 'early';
    st.gateOutcome = 'rejected';
    st.gateWaitMs = st.t.upstreamResponseAt - st.t.upstreamHeaderSentAt;
    if (gateTimer) clearTimeout(gateTimer);
    log('early_rejection_relay', {
      status: upRes.statusCode,
      rejectLatencyMs: st.gateWaitMs,
      upstreamBytesWritten: st.upstreamBytesWritten,
    });

    // 直发客户端可能已经在发正文：排空并计数，避免 socket 背压/悬挂；
    // 这些字节只到代理，不会转发给源站。
    req.on('data', (chunk) => {
      st.clientBytesRead += chunk.length;
    });
    req.on('end', () => { /* 客户端正文读完（或被丢弃） */ });
    req.resume();

    relayUpstreamResponse(upRes, res, st, finishOnce, { early: true });
    // 响应体转发完后销毁上游请求（我们从未 end 它，也没写正文）。
    upRes.on('end', () => {
      try { upReq.destroy(); } catch { /* noop */ }
    });
  }
}

// 把源站响应（状态码 + 过滤后的头 + 体流）转回客户端，并追加代理门控标记头。
function relayUpstreamResponse(upRes, res, st, finishOnce, opts = {}) {
  const outHeaders = {};
  for (const [key, value] of Object.entries(upRes.headers)) {
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    outHeaders[key] = value;
  }
  if (st) {
    outHeaders['x-proxy-upload-id'] = st.uid;
    outHeaders['x-proxy-gate-outcome'] = st.gateOutcome || (st.releaseReason === 'upstream-100' ? 'continue' : 'timeout');
    outHeaders['x-proxy-gate-wait-ms'] = st.gateWaitMs != null ? String(st.gateWaitMs) : '';
    outHeaders['x-proxy-client-expect'] = st.clientExpect ? '1' : '0';
    outHeaders['x-proxy-client-continue-sent'] = st.clientContinueSent ? '1' : '0';
    outHeaders['x-proxy-proxy-bytes-read'] = String(st.clientBytesRead);
    outHeaders['x-proxy-upstream-bytes-written'] = String(st.upstreamBytesWritten);
    // 拒收发生阶段标记：early=门控放行前（源站实收 0）；mid-body=转发途中
    // （代理已按该响应立即切断余下正文，已提交前缀可能到达源站）。
    if (st.rejectPhase) outHeaders['x-proxy-reject-phase'] = st.rejectPhase;
    if (st.rejectPhase === 'mid-body' && st.stoppedAtUpstreamBytes != null) {
      outHeaders['x-proxy-stop-at-upstream-bytes'] = String(st.stoppedAtUpstreamBytes);
    }
  }

  res.writeHead(upRes.statusCode, outHeaders);
  pipeline(upRes, res, (err) => {
    if (st) {
      st.t.upstreamResponseEndAt = Date.now();
      st.t.clientResponseEndAt = Date.now();
    }
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'proxy', event: 'response_pipeline_error', error: err.message }));
    }
    if (finishOnce) finishOnce(upRes.statusCode);
  });
}

server.on('clientError', (err, socket) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'proxy', event: 'client_error', error: err.message }));
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  } else {
    socket.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    svc: 'proxy',
    event: 'listening',
    port: PORT,
    origin: ORIGIN_URL,
    defaultWaitMs: DEFAULT_WAIT_MS,
    maxWaitMs: MAX_WAIT_MS,
    node: process.version,
  }));
});

const shutdown = (sig) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'proxy', event: 'shutdown', signal: sig }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
