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

---

# 第二轮交付：中途 422 拒收转发修复（2026-12-05）

## 五、需求与问题复现

新增需求场景：**构建包传到一半，源站发现格式不符并回 422，错误说明分两段流式发出；
代理却一边转发错误说明、一边继续把整包往慢链路上送。** 要求：

1. 代理收到最终拒收后**立即停送余下正文**（已交给传输层的字节允许到达）；
2. 客户端**无需传完整个包**即可收到源站状态码与**完整响应体**，错误说明同样**流式回传**；
3. 复用客户端连接时**先排空本次剩余正文**；需要关连接时**等响应发完再关**；
4. 正常定长上传与 `100 Continue` 协商照旧；
5. Compose 起栈，试传页加一个一键样例，页面显示**源站实收字节数**与**完整说明**。

旧代码只覆盖“门控放行前拒收”（`handleEarlyRejection`，源站正文 0）。放行后正文由
唯一一条 `pipeline(req, Meter, upReq)` 传输，而 `upReq` 的 `response` 事件在
`released=true` 时无条件走 `relayUpstreamResponse`——于是 422 响应虽然被转回客户端，
正文管线仍在把后续字节写向源站，正是题目描述的缺陷。

## 六、修复内容

### 1. `proxy/src/server.js`（核心修复）

- **Meter 增加拒收丢弃开关**：`stopUpstream()` 置 `st.upstreamStopped`、清掉限速
  待发定时器并释放当前 `_transform` 回调；此后每个客户端块在计数
  `clientBytesRead` 后直接 `callback()` 丢弃，**不再 push 给 `upReq`**。
  已进入 `upReq` 写缓冲/内核发送缓冲的块属于“已交给传输层”，按需求允许到达。
- **正文转发改为显式两段 pipe**：`req.pipe(meter); meter.pipe(upReq)`（原先的三合一
  `pipeline(req, meter, upReq)`）。这是本轮关键改动：中途拒收时执行
  `meter.stopUpstream()` + `meter.unpipe(upReq)`，**只切断上游腿**；
  实验确认 `unpipe` 会移除 pipe 的 `end` 转发监听，因此不会再以
  “`Content-Length`=全包、实写=前缀”的截断请求去 `end()` 上游连接
  （初版用“标志位丢弃 + 保留 pipeline”方案，自测 T10 复现了该截断 end 导致源站
  解析失步、连接串流 `HPE_INVALID_METHOD`、keep-alive 复用 `ECONNRESET` 的问题；
  原型实验 `/tmp/exp-mid/proto4-flagdrop.mjs` 与最终的显式 pipe 方案
  经 T10/T11 验证后定稿）。
- **新增 `handleMidUploadRejection(upRes)`**：置 `phase='mid-rejected'`、
  `rejectPhase='mid-body'`，记录 `midRejectLatencyMs`（发头→422），保留
  `gateWaitMs` 为门控放行耗时（不再被拒收时延覆盖）；切断上游腿后用独立
  `pipeline(upRes, res)` 流式回传 422；在 `upRes` 的 `end/error` 后才
  `upReq.destroy()` 清理 proxy→origin 套接字——不触碰客户端响应腿，也不级联
  销毁客户端请求流（因此客户端 keep-alive 连接在剩余正文被丢弃式排空后可复用）。
- **响应分支三分类**：`!released` → 放行前拒收；`released && !bodyPipelineDone`
  → 中途拒收；正文腿已完成 → 普通响应。`upReq` error 处理器对 `mid-body`
  收尾错误直接返回，绝不在响应已发出后 `res.destroy()`；各错误写 502 处加
  destroyed/try 防护。
- **可观测标记/快照**：响应头新增 `X-Proxy-Reject-Phase: mid-body|early`、
  `X-Proxy-Stop-At-Upstream-Bytes`；`/__proxy/stats` 快照新增 `rejectPhase`、
  `stoppedAtUpstreamBytes`、`midRejectLatencyMs`、`clientBodyDrained`。
- 顺带修复一个**既有崩溃**：`proxyBodyless` 以 `st=null` 调用
  `relayUpstreamResponse`，其 pipeline 回调无条件 `st.t...`，任何经代理转发的
  无正文请求响应结束都会抛 `TypeError` 并杀掉代理进程（本轮冒烟时被
  `GET /__origin/health` 经代理触发；原 54 项自测未覆盖该路径）。已加空值保护。

