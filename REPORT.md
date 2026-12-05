# 交付报告：分站慢链路定长上传 `100-continue` 门控代理

日期：2026-12-05 ｜ 运行环境：Linux x86_64，Node.js **v22.23.4**（代码兼容 Node ≥18.17；Compose 镜像固定 `node:20-alpine`）

---

## 一、实现内容

按需求交付一套可 `docker compose up --build` 启动的三服务工程，全部使用 Node.js 内置模块，**零 npm 依赖**（镜像构建只做 COPY）。

### 1. 分站 HTTP/1.1 代理 —— `proxy/src/server.js`

- **只处理定长上传**：对 `PUT/POST/PATCH` 请求，带 `Transfer-Encoding: chunked` 直接回 `501 fixed_length_only`；缺 `Content-Length` 回 `411`；其余（GET 等无正文请求）走普通透传。
- **对源站强制 Expect**：每个定长上传向上游构造请求头时一律写入 `Expect: 100-continue`，并先 `upReq.flushHeaders()` 只发请求头，以 `upstreamHeaderSentAt` 为计时起点；正文在门控放行前绝不写入上游。
- **一次性门控**：`releaseGate(reason)` 用 `released` 标志保证只放行一次；两个放行条件——
  - 收到源站 `continue`（100）事件 → `reason=upstream-100`；
  - `X-Proxy-Wait-Timeout-Ms`（页面/CLI 可逐次设置，默认 1500ms，钳制 0–15000）定时器到期 → `reason=timeout`。
- **客户端 100 的时机**：代理在 `http.Server` 上注册 `checkContinue` 监听器，接管带 Expect 的客户端请求（已实测：注册后 Node 不再自动回 100、且不再触发 `request` 事件）；仅当 `clientExpect=true` 且门控放行时调用一次 `res.writeContinue()`。直发客户端（无 Expect）不回 100。
- **放行前拒收**：上游 `response` 事件到达时若门控未放行，进入 `handleEarlyRejection`：清空等待定时器，把源站状态码与过滤跳过头后的响应体经 `pipeline(upRes, res)` 转回客户端并追加 `X-Proxy-Gate-*` 标记头；代理从未调用正文管线、`upstreamBytesWritten=0`；对直发客户端可能已在途的正文挂 `data` 监听 + `resume()` 排空计数（只到代理、不转发），响应结束后销毁上游请求。
- **超时兼容旧源站 / 迟到 100 只传一遍**：超时放行后若再收到 `continue`，只记录 `t.lateUpstreamContinueAt` 与 `lateAfterReleaseMs`，不重复回客户端 100、不重启正文管线；正文由唯一一条 `pipeline(req, MeterTransform, upReq)` 传输，天然只发一遍。
- **内存不随包长增长**：正文经 `MeterTransform`（计数 + 按 `X-Proxy-Upstream-Rate-Bps` 的定速调度，支持页面模拟慢链路）透传，`stream.pipeline` 传递背压；不缓存整包。统计只存计数器与时间戳。
- **可观测**：`GET /__proxy/stats?uid=` 返回单次试传的阶段、门控结果/耗时、客户端是否 Expect/是否已收 100、`clientBytesRead`、`upstreamBytesWritten`、各关键时刻与 `process.memoryUsage()`；`?gc=1` 可在带 `--expose-gc` 时先 GC 再采样；另有 `/__proxy/health`，统计端点开放 CORS `*`。
- 健壮性：上游 error、客户端中断（`res.close`）、`clientError`、SIGTERM/SIGINT 优雅关闭均有处理；结构化 JSON 日志（`svc/event/uid/...`）。

### 2. 样例制品库源站 —— `origin/src/server.js`

- 路由 `PUT /packages/<name>` 与 `POST /upload?name=`；query 控制行为：
  - `mode=agree&agreeDelay=<ms>`：在 `checkContinue` 中挂延时定时器，到点 `res.writeContinue()`（若最终响应已发出则跳过），随后流式读正文、增量 SHA-256、计数、登记内存制品册，回 `200` JSON（字节数、哈希、100 时刻/延时）。
  - `mode=reject`：**读正文之前**立即回 `409 package_exists`（预置同名包 `existing-pkg.bin`、`gsb-base-1.0.0.tar.gz` 时 `reason=package_exists`，否则 `early_reject_test` 模拟控制），`bytesRead=0`。
  - `mode=bodyonly`：旧源站模拟——接管 `checkContinue` 但**永不发 100**，直接挂数据读取，正文到达后回 200。
