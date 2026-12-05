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
  const path = buildUploadPath({ name: opts.name || 'selftest-pkg.bin', originMode: opts.originMode, agreeDelay: opts.agreeDelay });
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
    check('响应头携带门控标记', r.headers['x-proxy-gate-outcome'] === 'continue' && Number(r.headers['x-proxy-gate-wait-ms']) > 0);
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
