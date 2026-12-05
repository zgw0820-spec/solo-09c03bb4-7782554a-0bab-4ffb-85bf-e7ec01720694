#!/usr/bin/env node
// 关键流程自测：
//   默认自行拉起 origin / proxy / web 三个宿主进程（与容器内同一份代码）；
//   若设置 PROXY_URL（如指向 docker compose 映射端口），则只对外部栈发请求。
//
// 运行：node test/selftest.mjs
//   PROXY_URL=http://127.0.0.1:18080 ORIGIN_URL=http://127.0.0.1:19000 WEB_URL=http://127.0.0.1:18088 node test/selftest.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import http from 'node:http';
import { runTrial, buildUploadPath } from '../lib/trial-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROXY_PORT = Number(process.env.SELFTEST_PROXY_PORT || 18080);
const ORIGIN_PORT = Number(process.env.SELFTEST_ORIGIN_PORT || 19000);
const WEB_PORT = Number(process.env.SELFTEST_WEB_PORT || 18088);

const PROXY_URL = process.env.PROXY_URL || `http://127.0.0.1:${PROXY_PORT}`;
const ORIGIN_URL = process.env.ORIGIN_URL || `http://127.0.0.1:${ORIGIN_PORT}`;
const WEB_URL = process.env.WEB_URL || `http://127.0.0.1:${WEB_PORT}`;
// 显式给了 PROXY_URL 就认为是外部栈；否则先探测默认端口上是否已有栈
// （例如 docker compose 或 scripts/run-local.sh 已启动），有则直接测，
// 没有才自行拉起子进程。
let shouldSpawn = !process.env.PROXY_URL;

async function stackAlreadyUp() {
  const probes = [
    waitHealth(ORIGIN_URL, '/__origin/health', 800),
    waitHealth(PROXY_URL, '/__proxy/health', 800),
    waitHealth(WEB_URL, '/api/health', 800),
  ];
  const results = await Promise.all(probes);
  return results.every(Boolean);
}

const KIB = 1024;
const MIB = 1024 * 1024;

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? `  -> ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(base, healthPath, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      const r = await fetch(`${base}${healthPath}`, { signal: ctrl.signal });
      clearTimeout(t);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
}

async function getJson(url) {
  try {
    const r = await fetch(url);
    return { status: r.status, json: await r.json().catch(() => null) };
  } catch (err) {
    return { status: 0, json: null, error: err.message };
  }
}

async function proxyUpload(uid) {
  const r = await getJson(`${PROXY_URL}/__proxy/stats?uid=${encodeURIComponent(uid)}`);
  return r.json?.upload || null;
}
async function originUpload(uid) {
  const r = await getJson(`${ORIGIN_URL}/__origin/stats?uid=${encodeURIComponent(uid)}`);
  return r.json?.upload || null;
}

function spawnService(label, script, env, extraArgs = []) {
  const child = spawn(process.execPath, [...extraArgs, script], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const prefix = `[${label}] `;
  child.stdout.on('data', (d) => process.stdout.write(prefix + d.toString().split('\n').filter(Boolean).join(`\n${prefix}\n`) + '\n'));
  child.stderr.on('data', (d) => process.stderr.write(prefix + d.toString().split('\n').filter(Boolean).join(`\n${prefix}!`) + '\n'));
  child.on('exit', (code, signal) => {
    if (code !== 0 && signal !== 'SIGTERM') console.log(`${prefix}exited code=${code} signal=${signal}`);
  });
  return child;
}

// 裸 chunked 请求：代理应拒绝且不转发。
function rawChunkedUpload(uid) {
  return new Promise((resolve) => {
    const u = new URL(PROXY_URL);
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      method: 'PUT',
      path: '/packages/chunked-only.bin',
      headers: { 'transfer-encoding': 'chunked', 'x-upload-id': uid },
    });
    let text = '';
    req.on('response', (res) => {
      res.on('data', (d) => { text += d.toString(); });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', (err) => resolve({ status: 0, body: err.message }));
    req.write(Buffer.from('abcdefghij'));
    req.end(Buffer.from('klmnopqrst'));
  });
}

async function runTrialCase(label, opts) {
  const uid = opts.uid || `${label}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const path = buildUploadPath({
    name: opts.name || 'selftest-pkg.bin',
    originMode: opts.originMode,
    agreeDelay: opts.agreeDelay,
    badAtBytes: opts.badAtBytes,
    errSegmentDelayMs: opts.errSegmentDelayMs,
  });
  const t0 = Date.now();
  const result = await runTrial({
    proxyUrl: PROXY_URL,
    path,
    uid,
    clientMode: opts.clientMode || 'expect',
    waitTimeoutMs: opts.waitTimeoutMs ?? 2000,
    rateBps: opts.rateBps ?? 0,
    sizeBytes: opts.sizeBytes ?? 256 * KIB,
    onClientBytes: opts.onClientBytes,
  });
  const wallMs = Date.now() - t0;
  // 给统计快照一点点落盘时间（响应结束时代理已 pushHistory，通常立即可见）
  await sleep(120);
  const p = await proxyUpload(uid);
  const o = await originUpload(uid);
  return { uid, result, proxy: p, origin: o, wallMs };
}

