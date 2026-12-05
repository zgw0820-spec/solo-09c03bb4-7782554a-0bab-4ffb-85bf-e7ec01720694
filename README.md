# 分站慢链路构建包上传 · HTTP/1.1 `100-continue` 门控代理

分站经慢链路上传构建包时，制品库若发现**同名包**，应能在**正文发出之前**退回，避免大体积正文白走慢链路。
本项目用纯 Node.js（零第三方依赖）实现：

- **分站代理**（`proxy/`）：HTTP/1.1 反向代理，只处理 `Content-Length` 定长上传；
  无论客户端是否直发正文，代理向源站发请求头时一律带 `Expect: 100-continue`，
  自请求头发出起，**收到源站 100 或等待时限到期**才放行正文；
  客户端在等 100 时，代理只在放行那一刻回 100；
  放行前收到拒收则原样转回源站状态码，**源站实收正文为 0**；
  **放行转发途中收到最终拒收（如源站流式校验发现格式不符回 422）时，代理在同一刻
  停止把余下正文送向慢链路**（已交给传输层的在途字节允许到达），并把源站状态码与
  流式错误体逐段转回客户端——客户端无需传完整个包即可读全响应；拒收后正文管线以
  “只计数丢弃”模式继续排空客户端剩余正文，keep-alive 连接可直接复用；需要关连接时
  等响应发完再关；
  超时放行兼容只等正文的旧源站，迟到的 100 只记录、不重复放行；
  正文全程流式 `pipeline` + 背压，代理内存不随包长增长。
- **样例制品库源站**（`origin/`）：四种可切换行为——
  `agree`（延时后回 100）、`reject`（同名包正文前 409）、`bodyonly`（旧源站从不回 100，只等正文）、
  `badformat`（先正常 100 协商，流式收到 `badAt` 字节部分构建包后判格式不符回 **422**，
  错误说明分两段、间隔 `errDelay` 毫秒 chunked 流式发出）；
  增量 SHA-256 与逐字节计数，内置两个预置同名包。
- **试传页**（`web/` + `web/public/`）：可切换“等待 100 / 直发正文”客户端，
  调节等待时限、源站同意延时、包大小、慢链路限速、源站模式与包名；
  另有**“🧪 一键样例：传到一半源站回 422”按钮**，自动配好 badformat 复现场景，
  结果区展示**源站实收字节数、代理截断点与完整的两段错误说明**；
  试传中实时显示**客户端 / 代理 / 源站**各自字节数，结束后显示**开传耗时、放行原因、状态码与哈希校验**，
  并有事件时间线。浏览器无法设置 `Expect`/裸 TCP，页面通过 `web` 服务内置的
  原始 HTTP 客户端（`lib/trial-client.js`，与自动化自测共用）真实发起两种客户端行为。

## 拓扑与端口

| 服务 | 容器内端口 | 宿主机映射 | 说明 |
|---|---|---|---|
| `web` 试传页 | 8088 | **http://localhost:18088** | 页面 + 试传任务 API |
| `proxy` 分站代理 | 8080 | **http://localhost:18080** | 门控代理；`/__proxy/stats` 统计 |
| `origin` 样例源站 | 9000 | **http://localhost:19000** | 制品库；`/__origin/stats` 统计 |

页面里的统计基址默认按当前主机名 + 上述端口生成，可在“统计端点地址”中修改。

## 方式一：Docker Compose（推荐交付形态）

```bash
docker compose up --build        # 启动三个服务（首次构建仅 COPY 源码，无 npm install）
# 打开 http://localhost:18088
docker compose down              # 停止
```

三个服务均基于 `node:20-alpine`，无任何 npm 依赖；compose 带健康检查与依赖顺序
（origin 健康后启动 proxy，proxy 健康后启动 web）。

> 本仓库开发/验收沙箱内没有 Docker 运行时（无 `docker` CLI、无 `/var/run/docker.sock`），
> 因此 Compose 未在该沙箱内实际执行；全部运行逻辑已用同一份源码在宿主 Node v22 上实测，
> 详见 [`REPORT.md`](./REPORT.md)。

