# NexusDock on Cloudflare Workers — 架构与渐进式路线

## 为什么能重写

原版 `nexusdock` 是 Go 单体，依赖三样 Workers 没有的东西：

| Go 原版依赖 | Workers 替代 |
|---|---|
| 可写文件系统（`/var/lib/nexus`、`/recall`） | Durable Object SQLite（结构化）+ R2（正文/blob）+ Secrets（密钥） |
| `http.Hijack()` + gorilla/websocket | `WebSocketPair` + DO `acceptWebSocket` + Hibernation API |
| 进程内内存状态（Hub、pending map、在线表） | Durable Object（单线程、可休眠、状态外置到 DO storage） |

Go 代码是**参考规格**，不是可移植代码。这是用 TypeScript 对协议与行为做等价重写。

## 架构总览

```
                    Cloudflare Worker (fetch 入口)
                    ├─ 路由分发 / 认证前置 / CORS
                    └─ 静态 Web UI (Assets)
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
  ┌──────────┐         ┌──────────────┐      ┌────────────┐
  │ Control  │         │  Node DO     │ ×N   │ Recall/R2  │
  │ DO       │◀───────▶│ (per nodeID) │      │ 内容对象    │
  │          │  registry│ WS hibern.. │      └────────────┘
  │ SQLite:  │         │ pending RPC  │
  │ users    │         │ heartbeat    │
  │ sessions │         │ artifact 流  │
  │ oauth    │         └──────────────┘
  │ nodes    │
  │ pairing  │      ┌────────────────┐
  │ audit    │      │ Recall DO      │
  │ settings │      │ SQLite 索引 +  │
  └──────────┘      │ 词法/向量搜索   │
                    └────────────────┘
```

### 分区决策

- **单个 Control DO**（`ControlDO`）：账号、session、OAuth、节点注册表、配对码、工具契约、审计、设置。全局强一致；这是原版控制库 `nexus.db` 的等价物。工作量集中但数据小。
- **每节点一个 Node DO**（`idFromName(nodeID)`）：持有该节点的 WebSocket、pending RPC、心跳 alarm、artifact 下载预算。隔离节点故障与连接风暴，避免全局热点。
- **Recall DO**：Recall/card/lifecycle/workflow/private-notes 的**索引与元数据**（DO SQLite），正文放在 DO storage 或 R2。
- **R2 bucket**（`RECALL_BLOB`）：Recall 正文、workflow 模板发布物、artifact 缓存、age 密文备份。

## 核心机制映射

### 1. 节点 WebSocket（原 Hub）

原版：`Hub.nodes map[string]*nodeConnection` + `pending map[string]chan` + readLoop。

重写：
- `GET /v1/nodes/connect` → Worker 建 `WebSocketPair`，把 server socket 通过 RPC 交给 `NodeDO` 的 `accept()`。
- Node DO 用 `ctx.acceptWebSocket(ws)` 进入 Hibernation；`webSocketMessage/Close/Error` 回调驱动。
- 握手沿用协议 envelope（`node.hello` → `node.ready`，`protocol_version="2"`）与心跳（`node.heartbeat`，30s）。
- **pending RPC**：`invoke(op, args)` 生成 `req_...`，写进 DO storage `pending` 映射（request_id → {status, createdAt}），通过 `ws.send()` 发 `tool.invoke`；`webSocketMessage` 收到 `tool.result/error` 时按 request_id 解析。等待方用 DO 内部 Promise + alarm 超时（8s），不用跨请求长 await。
- **在线状态**写入 Control DO 的 `nodes.online` 字段（带 heartbeat 时间戳），由 `webSocketClose` / alarm 清理。
- **心跳超时**用 Node DO alarm（60s 无消息则 close）；每次消息重置。

### 2. 配对（原子单次消费）

原版事务：`UPDATE pairing_codes SET used_at WHERE used_at IS NULL AND expires_at > now` + `RowsAffected==1`。