// 裸 keep-alive 客户端：慢节奏发正文、并发收两段 422；响应读完且正文发完后，
// 在同一条连接上再发 GET，验证代理已排空本次剩余正文、连接可复用。
function midRejectKeepAliveProbe(uid, opts = {}) {
  const size = opts.sizeBytes ?? 512 * KIB;
  const badAt = opts.badAtBytes ?? 64 * KIB;
  const errDelay = opts.errSegmentDelayMs ?? 300;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  return new Promise((resolve) => {
    const u = new URL(PROXY_URL);
    const t0 = Date.now();
    const probe = {
      uid, status: null, body: '', chunkTimes: [], segment1At: null, segment2At: null,
      sentAtRespEnd: null, reuseStatus: null, reuseBody: null, error: null,
    };
    let sent = 0;
    let settled = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      try { agent.destroy(); } catch { /* noop */ }
      resolve({ ...probe, ...extra });
    };
    const timer = setTimeout(() => finish({ error: 'probe timeout' }), 20000);
    if (typeof timer.unref === 'function') timer.unref();

    const req = http.request({
      hostname: u.hostname || '127.0.0.1',
      port: u.port || 80,
      method: 'PUT',
      path: `/packages/t10-mid-reuse.bin?mode=badformat&agreeDelay=100&badAt=${badAt}&errDelay=${errDelay}`,
      headers: { 'content-length': String(size), 'x-upload-id': uid, 'x-proxy-wait-timeout-ms': '3000' },
      agent,
    });

    req.on('socket', (socket) => {
      socket.on('error', () => { /* 复用/收尾阶段的重置由响应断言覆盖 */ });
    });
    req.on('response', (res) => {
      probe.status = res.statusCode;
      const chunks = [];
      res.on('data', (d) => {
        chunks.push(d);
        const at = Date.now() - t0;
        probe.chunkTimes.push(at);
        const text = d.toString('utf8');
        if (text.includes('错误说明 1/2') && probe.segment1At == null) probe.segment1At = at;
        if (text.includes('错误说明 2/2') && probe.segment2At == null) probe.segment2At = at;
      });
      res.on('end', () => {
        probe.body = Buffer.concat(chunks).toString('utf8');
        probe.sentAtRespEnd = sent;
      });
      res.on('error', (err) => finish({ error: `response: ${err.message}` }));
    });
    req.on('error', (err) => {
      // 响应已完整后客户端侧的连接重置不影响结论；未收到响应则记为失败。
      if (probe.status == null) finish({ error: `request: ${err.code} ${err.message}` });
    });

    req.flushHeaders();
    const chunk = 8 * KIB;
    const pump = () => {
      if (settled) return;
      if (sent >= size) {
        try { req.end(); } catch { /* noop */ }
        return;
      }
      const n = Math.min(chunk, size - sent);
      const ok = req.write(Buffer.alloc(n, 0x42));
      sent += n;
      if (ok === false) req.once('drain', () => setTimeout(pump, 10));
      else setTimeout(pump, 30); // ~270 KiB/s 的慢客户端
    };
    pump();

    // 等正文全部写出后，在同一 keep-alive agent 上发复用 GET。
    const waitSent = setInterval(() => {
      if (sent >= size) {
        clearInterval(waitSent);
        setTimeout(() => {
          if (settled) return;
          const g = http.request({
            hostname: u.hostname || '127.0.0.1', port: u.port || 80,
            method: 'GET', path: '/__proxy/health', agent,
          }, (gr) => {
            let b = '';
            gr.on('data', (d) => { b += d; });
            gr.on('end', () => { probe.reuseStatus = gr.statusCode; probe.reuseBody = b; finish(); });
          });
          g.on('error', (err) => finish({ error: `reuse GET: ${err.code} ${err.message}` }));
          g.end();
        }, 300);
      }
    }, 20);
  });
}