- `GET /__origin/stats?uid=` 提供实时会话（`phase/bytesRead/sha256/t`）与最近 50 条历史；`/__origin/packages` 列出登记册；CORS `*`、健康检查。

### 3. 试传页 —— `web/`（Node 静态服务 + 任务 API）与 `web/public/`

- `web/src/server.js`：零依赖 HTTP 服务，托管 `index.html/app.js/styles.css`；`POST /api/trials` 校验参数后生成 UUID（同时作为 `X-Upload-Id` 与统计关联键），用 `AbortController` 管理任务，调用共享客户端 `lib/trial-client.js`；`GET /api/trials/:id` 返回状态/客户端已发字节/最终结果；`POST /api/trials/:id/abort` 中止；`GET /api/health`。
- `lib/trial-client.js`：**与自测共用的原始 HTTP/1.1 客户端**。`expect` 模式发 `Expect: 100-continue`、`flushHeaders` 后等 `continue`/最终响应才写正文；`direct` 模式发完头立即写。正文为确定性分块载荷（全局偏移可校验），分块 32KiB、按 `write` 返回值与 `drain` 做背压，边发边算 SHA-256，回调上报已发字节。
- 页面（中文仪表盘）：
  - 控件：客户端模式分段切换（等待 100 / 直发）、源站模式下拉（正常同意 / 提前拒收 / 旧源站只等正文）、等待时限滑块（0–10000ms，默认 1500）、源站同意延时滑块（0–10000ms，默认 400）、包名（带预置同名包 datalist）、包大小（64KiB–16MiB）、慢链路限速（不限–1MiB/s，默认 256KiB/s）、统计基址可改、开始/中止/清空。
  - 每 120ms 并行轮询 `/api/trials/:id`、代理 `/__proxy/stats?uid=`、源站 `/__origin/stats?uid=`；四条字节进度条（客户端已发、代理读客户端、代理发源站、源站读到）。
  - 计时网格：**开传耗时**（代理 `gateWaitMs`）、放行原因（源站 100/超时/拒收）、客户端收 100 耗时、源站回 100 延时、配置时限、**最终状态码**（2xx 绿/4xx 黄/5xx 红）。
  - 结束后展示门控标记头、源站 JSON、客户端计时与 SHA-256 比对结论；事件时间线按里程碑去重输出；顶部每 15s 探测三服务健康。

### 4. 编排与工程化

- `docker-compose.yml`：`origin`(19000→9000)、`proxy`(18080→8080)、`web`(18088→8088) 三服务，自定义 `gsb-net` 桥接网络，`depends_on: condition: service_healthy` + busybox wget 健康检查，`restart: unless-stopped`。
- 三个 `Dockerfile` 均以仓库根为构建上下文、`node:20-alpine` 为基础、只 COPY 所需目录与根 `package.json`（ESM）；`.dockerignore` 排除 `.git/test/scripts/REPORT.md` 等。
- `scripts/run-local.sh`（无 Docker 一键三进程）、`scripts/trial-client.mjs`（CLI 手动试传）、`test/selftest.mjs`（自测）。

---

## 二、实测结果

### 1. 自动化自测：**54 项断言全部通过，退出码 0**

命令：`node test/selftest.mjs`（自动拉起 origin/proxy/web，proxy 以 `--expose-gc` 启动；完整日志 `/tmp/selftest-final.log`）。
环境 Node v22.23.4，端口 18080/19000/18088。

