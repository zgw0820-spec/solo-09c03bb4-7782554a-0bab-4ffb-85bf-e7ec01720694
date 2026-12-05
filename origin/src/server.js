// 样例制品库（源站），Node 内置模块、零依赖。
//
// 模拟分站代理背后的构建包仓库，支持四种由 query 控制的行为：
//   mode=agree&agreeDelay=Ms  正常源站：收到带 Expect 的请求头后，延时
//                             agreeDelay 毫秒回 `100 Continue`，然后读正文、
//                             增量算 SHA-256、登记同名包，最后 200。
//   mode=reject               制品库发现同名包：在读取正文之前立即回 409，
//                             正文实收 0 字节（配合代理门控，慢链路零浪费）。
//   mode=bodyonly             旧源站：从不回 100，只等待并读取正文，读完回 200。
//   mode=badformat&badAt=B&errDelay=Ms
//                             中途格式不符：先按 agree 节奏回 100，流式读到
//                             badAt 字节（默认 32KiB）判定缺少格式标记，回 422；
//                             错误说明分两段、间隔 errDelay 毫秒 chunked 流式发出
//                             （演示“传到一半被拒收 + 错误说明流式回传”）。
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

// 已在该连接上发出过最终响应的 socket（用于 clientError 时判断能否再写 400，
// 避免中途 422 后代理断连触发的解析错误把 "400 Bad Request" 写进已发出的响应流）。
const respondedSockets = new WeakSet();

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
    errorCode: s.errorCode || null,
    badAtBytes: s.badAtBytes ?? null,
    rejectAtBytes: s.rejectAtBytes ?? null,
    segmentsSent: s.segmentsSent ?? 0,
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

  const mode = ['agree', 'reject', 'bodyonly', 'badformat'].includes(url.searchParams.get('mode'))
    ? url.searchParams.get('mode')
    : 'agree';
  let agreeDelay = Number(url.searchParams.get('agreeDelay') ?? 300);
  if (!Number.isFinite(agreeDelay) || agreeDelay < 0) agreeDelay = 300;
  agreeDelay = Math.min(agreeDelay, 30_000);

  // badformat 模式参数：流式格式探针在收到 badAt 字节后判定不符并回 422；
  // 错误说明分两段，段间间隔 errDelay 毫秒（真实流式，非一次性 JSON）。
  let badAtBytes = Number(url.searchParams.get('badAt') ?? 32 * 1024);
  if (!Number.isFinite(badAtBytes) || badAtBytes < 1) badAtBytes = 32 * 1024;
  badAtBytes = Math.min(Math.round(badAtBytes), 64 * 1024 * 1024);
  let errSegmentDelayMs = Number(url.searchParams.get('errDelay') ?? 350);
  if (!Number.isFinite(errSegmentDelayMs) || errSegmentDelayMs < 0) errSegmentDelayMs = 350;
  errSegmentDelayMs = Math.min(Math.round(errSegmentDelayMs), 10_000);

  const uid = String(req.headers['x-upload-id'] || `origin-${crypto.randomUUID()}`);
  const session = {
    uid,
    name,
    mode,
    agreeDelay,
    badAtBytes: mode === 'badformat' ? badAtBytes : null,
    errSegmentDelayMs: mode === 'badformat' ? errSegmentDelayMs : null,
    phase: 'headers',
    bytesRead: 0,
    sha256: null,
    registryHit: registry.has(name),
    status: null,
    error: null,
    errorCode: null,
    rejectAtBytes: null,
    segmentsSent: 0,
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
    session.errorCode = 'package_exists';
    session.t.responseAt = Date.now();
    respondedSockets.add(req.socket);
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

  // ---------- 模式：中途格式不符（收到部分构建包后回 422，错误说明分两段流式发出） ----------
  if (mode === 'badformat') {
    const badHash = crypto.createHash('sha256');
    let continueTimer = null;
    let segmentTimer = null;
    let rejected = false;

    const sendBadFormatRejection = (atBytes) => {
      if (rejected) return;
      rejected = true;
      session.phase = 'bad-format-rejected';
      session.status = 422;
      session.errorCode = 'bad_format';
      session.rejectAtBytes = atBytes;
      session.t.responseAt = Date.now();
      if (continueTimer) clearTimeout(continueTimer);
      respondedSockets.add(req.socket);

      const declaredLength = Number(req.headers['content-length']);
      const seg1 =
        `【构建包格式校验失败 · 错误说明 1/2】\n` +
        `错误码：bad_format（HTTP 422 Unprocessable Entity）\n` +
        `上传会话：${uid}　包名：${name}\n` +
        `源站边收边校验：在已接收 ${atBytes} 字节（格式探针窗口 badAt=${badAtBytes} 字节）时判定构建包格式不符——` +
        `缺少制品库要求的格式标记 \`GSB-PKG-FORMAT=v2\`（魔数/清单不匹配）。\n` +
        `请求声明总长度：${Number.isFinite(declaredLength) ? declaredLength : '未知'} 字节；` +
        `判定时刻源站实收 ${atBytes} 字节，余下正文已无必要继续传输。\n` +
        `代理收到本最终响应后应立即停止向慢链路上送剩余正文（已交给传输层的在途字节允许到达），并把本说明流式转回客户端。\n`;

      // 不设 Content-Length：两段分别 write + 延时，Node 以 chunked 编码逐段 flush，
      // 代理 pipeline 逐段透传，客户端在包未传完时即可读到状态码与说明。
      res.writeHead(422, corsHeaders({
        'content-type': 'text/plain; charset=utf-8',
        'x-origin-gate': 'mid-body-reject',
        'x-origin-error-code': 'bad_format',
        'x-origin-bytes-read': String(atBytes),
        'x-origin-reject-at-bytes': String(badAtBytes),
        'x-origin-segments': '2',
      }));
      res.write(seg1);
      session.segmentsSent = 1;
      log('bad_format_422_segment1', { uid, name, atBytes, badAtBytes, seg1Chars: seg1.length });

      segmentTimer = setTimeout(() => {
        const seg2 =
          `【错误说明 2/2 · 诊断与处置建议】\n` +
          `诊断：试传台载荷是确定性演示数据流（前缀形如 GSB-BUILD-PKG|100-CONTINUE-GATE|…），` +
          `不含 \`GSB-PKG-FORMAT=v2\` 格式头；源站在探针窗口内未发现合法格式标记即拒收。` +
          `由于网络/代理在途，源站最终统计的实收字节可能比判定时刻的 ${atBytes} 略多（即“已交给传输层”的字节）。\n` +
          `建议：1) 在构建产物起始处写入正确的格式魔数与版本清单后重新打包；` +
          `2) 若问题本质是同名包冲突，改用 mode=reject 的“正文前 409”路径，可做到源站实收 0 字节；` +
          `3) 代理侧应在收到 422 的同一刻切断上游正文转发并复用/排空客户端连接。\n` +
          `本说明共分两段、段间间隔 ${errSegmentDelayMs} ms 流式发出；客户端无需传完整个包即可读全以上说明。\n`;
        res.write(seg2);
        session.segmentsSent = 2;
        log('bad_format_422_segment2', { uid, seg2Chars: seg2.length });
        res.end();
      }, errSegmentDelayMs);
      if (typeof segmentTimer.unref === 'function') segmentTimer.unref();
    };

    // 与 agree 相同的 100 协商节奏：代理门控收到 100（或超时）后放行正文，
    // 本模式据此真实复现“放行转发到一半才被源站拒收”。
    session.phase = 'reading';
    continueTimer = setTimeout(() => {
      session.t.continueAt = Date.now();
      if (!res.writableEnded && !res.headersSent) {
        res.writeContinue();
        log('send_100_continue', { uid, afterHeaderMs: session.t.continueAt - session.t.headersAt, mode: 'badformat' });
      }
    }, agreeDelay);
    if (typeof continueTimer.unref === 'function') continueTimer.unref();

    req.on('data', (chunk) => {
      session.bytesRead += chunk.length;
      badHash.update(chunk);
      if (!rejected && session.bytesRead >= badAtBytes) {
        sendBadFormatRejection(session.bytesRead);
      }
    });
    req.on('end', () => {
      session.sha256 = badHash.digest('hex');
      session.t.bodyEndAt = Date.now();
      log('badformat_request_body_end', { uid, bytesRead: session.bytesRead, rejected });
    });
    req.on('error', (err) => {
      session.error = err.message;
      log('request_body_error', { uid, mode: 'badformat', error: err.message, code: err.code });
    });
    res.on('finish', finalizeSession);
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
    respondedSockets.add(req.socket);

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
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'origin', event: 'client_error', error: err.message, code: err.code }));
  // 中途 422 后代理切断/关闭上游连接可能产生解析层 EOF 错误；该连接上响应
  // （含两段错误说明）已经发出，绝不能再写 400 字节污染响应流，直接销毁。
  if (socket.writable && !respondedSockets.has(socket)) {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  } else {
    socket.destroy();
  }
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