// 裸 Connection: close 客户端：慢发正文、收完两段 422，验证“关连接也要等响应发完”。
function midRejectCloseProbe(uid, opts = {}) {
  const size = opts.sizeBytes ?? 128 * KIB;
  const badAt = opts.badAtBytes ?? 16 * KIB;
  const errDelay = opts.errSegmentDelayMs ?? 150;
  return new Promise((resolve) => {
    const u = new URL(PROXY_URL);
    const t0 = Date.now();
    const probe = { uid, status: null, body: '', respEndAt: null, socketCloseAt: null, connectionHeader: null, error: null };
    let settled = false;
    const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(probe); } };
    const timer = setTimeout(() => { probe.error = 'probe timeout'; finish(); }, 15000);
    if (typeof timer.unref === 'function') timer.unref();

    const req = http.request({
      hostname: u.hostname || '127.0.0.1', port: u.port || 80,
      method: 'PUT',
      path: `/packages/t11-close.bin?mode=badformat&agreeDelay=50&badAt=${badAt}&errDelay=${errDelay}`,
      headers: {
        'content-length': String(size),
        'x-upload-id': uid,
        connection: 'close',
        'x-proxy-wait-timeout-ms': '3000',
      },
    });
    req.on('socket', (socket) => {
      socket.on('close', () => { probe.socketCloseAt = Date.now() - t0; });
    });
    req.on('response', (res) => {
      probe.status = res.statusCode;
      probe.connectionHeader = res.headers.connection || null;
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        probe.body = Buffer.concat(chunks).toString('utf8');
        probe.respEndAt = Date.now() - t0;
      });
      res.on('error', () => { /* 关连接阶段的重置无妨 */ });
    });
    req.on('error', () => { /* 响应完整后 RST 属 Connection: close 收尾 */ });
    req.flushHeaders();
    const chunk = 8 * KIB;
    let sent = 0;
    const pump = () => {
      if (settled) return;
      if (sent >= size) { try { req.end(); } catch { /* noop */ } return; }
      const n = Math.min(chunk, size - sent);
      const ok = req.write(Buffer.alloc(n, 0x43));
      sent += n;
      if (ok === false) req.once('drain', () => setTimeout(pump, 5));
      else setTimeout(pump, 20);
    };
    pump();
    // 响应读完后等服务端关闭连接（Connection: close），最多 4s。
    const closeWait = setInterval(() => {
      if (probe.socketCloseAt != null || probe.respEndAt != null && probe.socketCloseAt != null) {
        clearInterval(closeWait);
        setTimeout(finish, 100);
      }
    }, 30);
    setTimeout(() => { clearInterval(closeWait); finish(); }, 6000);
  });
}

