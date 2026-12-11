# 重写进度

目标：把 Go 版 nexusdock 渐进式重写成能跑在 Cloudflare Workers 上的版本。
每阶段结束都可运行、可验证。架构见 ARCHITECTURE.md。

> 状态更新（2026-12-10）：Embedding/向量/语义搜索能力已移除，Recall 搜索统一为字段加权词法检索。下文相关条目为历史进度记录。

## 状态总览

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 地基 | Worker 骨架 + 3 DO + 20 表 schema + 健康端点 + 测试 | ✅ 完成 |
| P1 认证 | admin init/登录/session/CSRF/改密 + 路由守卫 | ✅ 完成 |
| P2 配对与节点 | 配对码 + device token + Node DO WS 握手/心跳/在线表 | ✅ 完成 |
| P3 RPC 桥 | invoke pending 状态机 + 节点 CRUD + runtime 转发 | ✅ 完成 |
| P4 MCP 网关 | /mcp Streamable HTTP + 自有工具 + 节点路由 + OAuth | ✅ 完成 |
| P5 Recall/Workflow | Recall DO + 词法搜索 + workflow 注册表 + 私密笔记 | ✅ 完成 |
| P6 Artifact/加密 | 签名 URL + 分块下载 + 加密备份 | ✅ 完成 |
| P7 前端与运维 | 静态 UI + 安全头 + system status + 部署脚本 | ✅ 完成 |
| P8 可选增强 | Embedding/向量/语义搜索（失败降级） | ✅ 完成 |
| P9 节省模式 | 资源用量取证 + ECONOMY_MODE（写入 -90%） | ✅ 完成 |
| 线上运维 | 误导文案修正 + bootstrap 初始化 + PBKDF2 平台限制修复 | ✅ 完成 |

## ✅ 全部完成（P0–P9 + 线上运维）

最终验证：typecheck ✅ · **64 测试 / 14 文件全绿** ✅ · wrangler dry-run ✅ · 真实部署且线上闭环实测通过。
线上：https://<your-domain> （initialized=true，admin=<admin> 可登录）。
完整决策见 DECISIONS.md，资源取证见 RESOURCE_USAGE.md，逐阶段实现见 IMPLEMENTATION.md。

## P0 已完成明细

- `wrangler.toml`：3 个 `new_sqlite_classes` DO 绑定（CONTROL / NODE / RECALL）
- `src/lib/schema.ts`：照搬原版 20 张表的 DDL + 索引 + 大小写字用户名唯一索引
- `src/lib/constants.ts`：协议常量（版本 "2"、消息/操作类型、超时、TTL）
- `src/lib/errors.ts`：结构化 AppError + 统一 JSON 错误体
- `src/lib/util.ts`：ID/hex/base64url/时间/sha256/常量时间比较
- `src/do/ControlDO.ts`：schema 初始化、health/ready/systemStatus、通用 SQL helper、masterSecret
- `src/do/NodeDO.ts` / `RecallDO.ts`：占位（P2/P5 填充）
- `src/routes/index.ts`：`/health` `/healthz` `/ready` `/v1/system/status` + 3 个 probe + 错误头
- `test/health.test.ts`：6 测试，全绿

### P0 验证结果
- `npm run typecheck`：通过
- `npm test`：6/6 passed
- `npx wrangler deploy --dry-run`：构建成功，3 个 DO 绑定正确

## 关键踩坑（后续别再踩）
1. `wrangler`/`workers-types` 版本要对齐 v5/v4.163+，否则 npm peer 冲突。
2. vitest 用 v3.2（pool 0.8.x 需要），测试里 env 必须用具名导入 `import { env } from "cloudflare:test"`。
3. vitest.config.ts 要设 `isolatedStorage: false`（DO SQLite 的 -shm 文件会触发隔离检查误报）。
4. DO 要启用 SQLite 必须用 `new_sqlite_classes`，不是 `new_classes`。
5. 查询可能不存在的表前先用 `sqlite_master` 检查，否则抛 `no such table`。