重写：Control DO 是单线程的，直接在 DO 内做 `UPDATE ... RETURNING` / 检查 changes，天然串行化，单次消费语义自动满足。配对成功后签发 device token（只存 hash）。

### 3. 认证（四套身份）

- **Web Session**：Cookie `nexus_session`（HttpOnly/SameSite=Strict/Secure），Control DO 存 token hash + csrf salt + 过期时间；CSRF = `HMAC(masterSecret, sessionToken|csrfSalt)`。
- **Device Token**：`nx_` + 32B random，只存 hash；用于 `/v1/nodes/connect` 与共享数据域。
- **MCP Access Token**：64 hex，存 Control DO（原版是文件）；常量时间比较。
- **OAuth**：public client + PKCE S256 + DCR + refresh rotation，全部落在 Control DO SQLite 的对应表。

### 4. 存储映射

- Control DO SQLite：直接照搬原版 20 张表的 schema（字段/索引/约束），时间统一 RFC3339Nano UTC。
- Recall/workflow 正文：R2 对象（key = 逻辑路径），索引元数据进 Recall DO SQLite。
- Secrets：`NEXUS_MASTER_SECRET`（签名/加密主密钥，替代原版三个文件密钥）、`MCP_ACCESS_TOKEN` 可存 Secret 或 DO。

### 5. 可选增强（渐进加入）

Embedding 语义召回、Workflow 向量匹配、Stage3 进化分析都是"加分项、失败降级"，放到末期阶段，不阻塞核心可用。

## 渐进式阶段（每阶段结束都可运行、可验证）

| 阶段 | 交付物 | 验收 |
|---|---|---|
| **P0 地基** | Worker 骨架 + `/health` `/ready` + Control DO + schema + 错误处理 + 测试 | `wrangler dev` 返回健康；schema 建表测试通过 |
| **P1 认证** | admin init/登录/session/CSRF/logout/改密 + 管理路由守卫 | 能登录拿 session，未授权返回 401 |
| **P2 配对与节点** | 配对码 + device token + Node DO WebSocket 握手/心跳/在线表 | 模拟节点能 hello→ready→heartbeat |
| **P3 RPC 桥** | `invoke` pending 状态机 + tool.result/error + 节点 CRUD + runtime 转发 | 能向节点发一次 tool.call 拿回结果 |
| **P4 MCP 网关** | `/mcp` Streamable HTTP + 自有工具 + 节点工具路由 + OAuth/MCP Token | tools/list 返回工具，能 call |
| **P5 Recall/Workflow** | Recall DO + R2 + 词法搜索 + workflow 注册表 + private notes | 能读写搜索 Recall、发布模板 |
| **P6 Artifact/加密** | 签名 URL + 分块下载 + age 加密备份 | 签名 URL 可验、坏数据被拒 |
| **P7 前端与运维** | 静态 UI 托管 + 安全头 + system status + 部署脚本 | 页面可加载，部署到 Workers |
| **P8 可选增强** | Embedding/向量/Stage3（失败降级） | 配置后语义搜索生效 |

## 明确不做 / 取舍

- 不追求 100% 复刻 Go 的审计触发器、migration 历史兼容（ Workers 是全新部署，从空库开始）。
- Artifact 512MB 长下载受 Workers 限制，P6 先实现小文件流式，超限给明确错误。
- Web UI 复用原版 `web_dist` 静态产物（P7），不重写前端。

## 兼容常量（协议必须逐字保持）

```
protocol_version = "2"
Message: node.hello / node.ready / node.heartbeat / tool.invoke / tool.result / tool.error / tool.cancel
Operation: runtime.request / context.local / tool.call / resource.read / artifact.read
heartbeat 30s, read timeout 60s, invoke timeout 8s
pairing TTL 10min, code = "pair_" + base64url(24B)
device token = "nx_" + base64url(32B)
```
