// 原始 HTTP/1.1 定长上传客户端（零第三方依赖）。
//
// 为什么需要它：浏览器 fetch/XHR 不允许设置 `Expect` 头，也无法控制
// “先发头、等 100、再发正文”的字节级时序。试传页后端（web 服务）与
// test/selftest.mjs 共用本模块，保证页面演示和自动化自测使用完全相同的
// 客户端行为：
//   - clientMode === 'expect'：发送 `Expect: 100-continue`，头发出后等待
//     代理的 100（或最终响应/超时），收到 100 才开始写正文；
//   - clientMode === 'direct'：不发 Expect，头发出后立即开始写正文
//     （模拟“客户端直接发正文”）。
//
// 正文按固定模式分块生成并增量计算 SHA-256，不把整个包读入内存；
// 写入遵循 backpressure（write 返回 false 时等 drain）。

import http from 'node:http';
import crypto from 'node:crypto';

const PATTERN = Buffer.from('GSB-BUILD-PKG|100-CONTINUE-GATE|0123456789ABCDEF|', 'utf8');

// 生成全局偏移 offset 处开始的 length 字节确定性载荷（第 i 字节 = PATTERN[i % len]）。
function makeChunk(offset, length) {
  const chunk = Buffer.allocUnsafe(length);
  let src = offset % PATTERN.length;
  let dst = 0;
  while (dst < length) {
    const n = Math.min(PATTERN.length - src, length - dst);
    PATTERN.copy(chunk, dst, src, src + n);
    dst += n;
    src = 0;
  }
  return chunk;
}

/**
 * 执行一次试传。
 * @param {object} cfg
 * @param {string} cfg.proxyUrl  代理基址，如 http://127.0.0.1:18080
 * @param {string} cfg.path      上传路径（含 query），如 /packages/demo.bin?mode=agree&agreeDelay=300
 * @param {'expect'|'direct'} [cfg.clientMode]
 * @param {number} [cfg.waitTimeoutMs] 代理等待源站 100 的时限（通过控制头传给代理）
 * @param {number} [cfg.rateBps]       代理 -> 源站限速（字节/秒，0 不限）
 * @param {number} [cfg.sizeBytes]     正文总字节数（Content-Length）
 * @param {number} [cfg.chunkBytes]    客户端写块大小
 * @param {string} [cfg.uid]          上传 ID（同时作为 X-Upload-Id 与统计关联键）
 * @param {(bytes:number)=>void} [cfg.onClientBytes]
 * @param {AbortSignal} [cfg.signal]
 * @returns {Promise<object>} 试传结果（永不 reject，错误体现在 ok/transportError）
 */
