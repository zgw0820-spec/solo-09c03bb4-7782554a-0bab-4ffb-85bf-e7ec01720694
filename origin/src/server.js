// 样例制品库（源站），Node 内置模块、零依赖。
//
// 模拟分站代理背后的构建包仓库，支持三种由 query 控制的行为：
//   mode=agree&agreeDelay=Ms  正常源站：收到带 Expect 的请求头后，延时
//                             agreeDelay 毫秒回 `100 Continue`，然后读正文、
//                             增量算 SHA-256、登记同名包，最后 200。
//   mode=reject               制品库发现同名包：在读取正文之前立即回 409，
//                             正文实收 0 字节（配合代理门控，慢链路零浪费）。
//   mode=bodyonly             旧源站：从不回 100，只等待并读取正文，读完回 200。
//
// 注意：Node 的 http.Server 在没有 checkContinue 监听器时会对 Expect 请求
// 自动回 100。这里显式监听 checkContinue 并自行决定何时 writeContinue，
// 才能真实模拟“延时同意”和“只等正文”的旧源站。
//
// 可观测：GET /__origin/stats?uid=... 实时/末次上传字节数与时刻。

import http from 'node:http';
import crypto from 'node:crypto';

const PORT = Number(process.env.ORIGIN_PORT || 9000);
const SEED_NAMES = (process.env.SEED_PACKAGE_NAMES || 'existing-pkg.bin,gsb-base-1.0.0.tar.gz')
  .split(',').map((s) => s.trim()).filter(Boolean);

// 内存制品登记册：预置“已存在的同名包”，重启清空（演示用途）。
const registry = new Map();
for (const name of SEED_NAMES) {
  registry.set(name, { name, bytes: 0, sha256: null, seeded: true, at: Date.now() });
}

/** @type {object|null} 当前正在处理的上传会话 */
let current = null;
/** @type {object[]} 已结束会话快照 */
const history = [];
const HISTORY_CAP = 50;