### 2. `origin/src/server.js`（新样例模式 `badformat`）

- 新增第四种模式 `mode=badformat&badAt=<字节>&errDelay=<ms>&agreeDelay=<ms>`：
  注册 `checkContinue` 后先按 `agreeDelay` 回 `100`（与正常门控协商一致），
  流式读正文并计数/哈希；累计达到 `badAt`（默认 32KiB，页面样例传 64KiB）时
  判定缺少 `GSB-PKG-FORMAT=v2` 格式标记，回 **422 `bad_format`**。
- 错误说明为**两段中文纯文本**：`res.writeHead(422, {'content-type':'text/plain'})`
  且**不设 Content-Length**，第一段立即 `write`，`errDelay`（默认 350ms）后
  写第二段并 `end()`——Node 以 chunked 逐段 flush，代理逐段透传，可观测到
  两段到达间隔≈配置值。响应带 `X-Origin-Gate: mid-body-reject`、
  `X-Origin-Bytes-Read`、`X-Origin-Reject-At-Bytes`、`X-Origin-Segments: 2`。
- 会话快照新增 `errorCode/rejectAtBytes/segmentsSent/badAtBytes`；
  `clientError` 处理器用 `WeakSet respondedSockets` 区分“已发出响应的连接”，
  对中途断连导致的 `HPE_INVALID_EOF_STATE` 等只 `socket.destroy()`，不再把
  `HTTP/1.1 400` 原始字节写进已完成的 422 响应流。

### 3. 试传页与共享客户端 / API / CLI / 自测

- `lib/trial-client.js`：`buildUploadPath` 支持 `badformat` 的 `badAt/errDelay`
  （badformat 也带 `agreeDelay`）。
- `web/src/server.js`：`validateConfig` 白名单加入 `badformat`，新增
  `badAtBytes`（默认 64KiB，钳 1KiB–16MiB）与 `errSegmentDelayMs`（默认 350，
  钳 0–10000）并透传构造路径。
- `web/public/index.html`：源站模式下拉新增“中途格式不符…422（两段流式说明）”；
  操作区新增 **`🧪 一键样例：构建包传到一半，源站回 422`** 按钮（自动填
  expect + badformat + 200ms 同意 + 1500ms 时限 + 1MiB + 128KiB/s +
  包名 `gsb-bad-format-build.tar.gz`）；结果卡新增 `#badFormatPanel`
  （源站实收 / 代理已提交 / 客户端已发三个字节数 + `#errorExplain` 完整说明）；
  页脚门控规则补中途拒收/排空/关连接语义。
- `web/public/app.js`：样例预设与一键启动；轮询缓存最近三方统计；
  `renderPhase/renderTimeline/renderFinal` 识别 `rejectPhase==='mid-body'`
  与 422 纯文本说明，渲染红色中途拒收徽标、时间线里程碑、专用字节面板与完整
  两段说明，JSON 视图加入 `rejectPhase/stopAt/originStats/errorExplanation`；
  新元素 id 全部在 HTML 中存在（41 个 `$()` 引用交叉核对无缺失）。
- `web/public/styles.css`：新增 `.btn-sample`（琥珀色样例按钮）、
  `.bad-panel/.bad-bytes/.error-explain` 样式。
- `scripts/trial-client.mjs`：新增 `--bad-at/--err-delay` 与 badformat 示例；
  **修复 `parseSize` 不识别速率后缀 `/s` 的既有问题**（`--rate 128KiB/s`
  以前静默解析为 0 不限速，现正确得 131072 B/s）；结果输出含
  `rejectPhase/stopAtUpstreamBytes/errorExplanation`。