export function runTrial(cfg) {
  const c = {
    method: 'PUT',
    clientMode: 'expect',
    waitTimeoutMs: 1500,
    rateBps: 0,
    sizeBytes: 1024 * 1024,
    chunkBytes: 32 * 1024,
    ...cfg,
  };
  const uid = c.uid || `client-${crypto.randomUUID()}`;
  const target = new URL(c.proxyUrl);

  const headers = {
    'content-length': String(c.sizeBytes),
    'x-upload-id': uid,
    'x-proxy-wait-timeout-ms': String(c.waitTimeoutMs),
    'x-proxy-upstream-rate-bps': String(c.rateBps || 0),
    'x-trial-client-mode': c.clientMode,
  };
  if (c.clientMode === 'expect') headers.expect = '100-continue';

  return new Promise((resolve) => {
    const timing = {
      startedAt: Date.now(),
      headerSentAt: null,
      gotContinueAt: null,
      continueDelayMs: null,
      bodyStartedAt: null,
      bodyFinishedAt: null,
      responseAt: null,
      finishedAt: null,
    };
    const hash = crypto.createHash('sha256');
    const respChunks = [];
    let bytesSent = 0;
    let bodyStarted = false;
    let settled = false;
    let aborted = false;

    const req = http.request({
      hostname: target.hostname || '127.0.0.1',
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: c.path,
      method: c.method,
      headers,
    });

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      timing.finishedAt = Date.now();
      if (c.signal && typeof c.signal.removeEventListener === 'function') {
        c.signal.removeEventListener('abort', onAbort);
      }
      resolve({
        uid,
        ok: outcome.ok === true,
        aborted: outcome.aborted === true,
        transportError: outcome.error || null,
        statusCode: outcome.statusCode ?? null,
        headers: outcome.headers || {},
        bodyText: outcome.bodyText || '',
        bodyJson: outcome.bodyJson ?? null,
        client: {
          mode: c.clientMode,
          bytesSent,
          sha256: hash.digest('hex'),
          totalMs: timing.finishedAt - timing.startedAt,
          ...timing,
        },
      });
    };

    const onAbort = () => {
      aborted = true;
      try {
        req.destroy(new Error('trial aborted by user'));
      } catch {
        /* noop */
      }
    };
    if (c.signal) {
      if (c.signal.aborted) {
        onAbort();
      } else if (typeof c.signal.addEventListener === 'function') {
        c.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // 代理在放行时才会给“等待 100 的客户端”回 100；这里记录真实到达时刻。
    req.on('continue', () => {
      timing.gotContinueAt = Date.now();
      timing.continueDelayMs =
        timing.headerSentAt != null ? timing.gotContinueAt - timing.headerSentAt : null;
      if (!bodyStarted) startBody();
    });

    req.on('response', (res) => {
      timing.responseAt = Date.now();
      res.on('data', (d) => respChunks.push(d));
      res.on('end', () => {
        const bodyText = Buffer.concat(respChunks).toString('utf8');
        let bodyJson = null;
        try {
          bodyJson = JSON.parse(bodyText);
        } catch {
          bodyJson = null;
        }
        finish({ ok: true, statusCode: res.statusCode, headers: res.headers, bodyText, bodyJson });
        // 响应已完整读取；若直发模式下仍有正文在途（提前拒收场景），停止发送。
        try { req.destroy(); } catch { /* noop */ }
      });
      res.on('error', (err) => finish({ ok: false, error: `response body: ${err.message}` }));
    });

    req.on('error', (err) => {
      finish({ ok: false, aborted, error: err.message });
    });

    // 先把请求头发出去（只发头），并记录起算点。
    req.flushHeaders();
    timing.headerSentAt = Date.now();

    // 直发客户端：头一出就发正文（背压由 sendChunk 处理）。
    if (c.clientMode === 'direct') startBody();

    function startBody() {
      if (bodyStarted || aborted || settled) return;
      bodyStarted = true;
      timing.bodyStartedAt = Date.now();
      let offset = 0;

      const sendChunk = () => {
        if (aborted || settled) return;
        if (offset >= c.sizeBytes) {
          timing.bodyFinishedAt = Date.now();
          req.end();
          return;
        }
        const n = Math.min(c.chunkBytes, c.sizeBytes - offset);
        const chunk = makeChunk(offset, n);
        hash.update(chunk);
        const canContinue = req.write(chunk);
        offset += n;
        bytesSent = offset;
        if (typeof c.onClientBytes === 'function') c.onClientBytes(bytesSent);
        if (canContinue === false) {
          req.once('drain', sendChunk);
        } else {
          queueMicrotask(sendChunk);
        }
      };
      sendChunk();
    }
  });
}

// 供 CLI / 自测 / web 后端快速构造上传路径。
// badformat 模式额外携带 badAt（源站读到多少字节判定格式不符）与
// errDelay（两段错误说明之间的毫秒间隔）。
export function buildUploadPath({ name, originMode, agreeDelay, badAtBytes, errSegmentDelayMs }) {
  const u = new URLSearchParams();
  u.set('mode', originMode || 'agree');
  if (originMode === 'agree' || originMode === 'badformat') {
    u.set('agreeDelay', String(agreeDelay ?? (originMode === 'badformat' ? 150 : 300)));
  }
  if (originMode === 'badformat') {
    u.set('badAt', String(badAtBytes ?? 32 * 1024));
    u.set('errDelay', String(errSegmentDelayMs ?? 350));
  }
  return `/packages/${encodeURIComponent(name)}?${u.toString()}`;
}