## 方式二：宿主直接运行（无需 Docker）

要求 Node.js >= 18.17（开发实测 v22.23.4）。

```bash
bash scripts/run-local.sh
# 页面 http://127.0.0.1:18088 ；Ctrl-C 停止
```

或分开启动（三个终端）：

```bash
ORIGIN_PORT=19000 node origin/src/server.js
PROXY_PORT=18080 ORIGIN_URL=http://127.0.0.1:19000 node proxy/src/server.js
WEB_PORT=18088 PROXY_URL=http://127.0.0.1:18080 node web/src/server.js
```

## 自动化自测

```bash
node test/selftest.mjs
# 默认：脚本自行拉起 origin/proxy/web（proxy 带 --expose-gc），跑完自动清理；
# 若 18080/19000/18088 上已有健康栈（compose 或 run-local），会自动探测并直接对其测试；
# 也可显式指向任意已运行的栈：
PROXY_URL=http://127.0.0.1:18080 \
ORIGIN_URL=http://127.0.0.1:19000 \
WEB_URL=http://127.0.0.1:18088 \
  node test/selftest.mjs
```

覆盖 11 组场景：正常 100 放行（expect/direct）、同名提前拒收（expect/direct）、
旧源站超时放行、超时后迟到 100 只传一遍、chunked 被 501 拒绝且不转发、
32 MiB 流式上传内存平稳与哈希一致、试传页 API 全链路，以及本次新增的
**T9 正文中途 422（10 项断言：状态码/两段说明/门控照旧/mid-body 标记/上游写入冻结在部分前缀/源站部分实收）**、
**T10 慢客户端未传完即收全两段说明 + 两段到达间隔 + 排空后同一 keep-alive 连接复用 GET 200（7 项）**、
**T11 `Connection: close` 下完整响应发完后套接字才关闭（4 项）**。

## 命令行手动试传

```bash
node scripts/trial-client.mjs --help
# 等待 100 + 同名拒收
node scripts/trial-client.mjs --mode expect --origin reject --name existing-pkg.bin
# 旧源站 + 250ms 超时放行
node scripts/trial-client.mjs --mode expect --origin bodyonly --wait-timeout 250
# 超时先放行、迟到 100：同意延时 900 > 时限 200，512KiB 限速 256KiB/s
node scripts/trial-client.mjs --origin agree --agree-delay 900 --wait-timeout 200 \
  --size 512KiB --rate 256KiB/s
# 中途格式不符 422：源站收到 64KiB 部分包后拒收，两段说明间隔 350ms，
# 1MiB 包经 128KiB/s 慢链路（--rate 支持 128KiB/s 这类带 /s 的写法）
node scripts/trial-client.mjs --mode expect --origin badformat \
  --name gsb-bad-format-build.tar.gz --bad-at 64KiB --err-delay 350 \
  --size 1MiB --rate 128KiB/s --agree-delay 200
```

## 关键 HTTP 行为（门控时序）

```
客户端                分站代理(:8080)                 样例源站(:9000)
  │  PUT /packages/x  │                                │
  │  Expect:100?      │  PUT /packages/x               │
  │  (expect 模式等待) │  Expect: 100-continue  ──────▶ │ 发头即计时 t0
  │                    │                                │
  │                    │   ◀──── 100 Continue（agree 延时后）
  │                    │  或 t0+waitTimeout 到期       │
  │  ◀── 100 Continue  │  （仅当客户端在等；放行时刻）   │
  │  （放行时才回）     │                                │
  │  ═══ 正文流（背压）═▶│  ═══ Meter 计数/限速/透传 ═══▶│ 计数+SHA256
  │                    │                                │
  │  ◀── 200 JSON ─────│  ◀──── 200 JSON ──────────── │
```

拒收分支（放行前）：源站在正文前回 `409` → 代理在门控未放行时收到最终响应 →
立即把 `409` 与 JSON 体转回客户端（并给直发客户端的在途正文做排空丢弃），
代理从未向源站写正文。

