// 试传页服务（Node 内置模块、零依赖）。
//
// 职责：
//   - 托管 web/public 下的试传页面（index.html / app.js / styles.css）；
//   - POST /api/trials：按页面参数在服务端用“原始 HTTP/1.1 客户端”
//     （lib/trial-client.js，与自测共用）向分站代理发起试传。
//     浏览器无法设置 Expect/裸 TCP，所以由本服务执行真实的
//     expect / direct 两种客户端行为；页面通过轮询本 API 与代理/源站
//     的统计端点获取三方字节数。
//   - GET /api/trials/:id：任务状态、客户端已发字节、最终结果（状态码、
//     响应头、响应体、客户端计时与 SHA-256）；
//   - POST /api/trials/:id/abort：中止试传。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { runTrial, buildUploadPath } from '../../lib/trial-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = process.env.PUBLIC_DIR || path.resolve(__dirname, '../public');
const PORT = Number(process.env.WEB_PORT || 8088);
const PROXY_URL = process.env.PROXY_URL || 'http://proxy:8080';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** @type {Map<string, any>} */
const trials = new Map();

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function validateConfig(input) {
  const clientMode = input.clientMode === 'direct' ? 'direct' : 'expect';
  const originMode = ['agree', 'reject', 'bodyonly', 'badformat'].includes(input.originMode) ? input.originMode : 'agree';
  const clampInt = (v, def, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  const waitTimeoutMs = clampInt(input.waitTimeoutMs, 1500, 0, 15000);
  const agreeDelay = clampInt(input.agreeDelayMs, 400, 0, 10000);
  const sizeBytes = clampInt(input.sizeBytes, 1024 * 1024, 1024, 64 * 1024 * 1024);
  const rateBps = clampInt(input.rateBps, 256 * 1024, 0, 10 * 1024 * 1024);
  // 中途格式拒收样例参数：源站流式探针窗口与两段错误说明间隔。
  const badAtBytes = clampInt(input.badAtBytes, 64 * 1024, 1024, 16 * 1024 * 1024);
  const errSegmentDelayMs = clampInt(input.errSegmentDelayMs, 350, 0, 10000);
  let name = String(input.packageName || 'build-pkg.tar.gz').trim();
  name = name.replace(/[^\w.\-一-龥]/g, '_').slice(0, 120) || 'build-pkg.tar.gz';
  return { clientMode, originMode, waitTimeoutMs, agreeDelay, sizeBytes, rateBps, packageName: name, badAtBytes, errSegmentDelayMs };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');

  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'web', port: PORT, proxyUrl: PROXY_URL, publicDir: PUBLIC_DIR });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/trials') {
      const input = await readJsonBody(req);
      const config = validateConfig(input);
      const id = crypto.randomUUID();
      const controller = new AbortController();
      const trial = {
        id,
        config,
        state: 'running',
        clientBytes: 0,
        startedAt: Date.now(),
        finishedAt: null,
        result: null,
        error: null,
        controller,
      };
      trials.set(id, trial);

      const uploadPath = buildUploadPath({
        name: config.packageName,
        originMode: config.originMode,
        agreeDelay: config.agreeDelay,
        badAtBytes: config.badAtBytes,
        errSegmentDelayMs: config.errSegmentDelayMs,
      });

      runTrial({
        proxyUrl: PROXY_URL,
        path: uploadPath,
        uid: id,
        clientMode: config.clientMode,
        waitTimeoutMs: config.waitTimeoutMs,
        rateBps: config.rateBps,
        sizeBytes: config.sizeBytes,
        signal: controller.signal,
        onClientBytes: (n) => { trial.clientBytes = n; },
      })
        .then((result) => {
          trial.result = result;
          trial.state = result.aborted ? 'aborted' : 'done';
          trial.finishedAt = Date.now();
        })
        .catch((err) => {
          trial.state = 'error';
          trial.error = err.message;
          trial.finishedAt = Date.now();
        });

      sendJson(res, 202, { id, config, proxyUrl: PROXY_URL, path: uploadPath });
      return;
    }

    const trialMatch = url.pathname.match(/^\/api\/trials\/([\w-]+)$/);
    if (req.method === 'GET' && trialMatch) {
      const trial = trials.get(trialMatch[1]);
      if (!trial) {
        sendJson(res, 404, { ok: false, error: 'trial_not_found' });
        return;
      }
      sendJson(res, 200, {
        id: trial.id,
        config: trial.config,
        state: trial.state,
        clientBytes: trial.clientBytes,
        startedAt: trial.startedAt,
        finishedAt: trial.finishedAt,
        error: trial.error,
        result: trial.result,
      });
      return;
    }

    const abortMatch = url.pathname.match(/^\/api\/trials\/([\w-]+)\/abort$/);
    if (req.method === 'POST' && abortMatch) {
      const trial = trials.get(abortMatch[1]);
      if (!trial) {
        sendJson(res, 404, { ok: false, error: 'trial_not_found' });
        return;
      }
      trial.controller.abort();
      sendJson(res, 200, { ok: true, id: trial.id });
      return;
    }

    if (req.method === 'GET') {
      serveStatic(req, res, url.pathname);
      return;
    }

    sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err.message });
  }
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  else socket.destroy();
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(JSON.stringify({
    ts: new Date().toISOString(),
    svc: 'web',
    event: 'listening',
    port: PORT,
    proxyUrl: PROXY_URL,
    publicDir: PUBLIC_DIR,
    node: process.version,
  }));
});

const shutdown = (sig) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), svc: 'web', event: 'shutdown', signal: sig }));
  for (const t of trials.values()) t.controller.abort();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
