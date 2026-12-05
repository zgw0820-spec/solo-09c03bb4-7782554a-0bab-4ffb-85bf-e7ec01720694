#!/usr/bin/env node
// 命令行试传客户端（与试传页后端、自测共用 lib/trial-client.js）。
//
// 示例：
//   # 等待 100 的客户端 + 正常源站（300ms 同意）
//   node scripts/trial-client.mjs --mode expect --origin agree --agree-delay 300 \
//     --wait-timeout 1500 --size 1MiB --proxy http://127.0.0.1:18080
//
//   # 直发客户端 + 同名提前拒收
//   node scripts/trial-client.mjs --mode direct --origin reject --name existing-pkg.bin
//
//   # 旧源站 + 250ms 超时放行
//   node scripts/trial-client.mjs --mode expect --origin bodyonly --wait-timeout 250
//
//   # 超时先放行、迟到 100：同意延时 900 > 时限 200，限速 256KiB/s，包 512KiB
//   node scripts/trial-client.mjs --origin agree --agree-delay 900 --wait-timeout 200 \
//     --rate 256KiB/s --size 512KiB
//
//   # 中途格式不符：源站收到 64KiB 部分包后回 422，两段说明间隔 350ms
//   node scripts/trial-client.mjs --mode expect --origin badformat \
//     --name gsb-bad-format-build.tar.gz --bad-at 64KiB --err-delay 350 \
//     --size 1MiB --rate 128KiB/s --agree-delay 200

import { runTrial, buildUploadPath } from '../lib/trial-client.js';

function parseSize(s) {
  // 速率参数常写成 "256KiB/s" / "1MiB/sec"，先去掉速率单位后缀再按字节解析。
  const normalized = String(s).trim().replace(/\/(?:s|sec|secs|second|seconds|bps)$/i, '');
  const m = normalized.match(/^(\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|KB|MB|GB|B)?$/i);
  if (!m) return Number(normalized) || 0;
  const n = Number(m[1]);
  const unit = (m[2] || 'B').toLowerCase();
  const mul = { b: 1, kb: 1000, kib: 1024, mb: 1e6, mib: 1024 ** 2, gb: 1e9, gib: 1024 ** 3 }[unit];
  return Math.round(n * mul);
}

function parseArgs(argv) {
  const opts = {
    proxy: process.env.PROXY_URL || 'http://127.0.0.1:18080',
    mode: 'expect',
    origin: 'agree',
    agreeDelay: 300,
    waitTimeout: 1500,
    size: '1MiB',
    rate: 0,
    name: 'cli-pkg.bin',
    uid: null,
    badAt: null,
    errDelay: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    switch (a) {
      case '--proxy': opts.proxy = next(); break;
      case '--mode': opts.mode = next(); break;
      case '--origin': opts.origin = next(); break;
      case '--agree-delay': opts.agreeDelay = Number(next()); break;
      case '--wait-timeout': opts.waitTimeout = Number(next()); break;
      case '--size': opts.size = next(); break;
      case '--rate': opts.rate = parseSize(next()); break;
      case '--name': opts.name = next(); break;
      case '--uid': opts.uid = next(); break;
      case '--bad-at': opts.badAt = parseSize(next()); break;
      case '--err-delay': opts.errDelay = Number(next()); break;
      case '-h':
      case '--help':
        console.log('用法见文件头注释。参数：--proxy --mode expect|direct --origin agree|reject|bodyonly|badformat --agree-delay ms --wait-timeout ms --size <n>[KiB|MiB] --rate <bps> --name <pkg> --uid <id> [--bad-at <n>[KiB|MiB]] [--err-delay ms]');
        process.exit(0);
        break;
      default:
        console.error(`未知参数：${a}`);
        process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const uid = opts.uid || `cli-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
const sizeBytes = parseSize(opts.size);
const path = buildUploadPath({
  name: opts.name,
  originMode: opts.origin,
  agreeDelay: opts.agreeDelay,
  badAtBytes: opts.badAt ?? undefined,
  errSegmentDelayMs: opts.errDelay ?? undefined,
});

console.log(`[cli] ${opts.mode} -> ${opts.proxy}${path} uid=${uid} size=${sizeBytes} rate=${opts.rate || 'unlimited'}`);

let lastBytes = -1;
const result = await runTrial({
  proxyUrl: opts.proxy,
  path,
  uid,
  clientMode: opts.mode,
  waitTimeoutMs: opts.waitTimeout,
  rateBps: opts.rate,
  sizeBytes,
  onClientBytes: (n) => {
    if (n - lastBytes >= 64 * 1024 || n === sizeBytes) {
      process.stdout.write(`\r[cli] 客户端已发 ${n}/${sizeBytes} B   `);
      lastBytes = n;
    }
  },
});
process.stdout.write('\n');

console.log('[cli] 结果：', JSON.stringify({
  ok: result.ok,
  statusCode: result.statusCode,
  transportError: result.transportError,
  gateOutcome: result.headers['x-proxy-gate-outcome'],
  gateWaitMs: result.headers['x-proxy-gate-wait-ms'],
  rejectPhase: result.headers['x-proxy-reject-phase'] || null,
  stopAtUpstreamBytes: result.headers['x-proxy-stop-at-upstream-bytes'] || null,
  clientContinueSent: result.headers['x-proxy-client-continue-sent'],
  proxyBytesRead: result.headers['x-proxy-proxy-bytes-read'],
  upstreamBytesWritten: result.headers['x-proxy-upstream-bytes-written'],
  client: {
    mode: result.client.mode,
    bytesSent: result.client.bytesSent,
    continueDelayMs: result.client.continueDelayMs,
    totalMs: result.client.totalMs,
    sha256: result.client.sha256,
  },
  origin: result.bodyJson,
  errorExplanation: result.bodyJson ? undefined : result.bodyText,
}, null, 2));

process.exit(result.statusCode && result.statusCode >= 200 && result.statusCode < 500 ? 0 : 1);