async function scenarios() {
  console.log('\n=== T1 等待 100 客户端 + 正常源站（200ms 同意）：源站 100 放行 ===');
  {
    const c = await runTrialCase('t1', { clientMode: 'expect', originMode: 'agree', agreeDelay: 200, waitTimeoutMs: 3000, sizeBytes: 256 * KIB });
    const r = c.result;
    check('传输成功 HTTP 200', r.statusCode === 200, `status=${r.statusCode} err=${r.transportError}`);
    check('响应体为源站 JSON 且字节数正确', r.bodyJson?.bytesRead === 256 * KIB, `body=${JSON.stringify(r.bodyJson)?.slice(0, 200)}`);
    check('客户端与源站 SHA-256 一致（正文原样）', r.bodyJson?.sha256 === r.client.sha256 && r.client.bytesSent === 256 * KIB);
    check('expect 客户端确实收到 100 后才发正文', r.client.gotContinueAt != null && r.client.continueDelayMs >= 120 && r.client.continueDelayMs < 1500, `continueDelay=${r.client.continueDelayMs}`);
    check('代理门控结果=continue 且开传耗时≈200ms', c.proxy?.gateOutcome === 'continue' && c.proxy.gateWaitMs >= 100 && c.proxy.gateWaitMs < 1200, `outcome=${c.proxy?.gateOutcome} wait=${c.proxy?.gateWaitMs}`);
    check('代理向客户端回了 100', c.proxy?.clientContinueSent === true);
    check('代理读到/转发字节=包长', c.proxy?.clientBytesRead === 256 * KIB && c.proxy?.upstreamBytesWritten === 256 * KIB, `cr=${c.proxy?.clientBytesRead} uw=${c.proxy?.upstreamBytesWritten}`);
    check('源站读到字节=包长且回了 100', c.origin?.bytesRead === 256 * KIB && c.origin?.t?.continueAt != null, `ob=${c.origin?.bytesRead}`);
    check('响应头携带门控标记且无拒收阶段标记（正常响应不误判中途拒收）', r.headers['x-proxy-gate-outcome'] === 'continue' && Number(r.headers['x-proxy-gate-wait-ms']) > 0 && !r.headers['x-proxy-reject-phase'], JSON.stringify({ outcome: r.headers['x-proxy-gate-outcome'], rejectPhase: r.headers['x-proxy-reject-phase'] }));
    console.log(`    实测：开传耗时 ${c.proxy?.gateWaitMs}ms，客户端收到100 ${r.client.continueDelayMs}ms，总耗时 ${c.wallMs}ms`);
  }

  console.log('\n=== T2 直发客户端（无 Expect）+ 正常源站：代理仍对源站带 Expect ===');
  {
    const c = await runTrialCase('t2', { clientMode: 'direct', originMode: 'agree', agreeDelay: 150, waitTimeoutMs: 3000, sizeBytes: 128 * KIB });
    const r = c.result;
    check('直发上传 HTTP 200', r.statusCode === 200, `status=${r.statusCode}`);
    check('直发客户端未收到 100', r.client.gotContinueAt == null, `got=${r.client.gotContinueAt}`);
    check('代理识别为非 expect 客户端且未向客户端回 100', c.proxy?.clientExpect === false && c.proxy?.clientContinueSent === false);
    check('代理对源站仍按 100 放行（outcome=continue）', c.proxy?.gateOutcome === 'continue');
    check('字节与哈希一致', r.bodyJson?.bytesRead === 128 * KIB && r.bodyJson?.sha256 === r.client.sha256);
    check('代理统计字节正确', c.proxy?.clientBytesRead === 128 * KIB && c.proxy?.upstreamBytesWritten === 128 * KIB);
    console.log(`    实测：开传耗时 ${c.proxy?.gateWaitMs}ms，总耗时 ${c.wallMs}ms`);
  }

  console.log('\n=== T3 expect 客户端 + 提前拒收（预置同名包 existing-pkg.bin）：正文前退回，源站 0 字节 ===');
  {
    const c = await runTrialCase('t3', { clientMode: 'expect', originMode: 'reject', name: 'existing-pkg.bin', waitTimeoutMs: 3000, sizeBytes: 1 * MIB });
    const r = c.result;
    check('转回源站状态码 409', r.statusCode === 409, `status=${r.statusCode} body=${r.bodyText?.slice(0, 160)}`);
    check('拒收原因 package_exists（同名）', r.bodyJson?.error === 'package_exists' && r.bodyJson?.reason === 'package_exists', JSON.stringify(r.bodyJson));
    check('expect 客户端没有收到 100（直接收到最终响应）', r.client.gotContinueAt == null);
    check('代理门控结果=rejected', c.proxy?.gateOutcome === 'rejected', `outcome=${c.proxy?.gateOutcome}`);
    check('代理未向源站写任何正文（upstreamBytesWritten=0）', c.proxy?.upstreamBytesWritten === 0, `uw=${c.proxy?.upstreamBytesWritten}`);
    check('源站实收正文 0 字节且阶段 rejected', c.origin?.bytesRead === 0 && c.origin?.phase === 'rejected', `ob=${c.origin?.bytesRead} phase=${c.origin?.phase}`);
    check('响应头标记 rejected', r.headers['x-proxy-gate-outcome'] === 'rejected');
    console.log(`    实测：拒收往返耗时 ${c.proxy?.gateWaitMs}ms，代理读客户端=${c.proxy?.clientBytesRead}B，代理写源站=${c.proxy?.upstreamBytesWritten}B，源站读=${c.origin?.bytesRead}B`);
  }

  console.log('\n=== T3b 直发客户端 + 提前拒收：客户端虽直接发正文，源站仍 0 字节 ===');
  {
    const c = await runTrialCase('t3b', { clientMode: 'direct', originMode: 'reject', name: 'direct-reject.bin', waitTimeoutMs: 3000, sizeBytes: 1 * MIB });
    const r = c.result;
    check('直发场景也转回 409', r.statusCode === 409, `status=${r.statusCode}`);
    check('代理对源站写入为 0', c.proxy?.upstreamBytesWritten === 0, `uw=${c.proxy?.upstreamBytesWritten}`);
    check('源站读取为 0', c.origin?.bytesRead === 0, `ob=${c.origin?.bytesRead}`);
    check('门控结果 rejected', c.proxy?.gateOutcome === 'rejected');
    console.log(`    实测：代理从直发客户端排空/读到 ${c.proxy?.clientBytesRead}B（仅到代理），源站 0B`);
  }

  console.log('\n=== T4 expect 客户端 + 只等正文的旧源站：超时放行，成功送达 ===');
  {
    const c = await runTrialCase('t4', { clientMode: 'expect', originMode: 'bodyonly', waitTimeoutMs: 250, sizeBytes: 256 * KIB });
    const r = c.result;
    check('旧源站路径 HTTP 200', r.statusCode === 200, `status=${r.statusCode}`);
    check('代理按超时放行（outcome=timeout）', c.proxy?.gateOutcome === 'timeout' && c.proxy?.releaseReason === 'timeout', `outcome=${c.proxy?.gateOutcome}`);
    check('开传耗时≈等待时限 250ms（容差）', c.proxy?.gateWaitMs >= 180 && c.proxy?.gateWaitMs < 1500, `wait=${c.proxy?.gateWaitMs}`);
    check('客户端在放行时才收到 100（≈时限）', r.client.continueDelayMs != null && r.client.continueDelayMs >= 150 && r.client.continueDelayMs < 1500, `cd=${r.client.continueDelayMs}`);
    check('旧源站从未发 100', c.origin?.t?.continueAt == null);
    check('字节与哈希一致', r.bodyJson?.bytesRead === 256 * KIB && r.bodyJson?.sha256 === r.client.sha256);
    console.log(`    实测：开传耗时 ${c.proxy?.gateWaitMs}ms，客户端100延迟 ${r.client.continueDelayMs}ms`);
  }

  console.log('\n=== T5 同意延时 > 等待时限 + 限速大一点的包：超时先放行，迟到 100 只忽略、正文只传一遍 ===');
  {
    const size = 512 * KIB;
    const c = await runTrialCase('t5', { clientMode: 'expect', originMode: 'agree', agreeDelay: 900, waitTimeoutMs: 200, rateBps: 256 * KIB, sizeBytes: size });
    const r = c.result;
    check('最终 HTTP 200', r.statusCode === 200, `status=${r.statusCode}`);
    check('先按超时放行', c.proxy?.gateOutcome === 'timeout', `outcome=${c.proxy?.gateOutcome}`);
    check('客户端收到的 100 来自超时放行（<600ms，而非 900ms 同意延时）', r.client.continueDelayMs != null && r.client.continueDelayMs < 600, `cd=${r.client.continueDelayMs}`);
    check('代理记录了迟到的源站 100', c.proxy?.t?.lateUpstreamContinueAt != null && c.proxy?.t?.upstreamContinueAt != null, JSON.stringify(c.proxy?.t));
    const lateAfter = c.proxy?.t?.lateUpstreamContinueAt - c.proxy?.t?.releaseAt;
    check('迟到 100 发生在放行之后（>200ms）', lateAfter > 200, `lateAfterRelease=${lateAfter}ms`);
    check('正文只传一遍：代理读/写均=包长', c.proxy?.clientBytesRead === size && c.proxy?.upstreamBytesWritten === size, `cr=${c.proxy?.clientBytesRead} uw=${c.proxy?.upstreamBytesWritten}`);
    check('源站实收恰好=包长（无重复）且哈希一致', c.origin?.bytesRead === size && c.origin?.sha256 === r.client.sha256, `ob=${c.origin?.bytesRead}`);
    console.log(`    实测：开传 ${c.proxy?.gateWaitMs}ms；源站100于头后 ${c.origin?.t?.continueAt - c.origin?.t?.headersAt}ms；迟到100在放行后 ${lateAfter}ms；总耗时 ${c.wallMs}ms`);
  }

  console.log('\n=== T6 chunked 上传不被支持：代理直接 501 且不转发源站 ===');
  {
    const uid = `t6-${Date.now()}`;
    const resp = await rawChunkedUpload(uid);
    check('chunked 请求收到 501', resp.status === 501, `status=${resp.status} body=${resp.body?.slice(0, 120)}`);
    check('错误码 fixed_length_only', resp.body.includes('fixed_length_only'));
    await sleep(100);
    const o = await originUpload(uid);
    check('chunked 请求未到达源站统计', o === null, `origin=${JSON.stringify(o)?.slice(0, 120)}`);
  }

  console.log('\n=== T7 代理内存不随包长增长（32 MiB 流式上传前后对比） ===');
  {
    const before = await getJson(`${PROXY_URL}/__proxy/stats?gc=1`);
    const heapBefore = before.json?.mem?.heapUsed || 0;
    const rssBefore = before.json?.mem?.rss || 0;
    const gcAvailable = before.json?.gcAvailable === true;
    const c = await runTrialCase('t7', { clientMode: 'direct', originMode: 'agree', agreeDelay: 0, waitTimeoutMs: 3000, sizeBytes: 32 * MIB });
    check('32MiB 上传成功且哈希一致', c.result.statusCode === 200 && c.result.bodyJson?.sha256 === c.result.client.sha256, `status=${c.result.statusCode}`);
    check('32MiB 字节完整', c.origin?.bytesRead === 32 * MIB);
    await sleep(400);
    const after = await getJson(`${PROXY_URL}/__proxy/stats?gc=1`);
    const heapAfter = after.json?.mem?.heapUsed || 0;
    const rssAfter = after.json?.mem?.rss || 0;
    const heapGrowth = heapAfter - heapBefore;
    const rssGrowth = rssAfter - rssBefore;
    if (gcAvailable) {
      check('GC 后堆增长 < 24 MiB（无整包缓存）', heapGrowth < 24 * MIB, `heapBefore=${(heapBefore / MIB).toFixed(1)}MiB heapAfter=${(heapAfter / MIB).toFixed(1)}MiB growth=${(heapGrowth / MIB).toFixed(1)}MiB`);
      console.log(`    实测（--expose-gc）：heap ${(heapBefore / MIB).toFixed(1)} -> ${(heapAfter / MIB).toFixed(1)} MiB（Δ ${(heapGrowth / MIB).toFixed(1)}）；RSS ${(rssBefore / MIB).toFixed(1)} -> ${(rssAfter / MIB).toFixed(1)} MiB（Δ ${(rssGrowth / MIB).toFixed(1)}）`);
    } else {
      // 外部栈未开 --expose-gc 时无法强制 GC：以 RSS 宽松上界佐证没有线性囤积，
      // 严格的堆平稳证据由自测自拉起（带 --expose-gc）路径给出。
      check('无 GC 开关时 RSS 增长 < 150 MiB（无明显整包囤积）', rssGrowth < 150 * MIB, `rssGrowth=${(rssGrowth / MIB).toFixed(1)}MiB`);
      console.log(`    实测（无 gc 开关，仅 RSS 宽松校验）：heap ${(heapBefore / MIB).toFixed(1)} -> ${(heapAfter / MIB).toFixed(1)} MiB；RSS ${(rssBefore / MIB).toFixed(1)} -> ${(rssAfter / MIB).toFixed(1)} MiB（Δ ${(rssGrowth / MIB).toFixed(1)}）`);
    }
  }

  console.log('\n=== T8 试传页后端链路：静态页 + POST /api/trials + 轮询结果 ===');
  {
    const health = await getJson(`${WEB_URL}/api/health`);
    check('web /api/health 正常且指向代理', health.status === 200 && health.json?.proxyUrl === PROXY_URL, JSON.stringify(health.json));
    const index = await fetch(`${WEB_URL}/`);
    const html = await index.text();
    check('首页 HTML 200 且含试传台标题/控件', index.status === 200 && html.includes('100-continue') && html.includes('clientMode'));
    const appjs = await fetch(`${WEB_URL}/app.js`);
    const js = await appjs.text();
    check('app.js 可访问且含轮询逻辑', appjs.status === 200 && js.includes('/api/trials') && js.includes('/__proxy/stats'));

    const created = await fetch(`${WEB_URL}/api/trials`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientMode: 'expect', originMode: 'agree', waitTimeoutMs: 2000, agreeDelayMs: 120, sizeBytes: 64 * KIB, rateBps: 0, packageName: 'web-flow.bin' }),
    });
    const createdJson = await created.json();
    check('POST /api/trials 返回 202 + id', created.status === 202 && Boolean(createdJson.id), JSON.stringify(createdJson));
    const id = createdJson.id;

    let final = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const t = await getJson(`${WEB_URL}/api/trials/${id}`);
      if (t.json?.state === 'done' || t.json?.state === 'aborted' || t.json?.state === 'error') { final = t.json; break; }
      await sleep(150);
    }
    check('页面任务完成', final?.state === 'done', `state=${final?.state} err=${final?.error}`);
    check('页面任务经代理上传成功且字节/哈希正确', final?.result?.statusCode === 200 && final.result.bodyJson?.bytesRead === 64 * KIB && final.result.bodyJson?.sha256 === final.result.client.sha256, `status=${final?.result?.statusCode}`);
  }

  console.log('\n=== T9 正文中途格式拒收（badformat 422，两段流式说明）：代理立即切断余下正文 ===');
  {
    const size = 512 * KIB;
    const c = await runTrialCase('t9', {
      clientMode: 'expect', originMode: 'badformat', name: 't9-bad-format.bin',
      agreeDelay: 150, waitTimeoutMs: 3000, sizeBytes: size, rateBps: 128 * 1024,
      badAtBytes: 64 * KIB, errSegmentDelayMs: 250,
    });
    const r = c.result;
    check('中途拒收转回源站状态码 422', r.statusCode === 422, `status=${r.statusCode} err=${r.transportError}`);
    check('完整错误说明为文本且含错误码/状态', typeof r.bodyText === 'string' && r.bodyText.includes('bad_format') && r.bodyText.includes('422'), r.bodyText?.slice(0, 160));
    check('错误说明包含两个分段标记（两段齐全）', r.bodyText.includes('错误说明 1/2') && r.bodyText.includes('错误说明 2/2'), 'segment markers missing');
    check('100 门控协商照旧完成（gate=continue 且客户端收到 100）', c.proxy?.gateOutcome === 'continue' && c.proxy?.clientContinueSent === true && r.client.gotContinueAt != null, `outcome=${c.proxy?.gateOutcome} c100=${r.client.continueDelayMs}`);
    check('代理标记拒收阶段 mid-body（响应头+统计）', r.headers['x-proxy-reject-phase'] === 'mid-body' && c.proxy?.rejectPhase === 'mid-body', `hdr=${r.headers['x-proxy-reject-phase']} phase=${c.proxy?.rejectPhase}`);
    check('代理收到拒收后停止上送：上游写入为部分前缀且严格小于包长', c.proxy?.upstreamBytesWritten > 0 && c.proxy?.upstreamBytesWritten < size, `uw=${c.proxy?.upstreamBytesWritten} size=${size}`);
    check('停止点标记与统计一致且不超过实际写入', Number(r.headers['x-proxy-stop-at-upstream-bytes']) === c.proxy?.stoppedAtUpstreamBytes && c.proxy.stoppedAtUpstreamBytes <= c.proxy.upstreamBytesWritten, `stop=${c.proxy?.stoppedAtUpstreamBytes} uw=${c.proxy?.upstreamBytesWritten}`);
    check('源站实收部分正文（0<bytes<包长）且阶段 bad-format-rejected', c.origin?.bytesRead > 0 && c.origin?.bytesRead < size && c.origin?.phase === 'bad-format-rejected' && c.origin?.errorCode === 'bad_format', `ob=${c.origin?.bytesRead} phase=${c.origin?.phase}`);
    check('源站两段错误说明均已发出', c.origin?.segmentsSent === 2, `segments=${c.origin?.segmentsSent}`);
    check('响应头透传源站实收字节标记', Number(r.headers['x-origin-bytes-read']) > 0, `x-origin-bytes-read=${r.headers['x-origin-bytes-read']}`);
    console.log(`    实测：422 门控=${c.proxy?.gateOutcome}(${c.proxy?.gateWaitMs}ms)；代理读客户端=${c.proxy?.clientBytesRead}B（排空丢弃），代理写源站冻结=${c.proxy?.upstreamBytesWritten}B；源站实收=${c.origin?.bytesRead}B（判定@${c.origin?.rejectAtBytes}）；客户端报告已发=${r.client.bytesSent}B；端到端 ${c.wallMs}ms`);
  }

  console.log('\n=== T10 慢客户端 + 中途 422：未传完即收全两段说明；排空后同一 keep-alive 连接可复用 ===');
  {
    const uid = `t10-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const p = await midRejectKeepAliveProbe(uid);
    check('慢客户端收到 422', p.status === 422, `status=${p.status} err=${p.error}`);
    check('两段说明完整（含标记与错误码）', p.body.includes('错误说明 1/2') && p.body.includes('错误说明 2/2') && p.body.includes('bad_format'), p.body?.slice(0, 120));
    check('错误说明确为流式两段：两段到达间隔 ≥ 180ms（配置 300ms）', p.segment1At != null && p.segment2At != null && (p.segment2At - p.segment1At) >= 180, `t1=${p.segment1At} t2=${p.segment2At} gap=${p.segment2At - p.segment1At}`);
    check('客户端在响应结束时仍未传完整个包', p.sentAtRespEnd != null && p.sentAtRespEnd < 512 * KIB, `sentAtRespEnd=${p.sentAtRespEnd}`);
    check('排空本次正文后同一连接复用 GET /__proxy/health → 200', p.reuseStatus === 200 && p.reuseBody?.includes('"ok":true'), `reuse=${p.reuseStatus} err=${p.error} body=${p.reuseBody?.slice(0, 80)}`);
    await sleep(150);
    const ps = await proxyUpload(uid);
    const os = await originUpload(uid);
    check('代理统计为 mid-body 且上游写入停在部分前缀', ps?.rejectPhase === 'mid-body' && ps.upstreamBytesWritten > 0 && ps.upstreamBytesWritten < 512 * KIB, JSON.stringify({ phase: ps?.phase, reject: ps?.rejectPhase, uw: ps?.upstreamBytesWritten }));
    check('源站统计为部分实收的 bad-format-rejected', os?.phase === 'bad-format-rejected' && os.bytesRead > 0 && os.bytesRead < 512 * KIB, `ob=${os?.bytesRead} phase=${os?.phase}`);
    console.log(`    实测：两段到达 t=${p.segment1At}/${p.segment2At}ms（间隔 ${p.segment2At - p.segment1At}ms）；响应结束时客户端仅发 ${p.sentAtRespEnd}/${512 * KIB}B；复用 GET=${p.reuseStatus}；代理上游写入=${ps?.upstreamBytesWritten}B；源站实收=${os?.bytesRead}B`);
  }

  console.log('\n=== T11 Connection: close 客户端 + 中途 422：完整响应发完后连接才关闭 ===');
  {
    const uid = `t11-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const p = await midRejectCloseProbe(uid);
    check('close 客户端收到 422', p.status === 422, `status=${p.status} err=${p.error}`);
    check('两段说明完整', p.body.includes('错误说明 1/2') && p.body.includes('错误说明 2/2'), p.body?.slice(0, 120));
    check('代理响应带 Connection: close（按客户端要求）', /close/i.test(p.connectionHeader || ''), `connection=${p.connectionHeader}`);
    check('套接字关闭发生在响应体读完之后（等响应发完再关）', p.respEndAt != null && p.socketCloseAt != null && p.socketCloseAt >= p.respEndAt - 5, `respEnd=${p.respEndAt} close=${p.socketCloseAt}`);
    console.log(`    实测：响应体读完 t=${p.respEndAt}ms，套接字关闭 t=${p.socketCloseAt}ms，connection=${p.connectionHeader}`);
  }
}