中途拒收分支（放行后、正文转发到一半）：源站流式校验读到部分构建包后回 `422`
（`mode=badformat` 样例把错误说明分两段、延时 chunked 发出）→ 代理在
`response` 事件中发现正文腿尚未结束，立即调用 `MeterTransform.stopUpstream()`：
清掉限速待发块，此后客户端块只计数、丢弃，**不再向源站写余下正文**
（已进入 `upReq`/内核发送缓冲的前缀允许到达源站）；同时 `meter.unpipe(upReq)`
切断上游腿并阻止 pipe 传播 `end()`（避免以“Content-Length=全包、实写=前缀”的
截断请求污染上游连接）；`req -> meter` 腿保留，以背压把客户端剩余正文读空计数，
**keep-alive 客户端的本次请求正文被排空，同一连接可直接复用**；
源站 `422` 状态码与两段错误体由独立 `pipeline(upRes, res)` 逐段流式回传，
客户端无需传完整个包即可读全；上游响应体收完后才 `upReq.destroy()` 清理
proxy→origin 套接字。若客户端请求带 `Connection: close`，Node 在响应发完后
由 HTTP 栈关闭连接（自测 T11 校验关闭时刻不早于响应体读完）。

代理响应附带可观测标记头：`X-Proxy-Gate-Outcome`（`continue`/`timeout`/`rejected`）、
`X-Proxy-Gate-Wait-Ms`（发头到放行/拒收的耗时）、`X-Proxy-Client-Expect`、
`X-Proxy-Client-Continue-Sent`、`X-Proxy-Proxy-Bytes-Read`、`X-Proxy-Upstream-Bytes-Written`；
中途拒收额外带 `X-Proxy-Reject-Phase: mid-body`（放行前拒收为 `early`）与
`X-Proxy-Stop-At-Upstream-Bytes`（切断时已提交源站的字节数），
源站侧另有 `X-Origin-Bytes-Read`、`X-Origin-Reject-At-Bytes`、`X-Origin-Segments`。

## 端点

- `GET /__proxy/health`、`GET /__proxy/stats[?uid=...] [&gc=1]`
- `GET /__origin/health`、`GET /__origin/stats[?uid=...]`、`GET /__origin/packages`
- `GET /api/health`、`POST /api/trials`、`GET /api/trials/:id`、`POST /api/trials/:id/abort`（web）
- 上传：`PUT /packages/<包名>?mode=agree|reject|bodyonly|badformat&agreeDelay=<ms>`
  （`badformat` 另支持 `&badAt=<字节>` 探针拒收阈值、`&errDelay=<ms>` 两段说明间隔）

控制头（仅代理读取，不下发源站）：`X-Proxy-Wait-Timeout-Ms`、`X-Proxy-Upstream-Rate-Bps`。
所有统计端点均返回 `Access-Control-Allow-Origin: *`，供试传页跨端口轮询。

## 目录结构

```
.
├── docker-compose.yml          # 三服务编排（端口/健康检查/网络）
├── proxy/
│   ├── Dockerfile  package.json
│   └── src/server.js           # 门控代理核心（checkContinue 接管 + 一次性门控 + Meter）
├── origin/
│   ├── Dockerfile  package.json
│   └── src/server.js           # 样例制品库：agree/reject/bodyonly + 统计 + SHA256
├── web/
│   ├── Dockerfile  package.json
│   ├── src/server.js           # 静态托管 + 试传任务 API/SSE 轮询
│   └── public/                 # index.html / app.js / styles.css 试传页
├── lib/trial-client.js         # 共享原始 HTTP/1.1 客户端（页面后端与自测共用）
├── scripts/run-local.sh        # 无 Docker 时一键拉起
├── scripts/trial-client.mjs     # CLI 手动试传
├── test/selftest.mjs           # 75 项断言自测（T1–T11，含中途 422/keep-alive 复用/关连接时序）
├── README.md
└── REPORT.md                   # 实现内容 / 实测结果 / 未完成项
```