function snap(s) {
  return {
    uid: s.uid,
    name: s.name,
    mode: s.mode,
    agreeDelay: s.agreeDelay,
    phase: s.phase,
    bytesRead: s.bytesRead,
    sha256: s.sha256,
    registryHit: s.registryHit,
    status: s.status,
    error: s.error,
    t: { ...s.t },
  };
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

const server = http.createServer((req, res) => {
  route(req, res);
});

// 所有经代理的上传都带 Expect: 100-continue，因此上传走这里；
// 统计/健康等普通 GET 走 createServer 的 request。
server.on('checkContinue', (req, res) => {
  route(req, res);
});

function route(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const log = (event, extra = {}) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'origin', event, ...extra }));
  };

  if (req.method === 'OPTIONS' && url.pathname.startsWith('/__origin/')) {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  if (url.pathname === '/__origin/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, service: 'origin', port: PORT, registrySize: registry.size, node: process.version });
    return;
  }

  if (url.pathname === '/__origin/stats' && req.method === 'GET') {
    const uid = url.searchParams.get('uid');
    if (uid) {
      if (current && current.uid === uid) {
        sendJson(res, 200, { found: true, state: 'active', upload: snap(current) });
        return;
      }
      const done = history.find((h) => h.uid === uid);
      sendJson(res, done ? 200 : 404, { found: Boolean(done), state: done ? 'finished' : 'unknown', upload: done || null });
      return;
    }
    sendJson(res, 200, { current: current ? snap(current) : null, history: history.slice(-20) });
    return;
  }

  if (url.pathname === '/__origin/packages' && req.method === 'GET') {
    sendJson(res, 200, { packages: [...registry.values()].map((p) => ({ ...p })) });
    return;
  }

  // 上传路由：PUT /packages/<name> 或 POST /upload?name=<name>
  let name = null;
  const pkgMatch = url.pathname.match(/^\/packages\/([^/]+)$/);
  if (pkgMatch) {
    name = decodeURIComponent(pkgMatch[1]);
  } else if (url.pathname === '/upload') {
    name = url.searchParams.get('name');
  }

  const isUploadMethod = ['PUT', 'POST'].includes(req.method);
  if (!name || !isUploadMethod) {
    sendJson(res, 404, { ok: false, error: 'not_found', detail: `无此路径：${req.method} ${url.pathname}（上传用 PUT /packages/<name>）` });
    return;
  }

  const mode = ['agree', 'reject', 'bodyonly'].includes(url.searchParams.get('mode'))
    ? url.searchParams.get('mode')
    : 'agree';
  let agreeDelay = Number(url.searchParams.get('agreeDelay') ?? 300);
  if (!Number.isFinite(agreeDelay) || agreeDelay < 0) agreeDelay = 300;
  agreeDelay = Math.min(agreeDelay, 30_000);

  const uid = String(req.headers['x-upload-id'] || `origin-${crypto.randomUUID()}`);
  const session = {
    uid,
    name,
    mode,
    agreeDelay,
    phase: 'headers',
    bytesRead: 0,
    sha256: null,
    registryHit: registry.has(name),
    status: null,
    error: null,
    t: { headersAt: Date.now(), continueAt: null, bodyEndAt: null, responseAt: null, finishedAt: null },
  };
  current = session;
  log('upload_headers', { uid, name, mode, agreeDelay, expect: req.headers.expect || null, registryHit: session.registryHit });

  const finalizeSession = () => {
    session.t.finishedAt = Date.now();
    const s = snap(session);
    history.push(s);
    while (history.length > HISTORY_CAP) history.shift();
    if (current === session) current = null;
  };

  // ---------- 模式：提前拒收（同名包，正文前退回） ----------
  if (mode === 'reject') {
    session.phase = 'rejected';
    session.status = 409;
    session.t.responseAt = Date.now();
    const reason = session.registryHit ? 'package_exists' : 'early_reject_test';
    const existing = registry.get(name);
    const payload = {
      ok: false,
      error: 'package_exists',
      reason,
      uid,
      name,
      mode,
      message: '制品库发现同名构建包，在接收正文之前拒绝上传（代理门控保证源站实收正文为 0 字节）。',
      existing: existing ? { name: existing.name, seeded: Boolean(existing.seeded), bytes: existing.bytes } : null,
      rejectLatencyMs: session.t.responseAt - session.t.headersAt,
    };
    const body = JSON.stringify(payload);
    res.writeHead(409, corsHeaders({
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'x-origin-gate': 'early-reject',
      'x-origin-bytes-read': '0',
    }));
    res.end(body);
    log('early_reject_409', { uid, name, reason, bytesRead: 0 });
    res.on('finish', finalizeSession);
    // 不读取 req 正文；代理在收到 409 后不会向本连接写正文并会销毁上游请求。
    req.on('error', () => { /* 代理侧销毁连接属正常 */ });
    return;
  }

  // ---------- 正文读取（agree / bodyonly 共用） ----------
  const hash = crypto.createHash('sha256');
  let bodyTimer = null;

  const startReading = () => {
    if (session.phase === 'reading' || session.phase === 'done') return;
    session.phase = 'reading';
    req.on('data', (chunk) => {
      session.bytesRead += chunk.length;
      hash.update(chunk);
    });
    req.on('end', () => {
      session.sha256 = hash.digest('hex');
      session.t.bodyEndAt = Date.now();
      if (bodyTimer) clearTimeout(bodyTimer);
      finishSuccess();
    });
    req.on('error', (err) => {
      session.error = err.message;
      log('request_body_error', { uid, error: err.message });
    });
  };

  const finishSuccess = () => {
    if (session.phase === 'done') return;
    session.phase = 'done';
    session.status = 200;
    session.t.responseAt = Date.now();

    // 登记（演示：同名再次上传会覆盖元数据；reject 模式才模拟冲突退回）。
    registry.set(name, {
      name,
      bytes: session.bytesRead,
      sha256: session.sha256,
      seeded: false,
      at: Date.now(),
    });

    const payload = {
      ok: true,
      service: 'origin',
      uid,
      name,
      mode,
      agreeDelay,
      bytesRead: session.bytesRead,
      sha256: session.sha256,
      continueSent: session.t.continueAt != null,
      timings: {
        headersAt: session.t.headersAt,
        continueAt: session.t.continueAt,
        continueAfterHeaderMs: session.t.continueAt != null ? session.t.continueAt - session.t.headersAt : null,
        bodyEndAt: session.t.bodyEndAt,
        bodyReadMs: session.t.bodyEndAt - session.t.headersAt,
        responseAt: session.t.responseAt,
      },
    };
    const body = JSON.stringify(payload);
    res.writeHead(200, corsHeaders({
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'x-origin-bytes-read': String(session.bytesRead),
      'x-origin-sha256': session.sha256,
    }));
    res.end(body);
    log('upload_success', { uid, name, bytes: session.bytesRead, sha256: session.sha256 });
    res.on('finish', finalizeSession);
  };

  if (mode === 'bodyonly') {
    // 旧源站：不发送 100，直接等正文。代理超时放行后正文才会到达。
    session.phase = 'waiting-body-only';
    log('bodyonly_waiting_without_100', { uid, name });
    startReading();
    return;
  }

  // mode === 'agree'：延时后发 100（若最终响应已先行发出则不再发）。
  session.phase = 'waiting-agree-delay';
  startReading(); // 先挂上读取；正文在代理放行前不会到达
  bodyTimer = setTimeout(() => {
    session.t.continueAt = Date.now();
    if (!res.writableEnded && !res.headersSent) {
      res.writeContinue();
      log('send_100_continue', { uid, afterHeaderMs: session.t.continueAt - session.t.headersAt });
    } else {
      log('skip_late_100_response_already_sent', { uid });
    }
  }, agreeDelay);
  if (typeof bodyTimer.unref === 'function') bodyTimer.unref();
}

server.on('clientError', (err, socket) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'origin', event: 'client_error', error: err.message }));
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  else socket.destroy();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    svc: 'origin',
    event: 'listening',
    port: PORT,
    seedNames: SEED_NAMES,
    node: process.version,
  }));
});

const shutdown = (sig) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'origin', event: 'shutdown', signal: sig }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