async function main() {
  console.log('========================================================');
  console.log(' GSB 100-continue 门控代理 — 关键流程自测');
  console.log(` PROXY=${PROXY_URL}`);
  console.log(` ORIGIN=${ORIGIN_URL}`);
  console.log(` WEB=${WEB_URL}${shouldSpawn ? '（自行拉起宿主进程）' : '（使用外部/已运行栈）'}`);
  console.log('========================================================');

  const children = [];
  try {
    if (shouldSpawn && (await stackAlreadyUp())) {
      shouldSpawn = false;
      console.log('检测到默认端口上已有健康栈（compose/run-local），改为直接对其测试。\n');
    }
    if (shouldSpawn) {
      children.push(spawnService('origin', path.join(ROOT, 'origin/src/server.js'), { ORIGIN_PORT: String(ORIGIN_PORT) }));
      const okO = await waitHealth(ORIGIN_URL, '/__origin/health');
      check('origin 健康检查通过', okO);
      if (!okO) throw new Error('origin 未启动');

      children.push(spawnService('proxy', path.join(ROOT, 'proxy/src/server.js'), { PROXY_PORT: String(PROXY_PORT), ORIGIN_URL }, ['--expose-gc']));
      const okP = await waitHealth(PROXY_URL, '/__proxy/health');
      check('proxy 健康检查通过', okP);
      if (!okP) throw new Error('proxy 未启动');

      children.push(spawnService('web', path.join(ROOT, 'web/src/server.js'), { WEB_PORT: String(WEB_PORT), PROXY_URL }));
      const okW = await waitHealth(WEB_URL, '/api/health');
      check('web 健康检查通过', okW);
      if (!okW) throw new Error('web 未启动');
    }

    await scenarios();
  } catch (err) {
    console.error('\n自测中断：', err);
    failed += 1;
    failures.push(`fatal: ${err.message}`);
  } finally {
    for (const c of children) {
      try { c.kill('SIGTERM'); } catch { /* noop */ }
    }
    await sleep(500);
    for (const c of children) {
      if (!c.killed) {
        try { c.kill('SIGKILL'); } catch { /* noop */ }
      }
    }
  }

  console.log('\n========================================================');
  console.log(` 结果：${passed} 通过，${failed} 失败`);
  if (failures.length) console.log(' 失败项：\n  - ' + failures.join('\n  - '));
  console.log('========================================================');
  process.exit(failed ? 1 : 0);
}

main();