- `test/selftest.mjs`：`runTrialCase` 透传新参数；新增三个场景共 **21 项断言**：
  - **T9**（runTrial，expect + badformat，512KiB @128KiB/s，badAt=64KiB，
    errDelay=250）10 项：422、两段标记与错误码、门控仍 `continue` 且客户端收 100、
    响应头/统计双标 `mid-body`、上游写入为 `(0,size)` 前缀、停止点一致、
    源站部分实收且阶段正确、两段已发、`X-Origin-Bytes-Read` 透传；
  - **T10**（裸 keep-alive Agent + 8KiB/30ms 慢客户端）7 项：422、两段完整、
    两段到达间隔 ≥180ms（实测 299–300ms）、响应结束时客户端仅发 139264/524288、
    **排空后同一连接 `GET /__proxy/health → 200`**、代理/源站统计为部分前缀；
  - **T11**（`Connection: close` 裸客户端）4 项：422、两段完整、响应带
    `connection: close`、**套接字关闭时刻不早于响应体读完**（实测同为 ~204ms）。
  - T1 的门控标记断言加强为“正常响应不得带 `x-proxy-reject-phase`”，锁定分类。
- `README.md`：同步四种源站模式、中途拒收时序与标记头、样例按钮、CLI 示例、
  自测场景与断言数、目录/行为说明。`docker-compose.yml` 与三个 Dockerfile
  **无需改动**（新代码均在被 COPY 的 `proxy/src、origin/src、web/src、web/public、lib` 内）。

## 七、第二轮实测结果（Node v22.23.4，宿主直接运行同一份容器代码）

| 验证 | 命令/方式 | 结果 |
|---|---|---|
| 最终全量自测（自拉起 origin/proxy/web，proxy 带 `--expose-gc`） | `node test/selftest.mjs`，日志 `/tmp/selftest-final.log` | **75 通过 / 0 失败，退出码 0**（T1–T8 原场景 + T9/T10/T11 新 21 项 + 3 个服务健康检查；T1=9、T2=6、T3=7、T3b=4、T4=6、T5=7、T6=3、T7=3、T8=6、T9=10、T10=7、T11=4、健康 3） |
| 修复过程回归 | 第一轮“标志丢弃+三合一 pipeline”版扩展自测对活栈 | T9/T11 全过，T10 6 项失败（502 ECONNRESET + 连接串流）；据此定位截断 end/复用问题并改为显式 pipe |
| 显式 pipe 定稿后对活栈扩展自测 | `node test/selftest.mjs`（自动探测外部栈），`/tmp/selftest-t10fix.log` | **72/72 通过**（外部模式无 3 个 spawn 健康检查） |
| 原 54 项套件对新代码回归 | 先于本轮改动的基线 `/tmp/selftest-baseline.log` 54/54；新代码外部回归 `/tmp/selftest-regress.log` | 基线 54/54；新代码外部模式 **51/51**（T1–T8 无回归） |
| 页面样例全链路契约 | `/tmp/exp-mid/web-sample-check.mjs` 经 `run-local.sh` 栈 POST `/api/trials`（与按钮同一配置） | **WEB SAMPLE CONTRACT: PASS**：trial `82fe621f-…` state=done；`422 / gate=continue / waitMs=213 / rejectPhase=mid-body / stopAt=98304`；说明 706 字符、两段标记齐全；源站 `bytesRead=98304、rejectAt=98304、segments=2`；代理终态 `clientBytesRead=1048576、upstreamBytesWritten=98304、clientBodyDrained=true、midRejectLatency=967`；`/`、`/app.js`、`/styles.css` 均含新样例控件/逻辑/样式 |
| CLI 正常上传（收尾“正常上传”试跑） | `node scripts/trial-client.mjs --mode expect --origin agree --agree-delay 200 --size 256KiB` | **HTTP 200**，`gate=continue wait=202ms clientContinue=1`；客户端/代理读/代理写/源站均 262144；客户端与源站 SHA-256 均 `bf6b10281ab7f11c…`；`rejectPhase=null` |
| CLI 中途拒收（真限速） | `… --origin badformat --bad-at 64KiB --err-delay 350 --size 1MiB --rate 128KiB/s --agree-delay 200` | **HTTP 422**，`gate=continue wait=201ms`（100 协商照旧），`rejectPhase=mid-body`，上游写入冻结 `98304/1048576`，两段说明齐全（689 字符）；`--rate 128KiB/s` 后缀解析修复生效 |
| T10 关键时序 | 裸慢客户端（8KiB/30ms） | 两段说明到达 t=212ms 与 t=512ms（**间隔 300ms**）；响应结束时客户端仅发 **139264/524288 B**；同连接复用 GET `/__proxy/health` **200**；代理上游写入=源站实收=**65536 B** |
| T11 关连接时序 | `Connection: close` 裸客户端 | 422 两段完整；响应头 `connection: close`；响应体读完 t=204ms、套接字关闭 t=204ms（关闭不早于响应发完） |
| 32MiB 流式内存（T7，最终自拉起） | proxy `--expose-gc` + `?gc=1` | 上传成功、字节/哈希一致；GC 后 **heap 7.1→7.1 MiB（Δ+0.1）**，RSS 60.3→81.1 MiB（Δ+20.8，常驻缓冲），无整包囤积 |
| 静态/语法核对 | `node --check` 全部 JS、`bash -n scripts/run-local.sh`、DOM id 交叉核对 | 全部通过；app.js 41 个 `$()` 引用对应 HTML 43 个 id，无缺失 |
| 日志扫描 | 三轮运行的 proxy/origin/web 日志 | 无 `TypeError/ReferenceError/SyntaxError/uncaught`；最终轮 origin 仅 3 条 `client_error HPE_INVALID_EOF_STATE`，分别对应 T9/T10/T11 中途拒收后代理在收齐 422 后销毁前缀未发完的上游套接字——属预期收尾，已被 `respondedSockets` 守卫安全处理（不写 400、不污染响应），三个客户端均收到完整两段说明 |