| 场景 | 关键实测数据 | 结果 |
|---|---|---|
| T1 expect 客户端 + `agreeDelay=200`，时限 3000，256KiB | 代理**开传耗时 203ms**（`gateOutcome=continue`）；客户端收到 100 延迟 **208ms**；端到端 237ms；客户端/源站 SHA-256 一致；代理与源站字节均 262144；代理确向客户端回 100 | ✅ 7 项 |
| T2 **直发**客户端 + `agreeDelay=150`，128KiB | 开传 **152ms**；客户端无 `continue` 事件；代理记录 `clientExpect=false/clientContinueSent=false`；但源站日志 `expect:"100-continue"`（代理仍强制带 Expect）；哈希一致 | ✅ 5 项 |
| T3 expect + `reject` + 预置同名 `existing-pkg.bin`，1MiB | 源站 **1ms 回 409 `package_exists`**；代理 `gateOutcome=rejected`、`gateWaitMs=1`；客户端未收到 100 直接收 409；**代理写源站 0 B、源站读 0 B、代理读客户端 0 B**（expect 客户端未发正文） | ✅ 7 项 |
| T3b **直发** + `reject`，1MiB | 409 转回；代理从直发客户端排空读到 **98304 B（仅到代理）**；**代理→源站 0 B、源站读 0 B** | ✅ 4 项 |
| T4 expect + `bodyonly` 旧源站 + 时限 250，256KiB | 代理**超时放行 `gateWaitMs=251`**；客户端收 100 延迟 **251ms**（放行时刻才回）；源站 `continueAt=null`（从未发 100）；200 且哈希一致 | ✅ 6 项 |
| T5 `agreeDelay=900` > 时限 200，512KiB @ 256KiB/s | 代理 **201ms 超时放行**；客户端 100 延迟 <600ms（实测约 200ms 级，证明用的是超时 100 而非源站 900ms 的 100）；源站 100 于头后 **901ms** 到达，代理记录**放行后 700ms 的迟到 100 并忽略**；总耗时 **2209ms ≈ 512KiB/256KiBps**；代理读=写=源站读=**524288 恰好一遍**，哈希一致（无重复转发） | ✅ 7 项 |
| T6 `Transfer-Encoding: chunked` | 代理回 **501 `fixed_length_only`**；源站按 uid 查无记录（未转发） | ✅ 3 项 |
| T7 32MiB 流式上传内存 | 上传成功、33554432 字节、SHA-256 一致；GC 后代理 **heapUsed 7.1 → 7.2 MiB（Δ +0.1 MiB，断言阈值 24MiB）**；RSS 60.3 → 80.9 MiB（Δ +20.6 MiB，为 V8/流缓冲等常驻，堆不随包长增长） | ✅ 3 项 |
| T8 试传页后端全链路 | `/api/health` 正常且 `proxyUrl` 指向代理；`GET /` 200（8601B，含 `100-continue`/`clientMode`）；`/app.js` 200（20373B，含轮询）；`POST /api/trials` → 202+id；轮询至终态 `done`；经 web 执行的 64KiB 试传 200 且字节/哈希一致 | ✅ 6 项 |

合计 **54/54 通过**（首轮曾有 2 项失败，定位为统计快照 `snapshot()` 漏序列化 `clientContinueSent` 字段——门控逻辑本身正确，日志/响应头均证明行为正确；补字段后全绿）。

### 2. 交付脚本实栈冒烟（`bash scripts/run-local.sh` 后台起三服务 + curl/CLI）

- 三服务健康检查一次通过：origin `registrySize:2`、proxy `origin:http://127.0.0.1:19000`、web `publicDir=/workspace/web/public`。
- 静态资源：`index.html 200 8601B text/html`、`app.js 200 20373B text/javascript`、`styles.css 200 8978B text/css`。
- CORS：`OPTIONS /__proxy/stats` → `204` 且带 `access-control-allow-origin: *`；普通 GET 跨域响应同样带 CORS 头（页面跨端口轮询可行）。
- CLI 三流程（对运行中的栈）：
  - A `--mode expect --origin reject --name existing-pkg.bin`：`409 / gate=rejected / waitMs=9 / clientContinueSent=0 / proxyBytesRead=0 / upstreamBytesWritten=0`，源站 `reason=package_exists`、`rejectLatencyMs=1`，客户端发送 0 字节（空载荷 SHA-256 `e3b0c442…` 正确）。
  - B `--mode expect --origin bodyonly --wait-timeout 250 --size 64KiB`：`200 / gate=timeout / gateWaitMs=251 / clientContinueSent=1`，代理读=写=源站读=65536，客户端与源站 SHA-256 均为 `ad7cc31f…54542`；源站 `continueSent=false`。
  - C `--mode direct --origin agree --agree-delay 200 --size 256KiB`：`200 / gate=continue / gateWaitMs=202 / clientContinueSent=0`，源站 100 于头后 201ms，三方字节 262144，哈希 `bf6b1028…56a8` 一致。
- **页面同款 API 链路**：`POST http://127.0.0.1:18088/api/trials`（expect + reject + `existing-pkg.bin` + 1MiB）→ 轮询 `GET /api/trials/:id` 至终态：`state=done, status=409, gate=rejected, waitMs=1`；同 uid 代理统计 `phase=rejected read=0 written=0`，源站统计 `phase=rejected bytesRead=0`。
- 运行期间三服务日志扫描无 `uncaught/unhandled/TypeError/ReferenceError/SyntaxError`（仅有客户端正常断开产生的 `ERR_STREAM_PREMATURE_CLOSE` 分支处理）。
- 全部 JS 通过 `node --check`，`scripts/run-local.sh` 通过 `bash -n`；冒烟后已停止进程、确认 18080/19000/18088 端口释放。

### 3. 关键底层语义的前置实验（`/tmp/exp-100/`）