## P1 已完成明细
- `src/lib/crypto.ts`：PBKDF2-SHA256(600k) 密码哈希（Workers 无 Argon2，格式标注算法）、token 生成、HMAC
- `ControlDO`：adminInit / login / getSession / csrfToken / verifyCsrf / logout / changePassword / listSessions / revokeSession / logoutOthers / audit + 账号/IP 指数退避限流
- `src/routes/auth.ts`：cookie 解析、requireSession/requireFullSession/requireCsrf 守卫、loopback/HTTPS 判定
- 路由：/v1/auth/* 全套 + /v1/admin/init（仅 loopback + 未初始化）
- 原版 system/status 改为 admin 保护（符合原语义）
- `test/auth.test.ts`：7 测试，全绿

### P1 验证结果
- typecheck ✅ / test 13/13 ✅ / wrangler dry-run ✅（41.65 KiB）

### 错误处理重构（重要）
DO RPC 会把抛出的错误序列化成 `{remote:true}` + message=`${name}: ${message}`，
**所有自定义属性丢失**。最初用 message 文本映射表（脆弱），已重构为：
`AppError.name = "NXErr:<json>"` 自描述编码，路由层 `fromRpcError` 解析 name 还原
code/status/details。以后 DO 里直接 throw AppError 即可，无需维护映射表。
workerd 日志里的 "uncaught exception ... NXErr:..." 是 DO 抛错被路由捕获的正常噪音，非测试失败。

## P2 已完成明细
- schema v2：新增 node_online 表（online/connected_at/last_heartbeat_at/generation）
- `src/lib/protocol.ts`：协议 envelope/Hello/Message 类型（对齐 agentdock-protocol v0.9.0）
- ControlDO：createPairingCode / pair（原子单次消费）/ authenticateDeviceToken /
  updateHello（能力去重 upsert）/ touchNode / setNodeOnline/Offline / listNodes / getNode / updateNode / deleteNode
- NodeDO：`fetch()` WS 升级（WebSocketPair + X-Node-Id）、attach（acceptWebSocket +
  generation + 关旧连接）、webSocketMessage 握手与心跳、alarm 超时、webSocketClose 清理
- 路由：/v1/nodes/pair、/v1/nodes/connect（WS）、/v1/runtime/nodes/* 全套 CRUD
- `test/nodes.test.ts` 6 测试 + `test/ws.test.ts` 2 测试（真实 WS 握手/心跳/坏帧拒绝）

### P2 验证结果
- typecheck ✅ / test 21/21 ✅ / wrangler dry-run ✅（58.66 KiB）

### 关键踩坑
1. DO SQLite 的 `rowsWritten` 是**事务内累计值**，不能用来判断单条 UPDATE 影响行数。
   改用 `UPDATE ... RETURNING` + `.toArray().length` 判断（配对码单次消费）。
2. `WebSocketPair` 在 workers-types v5 里是 `{0:WS, 1:WS}`，用 `pair[0]/pair[1]`；
   Response 101 用 `new Response(null, {status:101, webSocket: client})`。
3. DO 的同步方法经 RPC 调用返回值不可靠；跨 DO 回调都用 async 方法。
4. DO 抛 AppError 跨 RPC 丢属性 → 已用 `AppError.name = "NXErr:<json>"` 自描述解决（见 P1）。

## P3 已完成明细
- NodeDO: pending Map<request_id, deferred>、invoke(op,args) 发 tool.invoke 并等待、
  tool.result/error 按 request_id resolve/reject、8s 超时发 tool.cancel、断连 failAllPending、
  traceparent/tracestate 透传
- `NodeRemoteError`：自描述 name 编码 remote 错误（跨 DO RPC 保 category/code）
- `src/routes/runtime.ts`：proxyToNode 把 HTTP 请求映射成 runtime.request RPC；
  handleRuntimeRoute 覆盖 diagnostics/overview/evolve/tasks/skills/mcp/plugins 通用转发；
  mapNodeError 按 category 映射 HTTP 400/404/409/500/503/504；extractBalancedObject 稳健解析 JSON
- `test/rpc.test.ts` 4 测试：完整 HTTP→WS→节点→HTTP 往返、tool.error 映射、离线/未授权

### P3 验证结果
- typecheck ✅ / test 25/25 ✅ / wrangler dry-run ✅

### 关键设计
- pending 状态放内存 Map，靠活跃 WS + alarm 保活 DO（invoke 期间不休眠），无需外置到 storage
- 等待方是 DO 自己的 RPC 调用（invoke 是 DO 方法），HTTP Worker 只是 await 这个 RPC，不是跨请求长 await
- 这是原版 `pending map[string]chan` 的等价实现，适配 DO 事件驱动模型

## P4 已完成明细
- `src/lib/mcp.ts`：轻量 MCP JSON-RPC 类型/工具（initialize/ping/tools/list/call/resources）
- `src/routes/mcp.ts`：工具注册表 + JSON-RPC 分发；节点工具经 NodeDO.invoke(OP.TOOL_CALL) 路由；
  node_id 路由键从参数剥离；召回/工作流工具先骨架（P5 接真数据）
- `src/routes/mcp-http.ts`：Streamable HTTP（无状态 JSON 响应）、batch、notification 204、
  Bearer（静态 MCP token 或 OAuth access token）/ admin cookie 认证
- ControlDO：mcpToken get/reset/verify + OAuth 全套（DCR、authorize code、PKCE S256、
  token exchange、refresh rotation + replay 检测、access token 校验）
- 路由：/mcp、/.well-known/*、/register、/oauth/authorize(GET 同意页+POST)、/oauth/token、
  /v1/settings/mcp-token(+reset)
- `test/mcp.test.ts` 9 测试 + `test/oauth.test.ts` 4 测试

### P4 验证结果
- typecheck ✅ / test 38/38 ✅ / wrangler dry-run ✅（94.23 KiB）

### 设计说明
- 手写 MCP JSON-RPC 而非引 SDK：Workers 上更轻、可控，覆盖 MCP 核心方法
- OAuth 严格对齐原版：public client + PKCE S256 + DCR + refresh 重放检测（history 表）
- 静态 token 与 OAuth token 共存于 /mcp，失败时返回 WWW-Authenticate resource_metadata

## P5 已完成明细
- `src/lib/recall-schema.ts`：Recall/Workflow/private-notes/lifecycle 表 + 路径白名单
- `src/lib/frontmatter.ts`：frontmatter 解析/生成
- RecallDO：Recall CRUD（路径白名单、确认、覆盖）、字段加权词法搜索、context-index 预算、
  workflow 发布（不可变版本 + 退役 + 词法 match）、private notes（元数据隔离搜索）、lifecycle
- `src/routes/recall-http.ts` withDeviceOrAPIAccess + 全套 REST
- `test/recall.test.ts` 6 测试

## P6 已完成明细
- ControlDO：artifact HMAC 签名/验签（NUL 连接元组，恒定时间比较）
- `src/routes/artifacts.ts`：签名 URL + 公开分块下载（artifact.read RPC、offset/size/sha 强校验、512MB 上限）
- `src/lib/crypto.ts`：AES-GCM 备份加解密（HKDF 派生 key，替代 age/X25519）
- RecallDO：private note 写入时加密备份 + status 验证（ok/stale/missing/invalid）
- `test/artifacts.test.ts` 4 测试（含完整分块下载 + SHA 校验）

## P7 已完成明细
- 复用原版 web_dist 到 `public/`（SPA），wrangler `[assets]` + `run_worker_first`
- 路由：静态资源 immutable 缓存、SPA fallback no-store、安全头（CSP/COOP/CORP/X-Frame/HSTS 就绪）
- Admin bootstrap 支持远程（NEXUS_ADMIN_BOOTSTRAP secret）+ loopback 开发
- `scripts/deploy.sh` 一键部署、`README.md` 完整文档
- `test/ui.test.ts` 4 测试

## P8 已完成明细
- `src/lib/embedding.ts`：OpenAI 兼容 embedding 客户端 + cosine + RRF 融合 + 本地降级 embedding
- ControlDO：AI 设置 get/update（API key AES-GCM 加密，不回显密文）、embeddingConfig 解密
- `src/routes/ai.ts`：AI 设置/embedding status 路由；semanticRank 混合搜索编排
- `/v1/recall/search?semantic=true`：词法 + 语义 RRF 融合，外部 endpoint 挂了自动降级本地/纯词法
- `test/ai.test.ts` 5 测试

## 已知取舍（非缺失）
- 无 R2：内容存 DO SQLite，超大向量 blob 场景可后续加 R2
- Stage3 后台进化 worker 未实现（可选增强的最外层，不影响核心）；AI 设置与 embedding 已就位
- Workflow intent 崩溃恢复简化为单事务（DO 单线程无需 intent 文件）
- 无 Markdown patch/unified-diff 工具（recall_write 支持 replace/append 基础操作）

## P9 资源消耗评估 + 节省模式（2026-11-17）
- 联网核实 Cloudflare Free 限额：rows written 100,000/天、每次 setAlarm=1 行、DELETE 也算写
- 代码取证：NodeDO 每条心跳 setAlarm + touchNode(2 写) → 8640 行/天/节点 → 仅 11 节点耗尽额度
- 本地 DO 实测：1KB recall = 1072 字节/条（膨胀 5%，存储非瓶颈，写入才是）
- 实现节省模式：src/lib/economy.ts + NodeDO.maybeResetAlarm/maybeTouch + ControlDO.audit 跳过 + usageReport
- wrangler ECONOMY_MODE=on 已部署：写入降到 864 行/天/节点（-90%），支撑 115 节点
- GET /v1/system/usage（admin）暴露实时配置与估算
- test/economy.test.ts(4) + test/usage.test.ts(1) 取证断言，9/9 阶段仍全绿
- 详见 RESOURCE_USAGE.md

## 初始化问题修复（2026-11-17）
- 用户线上报「管理员尚未初始化。请在运行 NexusDock 的主机上执行初始化命令」——诊断发现两层问题：
  1. 线上 initialized=false（正常，admin 未建）
  2. 该提示是原版 Go 前端写死文案，Workers 没有「主机」，属误导
- 修复：改 public/ui/assets/*.js 两句文案 → 指向 /v1/admin/init，已部署并线上核对（旧文案 0 残留）
- 新增 scripts/init-admin.sh：一条命令完成「设 bootstrap secret → 输账号密码 → 初始化」，凭证本地输入不进聊天
- 补 test/bootstrap.test.ts(2)：验证远端初始化鉴权路径（无/错 token→404，对 token→放行，loopback→放行）
  此前所有测试都用 loopback 初始化，恰好绕过 bootstrap 路径——这正是用户卡住的地方
- 9/9 阶段仍全绿

## 线上初始化 + PBKDF2 平台限制修复（2026-11-17）
- 用户线上登录报「管理员尚未初始化」，诊断两层：initialized=false + 前端误导文案（Go 版「在主机上执行」，Workers 无主机）
- 修文案（public/ui/assets/*.js 两句）→ 部署 → 线上核对旧文案 0 残留
- 新增 scripts/init-admin.sh（一条龙，凭证本地输入）+ test/bootstrap.test.ts 用独立 DO 名做「空库→bootstrap 初始化→登录」完整闭环（2 测试）
- 路由 control DO 名改为 env.CONTROL_DO_NAME || "global"（仅测试隔离用，生产零变化）
- 用户选择代初始化。**线上暴露真 bug**：workerd WebCrypto 的 PBKDF2 硬上限 100000 次，600000 报
  "iteration counts above 100000 are not supported"——本地 miniflare 无此限制所以测试全过，线上直接 500
- 修复 PBKDF2_ITERATIONS 600000→100000（平台上限），hash 格式 i= 字段保持兼容；文档同步
- **线上实测闭环通过**：设 bootstrap→init HTTP 200（user_id 生成）→登录 HTTP 200→session 有效→/v1/system/status ok
- 初始化后删除 NEXUS_ADMIN_BOOTSTRAP secret + 清理所有临时凭证文件
- 教训：涉及平台运行时限制的（PBKDF2/WS/alarm），本地 miniflare 通过不算数，必须在已部署 Worker 上实测

---
# 产品级闭环推进（验收清单逐条）

## 1/7 真实 Node 端到端 ✅（2026-11-17）

**做了什么**
- `POST /v1/nodes/pair` 改为 **201 Created**（agentdock-protocol v0.9.0 硬要求；此前 200 会让真实节点直接判配对失败）。`test/nodes.test.ts` 断言同步。
- 修复节省模式 alarm 误杀健康连接（DECISIONS D14）：`NodeDO.markSeen()` 只更新 attachment 的 `lastSeenAt`；alarm 固定每 `ECONOMY_ALARM_WINDOW_MS`（默认 5 分钟）检查一次，只关闭超过 60s 无帧的 socket。配置键 `ECONOMY_ALARM_EVERY` → `ECONOMY_ALARM_WINDOW_MS`；写入估算不变（288 alarm 写/天/节点）。
- MCP `tools/list` 合并真实节点工具：`ControlDO.listNodeTools()` 读 hello 上报的 descriptors，同名工具跨节点合并，`node_id` enum 列出提供者；Nexus 自有工具名优先。
- 新增测试：`test/ws.test.ts` 健康连接不被 alarm 关闭；`test/mcp.test.ts` 节点工具可发现 + node_id 路由。

**验证（取证）**
- `npm run typecheck` PASS；`npx vitest run` **65 测试 / 14 文件全绿**；`npm run verify:phases` **11/11**。
- 环境：本地 `wrangler dev`（独立 `--persist-to`）+ 本机真实 AgentDock 可执行文件（独立 `AGENTDOCK_HOME=/tmp/nexus-e2e/home`，未触碰原有 `mcp.nexusdock.co` 配对）。
- 真实 CLI `agentdock nexus pair --endpoint http://127.0.0.1:8799` 成功（201 修复生效）→ 独立 core 连接 → `node.hello` 握手 ready → 节点 `online=1`，hello 上报 26 个能力。
- MCP：`initialize` / `tools/list`（26 个工具 = 4 Nexus + 22 节点）→ `tools/call workspace_context`（带 `node_id`）返回节点真实结果，节点侧 diagnostics 记录到该次 `source=nexus` 调用。
- runtime.request：`GET /v1/runtime/nodes/<id>/diagnostics`、`/overview` 均 200 并返回节点真实数据。
- 稳定性：连接持续 7 分钟、跨过一个 5 分钟 alarm 窗口仍 `online=1`，无断连（此前实现在 60s 就会被自己的 alarm 掐断）。期间无源码改动。

**还剩什么**
- 线上（workers.dev）复验未做——需要用户在浏览器创建一次性配对码；本地 workerd 已验证协议与 alarm 行为，线上剩余差异主要在域名/TLS/public_url。
- 前端交互链（验收 4）单独推进。

## 2/7 错误与边界 ✅（2026-11-17）

**做了什么**
- 新增 `test/errors.test.ts`（8 测试），逐条钉住关键失败路径：
  - 配对码过期 → `AGENTDOCK_PAIRING_CODE_INVALID`（`createPairingCode(ttlMs)` 现在接受 TTL，生产默认 `PAIRING_TTL_MS=10min`）
  - 无效 device token → 401
  - 已禁用节点连接 → 401
  - `node.hello` 的 device_id 与配对不一致 → 1008 关闭
  - 登录连续失败 → `RATE_LIMITED` 429
  - 节点离线（HTTP runtime 代理）→ **503 `AGENTDOCK_CONNECTION_UNAVAILABLE`**
  - invoke 超时 → 拒绝并发出 `tool.cancel`（request_id 对应）
  - 离线节点直接 invoke → `AGENTDOCK_CONNECTION_UNAVAILABLE`
- **修了一个真实 bug**：`runtime.ts` 的 `mapNodeError` 把 workerd 在跨 RPC 错误上统一设置的 `remote: true` 当成 NodeRemoteError 载荷，离线节点被映射成 **500** 而不是 503。现在先走 `fromRpcError()`（保留 NodeDO 的 code/status），且只有 `remote` 是对象时才当载荷解析。
- 清理 `artifacts.ts` 中从未生效的 `bridgeCaps/caps` 死代码（getNode 不返回该字段）。

**验证**
- `npx vitest run test/errors.test.ts` 8/8 通过；`test/rpc.test.ts` 4/4 未回归；typecheck PASS。
- 已有覆盖确认：PKCE 失败/重放（oauth）、artifact 篡改与最终 SHA（artifacts）、配对码重用（nodes）。

**还剩什么**
- 512MB artifact 上限（413）与 DCR 1000 客户端上限（429）代码路径存在，但构造真实载荷成本过高，未做端到端测试；属已知可接受缺口。

## 3/7 可观测性 ✅（2026-11-17）

**做了什么**
- 新增 admin 端点 `GET /v1/system/ops`，返回：
  - `nodes: { total, online }`（来自 `agentdock_devices` + `node_online`）
  - `today_estimated_writes: { per_node_daily, node_count, day_fraction, estimated, note }`（按 economy 配置 × 节点数 × UTC 当日进度估算，明确标注 estimate）
  - `recent_errors`：最近 20 条 5xx
- schema v2→v3：新增 `ops_errors` 表（`CREATE TABLE IF NOT EXISTS`，升级不丢数据）；`initialized_at` 改为首次写入后不再覆盖。
- 路由层 5xx 时通过 `ctx.waitUntil(control.recordError(...))` 记录 `{request_id, method, path, code, status, message}`；环形上限 100 条（超限一次 DELETE 裁剪）。telemetry 失败不会掩盖原始错误。
- 新增 `test/ops.test.ts`（2）：未授权 401；真实触发一次节点离线 503 → ops 里能查到对应 request_id/code/path，且节点计数与估算字段完整。

**验证**
- `npm run typecheck` PASS；`test/ops.test.ts` + `test/economy.test.ts` + `test/health.test.ts` 12/12 通过。
- 本地 `wrangler dev` 实跑：`GET /v1/system/ops` 200，返回 `nodes.total=1, online=1, estimated=161, recent_errors=[]`（schema 自动升级到 v3）。

**还剩什么**
- `estimated` 是估算而非 Cloudflare 实测计数（Worker 内拿不到当日真实 rows written）；端点已如实标注。

## 4/7 前端可用 ✅（2026-11-17）

**做了什么**
- 用真实浏览器（Playwright CLI）对本地 `wrangler dev` 逐项点通：登录页 → 节点列表 → 配对码弹窗 → Recall 浏览。
- 从原版编译产物中取证 UI 消费的字段，修正 4 处后端契约（DECISIONS D15）：
  - 配对码接口返回 `{ pairing: { code, expires_at } }`（原先顶层 `code`，弹窗不出现）
  - 节点对象暴露 `capabilities` 数组（原先 `capabilities_json`，UI 显示 0 个节点工具）
  - Recall 列表项补 `name/type:"file"`、读取/写入返回 `{ recall }`
  - 卡片列表返回 `{ cards }`（新增 `RecallDO.recallCards`）；移动接受 `{from_path,to_path}`
- 登录页「请在运行 NexusDock 的主机上…」改为指向 `/v1/admin/init`（Workers 无主机）。
- 测试同步：`test/recall.test.ts` 增加 UI 契约断言；`test/nodes.test.ts` 改配对码响应；`test/auth.test.ts` 用 `SCHEMA_VERSION` 代替硬编码。

**验证（真实浏览器 + 截图）**
- 登录：`e2eadmin` 登录成功，进入总览；Session 过期时弹「重新登录」→ 登录页。
- 节点：显示「1 个节点 · 1 在线」「E2E Node」「在线 · 26 个节点工具」。
- 配对：点「配对设备」出现弹窗，含一次性配对码与完整命令 `agentdock nexus pair --endpoint http://127.0.0.1:8799 --code pair_...`。
- Recall：写入 `recall/docs/ops/e2e-demo.md` 后，页面显示 1 文件/3 目录；展开 recall → docs → ops 打开条目，右侧渲染标题与正文。
- 回归：typecheck PASS；全量 75 测试 / 16 文件全绿；verify:phases 13/13（新增 P10 可观测性与错误边界阶段；修复 auth 测试的 schema 版本硬编码后）。

**还剩什么**
- 原版 UI 仍引用少量 Workers 未实现的端点：`/v1/embeddings/reindex`、`/v1/settings/ai/test/:id`、`/v1/evolution/lifecycle`（对应「向量召回/进化」页签的按钮）；核心四流程不受影响。
- 「会话已过期」弹窗会把后端英文 `not logged in` 原样显示；如需打磨文案再单独处理。

## 5/7 数据不丢 ✅（2026-11-17）

**做了什么**
- 用同一 `--persist-to` 目录验证「重启后仍在 DO」：写入 → 杀 wrangler/workerd → 原目录重启 → 复读。
- 覆盖三类数据 + 会话 + schema：
  - Recall：`recall/docs/ops/e2e-demo.md`（正文/frontmatter 完整）
  - Workflow：`e2e-deploy@1.0.0` 仍为 active
  - 私密笔记：`private-notes/e2e-secret.md` 正文可读；备份状态 `encrypted_backup_ok=true`
  - 管理会话：重启前的 Cookie 仍可用（token hash 在 Control DO）
  - 节点：真实 AgentDock 自动重连，`online=1`、26 个能力
- schema v3 的 `ops_errors` 表在重启后自动存在（`ensure()` 幂等建表，无数据丢失）。

**验证**
- 重启后 `GET /v1/auth/status` = initialized:true；上述读取全部 HTTP 200 且内容一致。
- `GET /v1/system/status` schema_version=3、database ok。

**还剩什么**
- 线上「新部署」的持久化未复测（未部署）；Cloudflare DO 存储按 DO ID 持久，重部署不换 ID，机制上等价。若用户同意线上复验，可作为验收 6 的一部分一起做。

## 6/7 部署可复现 ✅（脚本与 runbook 完成，线上复验待批准）（2026-11-17）

**做了什么**
- 重写 `scripts/deploy.sh` 为一条龙：登录态检查 → `typecheck` + 全量测试 → 写入 `PUBLIC_URL` → 生成 `NEXUS_MASTER_SECRET`（已存在则保留，用 `secret list` JSON 解析判断）→ `wrangler deploy` → 轮询 `/health` `/ready`（最多 30 次）→ 未初始化则自动进入 `init-admin.sh` → 打印控制台/MCP/运维端点。
- 重写 `scripts/init-admin.sh`：凭证通过环境变量传给 Python（不出现在 argv）、登录验证、成功后发现删除一次性 `NEXUS_ADMIN_BOOTSTRAP`（失败则打印手动命令）；重置说明改为「删除 Worker → 重新部署」（Workers 无主机内恢复命令）。
- `wrangler.toml` 的 `PUBLIC_URL` 从空改为线上 origin `https://<your-domain>`（此前为空会导致 `node.ready.public_url` 空、OAuth 回调不可用）；`npm run dev` 显式注入本地 `PUBLIC_URL=http://localhost:8787`。
- README 部署段同步为新脚本与手工等价步骤。

**验证**
- `bash -n scripts/deploy.sh`、`bash -n scripts/init-admin.sh` 通过。
- `npx wrangler deploy --dry-run` 通过，绑定与 vars 正确（PUBLIC_URL 已非空）。
- 未执行真实 `wrangler deploy`（对外动作，需用户批准）。

**还剩什么**
- 线上真实部署 + 线上健康/初始化复验：需要用户确认后执行（会更新现有线上 Worker，并可能要求重新初始化/域名确认）。
- 线上当前部署是否带 `PUBLIC_URL` 需部署后核对 `/v1/system/status` 与 `node.ready.public_url`。

## 7/7 回归保护 ✅（2026-11-17）

**做了什么**
- `scripts/verify-phases.sh` 增加两个阶段：`P10 可观测性`（test/ops.test.ts）与 `产品级 错误与边界`（test/errors.test.ts），从 11 项扩到 13 项。
- 本轮新增/修改功能均带测试：
  - 配对 201 + 配对码过期：test/nodes.test.ts、test/errors.test.ts
  - alarm 不误杀健康连接：test/ws.test.ts
  - 节点工具可发现：test/mcp.test.ts 断言 tools/list 合并与 node_id enum
  - 离线/超时/禁用/身份不匹配/限流：test/errors.test.ts（8）
  - ops 端点与 5xx 记录：test/ops.test.ts（2）
  - Recall UI 契约（file 列表、`{recall}`）：test/recall.test.ts
- 修掉一个测试自身的隐患：auth 测试硬编码 `schema_version=2`，schema 升到 3 后改为引用 `SCHEMA_VERSION` 常量。

**验证（最终全量）**
- `npm run typecheck`：PASS
- `npx vitest run`：**75 测试 / 16 文件全绿**
- `npm run verify:phases`：**13/13 阶段通过**
- `npx wrangler deploy --dry-run`：通过，`PUBLIC_URL=https://<your-domain>`，上传 156.42 KiB（gzip 37.41 KiB）

**还剩什么**
- 无代码侧回归缺口。

## 线上复验（验收 6 收尾）+ 用户报障修复（2026-11-17）

**用户报障（线上）**
1. `GET /v1/settings/mcp` → 404。
2. `POST /v1/settings/mcp-token/reset` → `CSRF_FAILED`。

**根因与修复**
- `/v1/settings/mcp` 从未实现。按随包 UI 读取的字段补齐：GET 返回 `{token, mcp_apps_enabled}`；PUT（CSRF 保护）更新聊天卡片开关。存储用 `app_meta.mcp_apps_enabled`。
- CSRF 根因：UI 从 `session.csrf_token` 取令牌并自动加 `X-CSRF-Token`，但登录/`/v1/auth/session` 只返回顶层 `csrf_salt`，导致 UI 从不发送 CSRF 头。现在两者都在 `session.csrf_token` 返回真实令牌（并移除无消费者的 `csrf_salt`）。
- 顺带修正 `/v1/auth/sessions` 的键为 UI 期望的 `items`。
- 测试：`test/auth.test.ts` 断言 session 内 CSRF；`test/mcp.test.ts` 新增 MCP 设置页契约（GET/PUT、无 CSRF→403、开关持久化）。全量 **76 测试 / 16 文件**。

**线上部署与复验（真实验证）**
- 用 `scripts/deploy.sh` 重新部署（Version `f7c0c4e2-8cea-497a-889f-f005b4a7c299`），health/ready OK。
- 线上管理员登录成功，`session.csrf_token` 存在；`GET /v1/settings/mcp` 200；PUT 开关 200；`/v1/auth/sessions` 返回 `items`。
- 线上真实节点闭环：一次性配对码 → 真实 AgentDock CLI 配对（201）→ core 连接握手（`NexusDock node connected`）→ 节点在线、26 个能力 → 线上 `tools/list`（4 Nexus + 22 节点工具）→ `tools/call workspace_context` 返回真实结果 → `/diagnostics` 与 `/overview` 经 runtime.request 200。
- 浏览器真实点通：线上登录 → 总览显示「1/1 在线」→ 设置/MCP 接入页正常加载、Access Token/重置按钮/聊天卡片开关 → 切换开关成功（证明 CSRF 修复生效）。
- 测试结束后已删除临时节点、停止临时 core、清理全部临时凭证与截图。

**仓库硬化（用户要求）**
- `wrangler.toml` 不再保存域名；`scripts/deploy.sh` 从 `.env.local` 读取 `NEXUS_PUBLIC_URL` 并通过 `wrangler deploy --var` 注入（不落仓库）。
- `.env.local`（真实域名）与 `.env.*`、`.dev.vars*`、`.wrangler/`、截图目录全部 gitignore；新增 `.env.example`。
- 全仓库扫描：staged 文件中无域名/用户名/密码/token/配对码/长 hex 凭证。

---

## 性能治理与 AgentDock 联动增强（2026-11-18）

**做了什么（D19 / D20）**
- **性能治理（Workers 侧）**：
  - DO 实例缓存 `schemaReady`、`masterSecret`、`mcpToken`、`mcpAppsEnabled`、`EconomyConfig`，模块内缓存 `HMAC`/`HKDF` 基础 `CryptoKey`（上限 8 条）。
  - 合流与单 RPC 化：`ControlDO.authenticateMcpRequest()`、`RecallDO.recallBatchForSemantic()`、`RecallDO.recallLint()`、`RecallDO.privateNoteFullStatus()`；`login()`/`getSession()` 内置 `csrfToken` 消除冗余 CSRF RPC；消除 `env.__traceparent` 并发竞态；路由改静态导入并原地写响应头。
  - `systemStatus()` 移除 `PRAGMA quick_check` 全库扫描改用 `SELECT 1`；`RecallDO.search()` 启用主键范围前缀裁剪与零分配 `indexOf`；`ControlDO.updateHello()` 在非空 `tool_contract_hash` 未变时跳过大合约 JSON 重写；`recordError()` 改单 SQL 裁剪；`artifacts.ts` 下载按 64 MiB 单缓冲区预分配（防 128 MiB Isolate OOM）。
- **Workers ↔ AgentDock 联动与版本标识**：
  - Workers 在响应头（`X-Nexus-Edition: workers`、`X-Nexus-Version`、`X-Nexus-Protocol-Version: 2`、`X-Nexus-Contract-Version: 0.9.0`）、`POST /v1/nodes/pair` 201 JSON、`node.ready` 帧及 `/v1/system/status` 统一声明 Workers 版本与协议号。
  - `MCP tools/call` 透传白名单上游头与 W3C `traceparent`/`tracestate`；`lifecycle/query` 补齐过滤参数与 `count`。
  - `~/Dev/AI/agentdock` 的 `nexusbridge`、`command_nexus`、`evolution/client.go` 识别并持久化 Workers 版本与协议号，接入 `tool.call` 上游头与 `nexus-bridge/workers (...)` UA，并修复 Workers 409 `LIFECYCLE_REVISION_CONFLICT` 识别。
- **新增测试**：`test/perf-and-linkage.test.ts` 与 `agentdock` 侧 5 项单测（`identity_test.go`、`connection_state_test.go`、`client_test.go`、`command_nexus_test.go`、`service_test.go`）。

## OAuth 客户端管理（2026-11-20）

- 「设置 → MCP 接入」按授权展示客户端名称、状态、User-Agent 和最近 MCP 请求。每条授权可单独设置备注和撤销。
- ControlDO SQLite v4 通过附加表保存备注和 UA。先记录成功令牌请求的 UA，收到客户端的 MCP UA 后优先展示后者。高频请求每五分钟最多更新一次最近活动，首次采集 MCP UA 可以提前写入。
- 如需回滚，可部署之前的 Worker 版本。附加表随数据库保留。已撤销的客户端需要重新授权。
- 类型检查、109 个测试及 Wrangler dry-run 均通过。用本地 Workers 与模拟 macOS UA 实测备注保存和清空、独立撤销、中英文以及桌面和 390×844 暗色视图。









## MCP 工具策略（2026-12-07）

- **做了什么（D22）**：Nexus 云端新增 `/v1/settings/tools`——GET 读回当前策略与工具注册表，POST 接收 `toggle` / `save` / `activate` 三个动作。控制台新增「系统 → 工具策略」页：Nexus 自有工具与节点工具一起按名称开关，可把当前组合存成 Profile 并随时切回。
- **执行位置**：策略状态存 ControlDO 的 `app_meta.tool_profiles`（单个 JSON 键，无新表，`SCHEMA_VERSION` 不变）；`/mcp` 的 `tools/list` 过滤停用工具，`tools/call` 拦截停用工具（缓存过工具列表的客户端也调不通）；`/mcp/manual` 手动桥接不受约束。策略随 `authenticateMcpRequest` 批量回传，`/mcp` 热路径不额外增加 DO RPC。
- **新增文件**：`src/lib/tool-profiles.ts`（纯逻辑，无 I/O）、`src/routes/tools.ts`（管理端路由）、`web/src/pages/ToolsPage.tsx`（控制台页）、`test/tool-profiles.test.ts`（17 项）。
- **验证**：`npm run typecheck` 与 `npm run web:typecheck` 通过；全量 **25 文件 / 142 用例**连续两轮全绿；本地 wrangler dev 实测——关闭 `recall_write` 后 `/mcp` 的 `tools/list` 只剩 6 个工具，`tools/call recall_write` 返回 `Tool "recall_write" is disabled by the Nexus tool policy.`；浏览器实测开关、保存 Profile、切换 Profile、刷新后状态保持。
- **已知取舍**：离开 `default` 后组合即白名单，新上线节点的工具默认不暴露，需手动开启（控制台已写明）；编辑工具会解除当前 Profile，需显式保存。

## 请求头全量透传（2026-12-07）

- **做了什么（D23）**：`runtime.request` 与 `tool.call` 转发给节点时，不再按白名单筛请求头——客户端发来的头整份照传（键一律小写、空值丢弃），只保留凭证黑名单 `authorization` / `cookie` / `proxy-authorization` / `x-csrf-token`。节点侧 `agentdock` 的记录上限同步从 16 条 / 256 字节抬到 48 条 / 1024 字节，否则放开了节点也只记 16 条。
- **改动文件**：`src/lib/forward-headers.ts`（删白名单、`buildForwardHeaders` 去掉 `hasBody` 参数）、`src/routes/runtime.ts`、`src/routes/mcp-http.ts`（调用点）、`agentdock/internal/observability/context.go`（上限）。
- **同时作废的旧规则**：D18 的「有 body 时把 `content-type` 钉成 `application/json`」不再执行。`headers` 的语义是「客户端请求头快照」，载荷类型由信封结构决定（body 是已解析的 JSON 值），节点侧不按 content-type 解析。相应地 `test/rpc.test.ts`、`test/parity-routes.test.ts` 两条契约用例改成断言「照实转发、不发明」。
- **新增测试**：`test/forward-headers.test.ts`（4 项：整份放行、凭证拦截且大小写不敏感、键小写与空值丢弃、`content-type` 照实转发）；`test/rpc.test.ts` 端到端补 `origin` / `referer` / `cf-*` / `sec-fetch-site` 断言；`agentdock/internal/observability/context_test.go` 新增「真实浏览器头集合不被截断」用例（样本 25 条，旧上限 16 会先失败）。
- **验证**：`npm run typecheck` 通过；全量 **26 文件 / 146 用例**全绿；`agentdock` 侧 `go test ./internal/observability/ ./internal/runtimeapi/ ./internal/nexusbridge/` 全绿（154 + 185），`gofmt` 与 `go vet` 无告警。
- **已知取舍**：节点 trace 里的 `content-type` 是客户端声明值，可能与信封中的 JSON body 不一致（看 body 判断载荷类型）；`host` / `content-length` 原样进记录，读的人容易误读成「节点收到了这个 host」；`x-forwarded-for` 可被客户端伪造，溯源时不能当真实来源 IP。

> 2026-12-11：recall / workflow 模板 / private notes 已整栈砍除（工具、存储、HTTP 路由、网页三页）；`agentdock_context.shared.rules` 现为空。