关键数字解读（样例预设）：1 MiB 包、代理→源站 128 KiB/s 慢链路、源站 64 KiB 探针；
实际拒收点因 32KiB 分块边界落在 96/128 KiB（“已交给传输层”的在途块允许到达），
而代理在收到 422 后上游计数器立即冻结、客户端侧 1 MiB 剩余正文被排空丢弃
（`clientBodyDrained=true`）——慢链路上没有再送余下约 0.9 MiB，页面四条字节条
会直观呈现“客户端/代理读 100%、代理发源站/源站读停在 ~96–128 KiB”的对比。

## 八、本轮未完成项 / 已知限制（如实说明）

1. **Docker Compose 仍未在本沙箱实际执行**：环境无 `docker`/`docker-compose`/
   `podman` 等 CLI、无 `/var/run/docker.sock`，也无 PyYAML（无法用 Python 校验
   YAML）。`docker-compose.yml` 与三个 Dockerfile 本轮**未修改**，其 COPY 的
   `proxy/src、origin/src、web/src、web/public、lib` 均已用宿主 Node v22.23.4
   以同一份源码完整跑通 75 项自测与实栈冒烟（镜像基础 `node:20-alpine`，所用
   API 兼容 Node ≥18.17）。**建议在有 Docker 的环境执行
   `docker compose up --build` 后打开 http://localhost:18088，点击“🧪 一键样例”
   做最终容器级与浏览器验收。**
2. **未做真实浏览器人工点击**：沙箱无 Chromium。前端已通过 `node --check`、
   DOM id 交叉核对，并按页面真实调用的同一套 HTTP 契约验证了
   `POST /api/trials` + 轮询 + 两个跨端口统计端点 + 静态资源；DOM 交互/视觉
   未在图形浏览器实测。
3. **上游收尾日志噪声**：中途拒收后代理在收齐 422 响应即销毁“请求体未发完”的
   上游套接字，源站可能记录一条 `HPE_INVALID_EOF_STATE` 的 `client_error`
   （最终轮 3 条，每场景 1 条）。功能与响应完整性不受影响，已在源站
   `clientError` 中按“该连接已发过响应”改为直接销毁；若后续希望日志完全干净，
   可在源站 badformat 拒收后主动 `req.resume()` 排空或在代理侧发 TCP RST 前
   半关闭，属于增强项。
4. 沿用第一轮的演示边界：源站登记册为进程内存、代理单实例、无鉴权/TLS/重试/
   指标；代理仅支持定长 `Content-Length` 上传（chunked 回 501）；页面“客户端”
   由 web 服务端原始 HTTP 客户端扮演（浏览器标准 API 不能设 `Expect`/裸 TCP）。
5. 本轮未创建 git commit（用户未要求）；工作树保持在 `main` 分支的未提交修改
   状态（仓库初始提交以“平台归档”形式记录，索引中旧文件为删除态、工作树为
   新文件，与会话开始时的 git 状态一致）。