- Node 客户端设 `Expect: 100-continue` 后 `flushHeaders()`：裸 TCP 对端只收到请求头（104B），正文不自动发出；对端 300ms 后回 100，客户端才触发 `continue` 并可写正文——验证了“先发头、门控后发正文”可由我们完全掌控。
- Node 服务端注册 `checkContinue` 后：Expect 请求只触发 `checkContinue`（不触发 `request`）、不自动回 100，在处理器内 `res.writeContinue()` 可精确控制 100 时机——这是代理接管客户端 100 与源站模拟旧源站的基础。

### 4. 交付前最终复跑（全部文件落定后）

- 最终代码树再次执行 `node test/selftest.mjs`（自拉起模式）：**54 通过 / 0 失败，退出码 0**；T7 严格 GC 采样复现 `heap 7.1 → 7.2 MiB（Δ +0.1）`；结束后子进程与端口全部清理。
- 用 `bash scripts/run-local.sh` 起栈后直接运行 `node test/selftest.mjs`（验证新增的“自动探测已运行栈”路径）：识别到健康栈并改为外部模式，**51 项场景断言全部通过**；该栈代理未带 `--expose-gc`，T7 自动降级为 RSS 宽松断言（ΔRSS +16.6 MiB，通过）。Compose 中已为代理配置 `command: ["node","--expose-gc","/app/proxy/src/server.js"]`，容器栈上走严格 GC 路径。
- 21 个交付文件全部通过 `node --check`（JS）/ `bash -n`（shell）/ DOM id 交叉核对（`app.js` 的 35 个 `$()` 引用在 `index.html` 的 37 个 id 中全部存在）。

---

## 三、未完成项 / 已知限制（如实说明）

1. **Docker Compose 未在本沙箱实际运行**：该环境没有 Docker/Podman CLI、没有 `/var/run/docker.sock`（`which docker` 为空），因此 `docker compose up --build` 的容器级验收未能在此执行。已完成的替代验证：Compose 引用的三个 Dockerfile 路径/COPY 源均存在、编排结构与健康检查语法按 Compose v2 编写；所有服务代码就是容器内运行的同一份文件，已用宿主 Node v22 完整跑通 54 项断言与实栈冒烟。**建议在有 Docker 的环境执行 `docker compose up --build` 后打开 http://localhost:18088 做最终验收**（镜像基于 `node:20-alpine`，所用 API 均兼容 Node 18+）。
2. **未做真实浏览器人工点击**：沙箱无 Chromium/Chrome（`which` 无结果），也无 PyYAML 等工具。前端已通过 `node --check` 语法检查，并按页面真实使用的同一套 HTTP 契约验证：静态资源可访问、`POST /api/trials` + 轮询 + 两个跨端口统计端点（含 CORS）均按 `app.js` 的调用方式跑通；页面内 DOM 交互/视觉效果未在图形浏览器中实测，建议人工过一遍三种源站模式与两个客户端开关。
3. **沙箱调度噪声**：一次经 `head` 管道的 CLI 运行中，代理日志出现同一同步回调内 `gate_release` 与 `client_continue_sent` 时间戳相差约 79ms（疑似 cgroup CPU 限流停顿），导致客户端侧 100 延迟读数 336ms 而代理门控 `gateWaitMs=251ms`；去掉管道重跑为 250/256ms 且统计自洽。门控以“发头→放行”的代理内部计时为准，不受该噪声影响；容器/常规主机上时序会更平稳。
4. **演示级制品库**：源站同名登记册为进程内存（预置 2 个同名包，重启复位），不持久化制品字节、无鉴权/HTTPS/多租户；代理为单实例反向代理，未做上游连接池调优、重试、TLS、认证与 Prometheus 指标（统计为 JSON 端点 + 内存历史 50 条）。这些属于生产化增强，不在本次需求范围内。
5. 按需求边界，代理**只支持定长 `Content-Length` 上传**；chunked 请求明确返回 501（已测）。页面的“客户端”由 web 服务端的原始 HTTP 客户端扮演（浏览器标准 API 禁止设置 `Expect`/裸 TCP），这是实现“可切换等待/直发客户端”真实协议行为的必要设计，页面本身负责参数控制与三方观测展示。

## 四、复现实验的命令

```bash
# 一键自动化（自建临时三服务）
node test/selftest.mjs

# 或手动起栈后用 CLI/页面验证
bash scripts/run-local.sh
node scripts/trial-client.mjs --mode expect --origin reject --name existing-pkg.bin
# 浏览器打开 http://127.0.0.1:18088
```
