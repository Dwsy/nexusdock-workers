# NexusDock Workers 重写 · 功能实现清单（可逐项判断）

本文件把"渐进式完成功能的重写版本"逐阶段落到**源码文件 + 核心实现 + 测试 + 验证命令**，每一项都可在仓库里直接核对，不依赖口头描述。

原版：`github.com/uvwt/nexusdock`（Go 单体，20 张 SQLite 表，`http.Hijack()` + gorilla/websocket，文件系统存储）。
重写：`TypeScript on Cloudflare Workers`，4022 行源码，16 个测试文件 76 用例。

## 渐进式含义

每个阶段 P0→P8 都是**在前一阶段可运行的基础上叠加一个完整功能**，且都可独立验证：

```
P0 能响应健康
 └ P1 能登录
   └ P2 节点能连上     ← 依赖 P1 的管理会话创建配对码
     └ P3 能转发一次 RPC ← 依赖 P2 的连接
       └ P4 MCP 客户端能调用 ← 依赖 P3 的节点工具路由
         └ P5 Recall/Workflow 可存取 ← 依赖 P1 认证
           └ P6 下载/加密
             └ P7 页面可开
               └ P8 语义搜索（可失败降级）
```

---

## P0 地基
**实现**：`src/index.ts`、`src/routes/index.ts`（健康/系统状态/probe）、`src/lib/schema.ts`（20 表 DDL）、`src/lib/errors.ts`、`src/lib/util.ts`、`src/do/ControlDO.ts`（schema 初始化 + health/ready + SQL helper）
**Go→Workers 映射**：Go 的单个 `nexus.db` → 3 个 SQLite Durable Object；`PRAGMA user_version` 迁移 → `app_meta.schema_version` 事务建表。
**关键实现**（`src/index.ts`）：
```ts
export { ControlDO } from "./do/ControlDO";
export { NodeDO } from "./do/NodeDO";
export { RecallDO } from "./do/RecallDO";
export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
```
**测试**：`test/health.test.ts`（6）—— health/ready 不查依赖、schema 建表、3 DO 绑定、404 错误体。
**验证**：`npx vitest run test/health.test.ts`

## P1 认证
**实现**：`src/lib/crypto.ts`、`src/routes/auth.ts`、`ControlDO` 的 `adminInit/login/getSession/csrfToken/verifyCsrf/logout/changePassword/listSessions/revokeSession/logoutOthers/audit`。
**Go→Workers 映射**：Argon2id → PBKDF2-SHA256(100k，workerd 上限)（Workers 无 Argon2，算法编码进 hash）；Cookie session + CSRF HMAC 保留；DO 单线程天然串行化限流。
**关键实现**（`src/lib/crypto.ts`）：
```ts
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await pbkdf2(password, salt, 100_000); // workerd 硬上限；600k 只在本地 miniflare 能跑，线上报 "above 100000 not supported"
  return `$pbkdf2-sha256$i=100000$${hex(salt)}$${hex(key)}`;
}
```
跨 DO RPC 错误：`AppError.name = "NXErr:"+JSON.stringify({code,status,details})`，路由 `fromRpcError` 解析（workerd 只保留 name+message）。
**测试**：`test/auth.test.ts`（7）—— 登录/错误密码/HTTPS 要求/session+CSRF 往返/logout 失效/改密/系统状态受保护。
**验证**：`npx vitest run test/auth.test.ts`

## P2 配对与节点长连接
**实现**：`src/lib/protocol.ts`（协议 envelope，严格对齐 agentdock-protocol v0.9.0）、`ControlDO` 的 `createPairingCode/pair/authenticateDeviceToken/updateHello/touchNode/setNodeOnline/setNodeOffline/list/get/update/deleteNode`、`src/do/NodeDO.ts` 的 `fetch/attach/webSocketMessage/close/error/alarm`、schema 的 `node_online` 表。
**Go→Workers 映射**：`http.Hijack()` → `new WebSocketPair()` + `ctx.acceptWebSocket()`（Hibernation）；`Hub.nodes` map → 每 nodeID 一个 NodeDO + ControlDO 的 node_online 表；read deadline → DO alarm；配对码 `UPDATE…RowsAffected` → `UPDATE…RETURNING`。
**关键实现**（`src/do/ControlDO.ts`）：
```ts
const consumed = this.sql.exec(
  "UPDATE agentdock_pairing_codes SET used_at=? WHERE code_hash=? AND used_at IS NULL AND expires_at>? RETURNING id",
  now, codeHash, now,
).toArray();
if (consumed.length !== 1) throw new AppError("AGENTDOCK_PAIRING_CODE_INVALID", "...", 401);
```
（注意：DO SQLite 的 `rowsWritten` 是事务累计值，不能判断单条 UPDATE 影响行数——实测踩坑。）
协议细节（D14）：`POST /v1/nodes/pair` 必须返回 **201 Created**（agentdock-protocol v0.9.0），返回 200 时真实节点直接判配对失败。
**测试**：`test/nodes.test.ts`（6，配对码单次消费/device token/节点 CRUD/能力去重） + `test/ws.test.ts`（3，真实 WS 握手 node.hello→node.ready、心跳 ack、坏帧 1008 拒绝、健康连接不被 alarm 误杀）。
**验证**：`npx vitest run test/nodes.test.ts test/ws.test.ts`

## P3 RPC 桥
**实现**：`NodeDO.invoke/resolvePending/rejectPending/failAllPending/readySocket`、`src/routes/runtime.ts` 的 `proxyToNode/handleRuntimeRoute/mapNodeError`。
**Go→Workers 映射**：`pending map[string]chan pendingResult` → DO 内 `Map<request_id, {resolve,reject,ws,timer}>`；`tool.cancel` 超时语义保留；trace 用 traceparent/tracestate 字段透传。`NodeRemoteError` 用自描述 name 编码 remote 错误跨 RPC。
**关键实现**（`src/do/NodeDO.ts`）：
```ts
async invoke(operation: string, args: unknown, opts = {}): Promise<unknown> {
  const requestId = newID("req");
  const ws = this.readySocket();
  const promise = new Promise<unknown>((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      this.pending.delete(requestId);
      ws.send(JSON.stringify({ type:"tool.cancel", request_id:requestId }));
      reject(new AppError("AGENTDOCK_INVOKE_TIMEOUT", "node request timed out", 504));
    }, opts.timeoutMs ?? 8000);
    this.pending.set(requestId, { resolve, reject, ws, timeoutHandle });
  });
  ws.send(JSON.stringify({ type:"tool.invoke", request_id:requestId, operation, arguments:args }));
  return promise;
}
```
**测试**：`test/rpc.test.ts`（4）—— 完整 HTTP→tool.invoke→节点→tool.result→HTTP 往返、tool.error 按 category 映射 404、离线/未授权。
**验证**：`npx vitest run test/rpc.test.ts`

## P4 MCP 网关 + OAuth
**实现**：`src/lib/mcp.ts`、`src/routes/mcp.ts`、`src/routes/mcp-http.ts`、`ControlDO` 的 `mcpToken/reset/verify + oauthRegister/oauthAuthorize/oauthToken/issueGrant/authenticateAccess`、schema 的 4 张 oauth_* 表。
`tools/list` = 4 个 Nexus 自有工具 + 各节点 hello 上报的工具（`ControlDO.listNodeTools()`）。同名工具跨节点合并，`node_id` enum 列出所有提供者（D14）。
**Go→Workers 映射**：`modelcontextprotocol/go-sdk` → 手写 MCP JSON-RPC（initialize/ping/tools/list/call/resources）；Stateless Streamable HTTP 保留；OAuth public client + PKCE S256 + DCR + refresh rotation + history 重放检测逐字段重写。
**关键实现**（`src/routes/mcp.ts`）：
```ts
case "tools/call": {
  const nodeId = args.node_id;
  const node = await control.getNode(nodeId);
  if (!node.capabilities_json.includes(name)) return ok(id, toolErrorResult("..."));
  const cleanArgs = { ...args }; delete cleanArgs.node_id;
  const res = await env.NODE.get(env.NODE.idFromName(nodeId))
    .invoke(OP.TOOL_CALL, { tool: name, arguments: cleanArgs });
  return ok(id, normalizeNodeToolResult(res));
}
```
**测试**：`test/mcp.test.ts`（9，initialize/tools/list/call/自有工具/节点工具路由/认证） + `test/oauth.test.ts`（4，DCR→authorize→token→MCP→refresh rotation→replay 检测）。
**验证**：`npx vitest run test/mcp.test.ts test/oauth.test.ts`

## P5 Recall / Workflow / 私密笔记
**实现**：`src/lib/recall-schema.ts`、`src/lib/frontmatter.ts`、`src/do/RecallDO.ts`、`src/routes/recall-http.ts`。
**Go→Workers 映射**：文件系统（`/recall` + frontmatter md）→ RecallDO SQLite 表；字段加权评分/路径白名单/context-index 配额/卡片/workflow 不可变版本全保留；age 加密另见 P6。
**关键实现**（`src/do/RecallDO.ts`）：
```ts
for (const term of terms) {
  if (filename.toLowerCase().includes(term)) score += 8;
  if (fmText.toLowerCase().includes(term))    score += 7;
  if (title.toLowerCase().includes(term))     score += 6;
  if (row.path.toLowerCase().includes(term))  score += 5;
  score += lowerBody.split(term).length - 1;
}
if (lowerBody.includes(query.toLowerCase())) score += 20;
```
**测试**：`test/recall.test.ts`（6，写入/读取/搜索评分/路径拒绝/workflow 发布匹配退役/私密笔记元数据隔离）。
**验证**：`npx vitest run test/recall.test.ts`

## P6 Artifact 签名下载 + 加密备份
**实现**：`ControlDO.artifactSignature/verifyArtifactSignature`、`src/routes/artifacts.ts`、`src/lib/crypto.ts` 的 `deriveKey/encryptBackup/decryptBackup`、`RecallDO.privateNoteWrite/privateNoteBackupStatus`。
**Go→Workers 映射**：文件签名密钥 → masterSecret + HMAC；age/X25519 → HKDF + AES-GCM（WebCrypto）；分块代理下载 + 每块 offset/size 校验 + 最终 SHA 校验保留。
**关键实现**（`src/routes/artifacts.ts`）：
```ts
const digest = await crypto.subtle.digest("SHA-256", concat(chunks));
if (hex(digest) !== sha) throw new AppError("AGENTDOCK_RUNTIME_BAD_RESPONSE", "final sha mismatch", 502);
```
**测试**：`test/artifacts.test.ts`（4，签名/篡改拒绝/加密备份往返 + 完整分块下载 SHA 校验）。
**验证**：`npx vitest run test/artifacts.test.ts`

## P7 前端 + 运维
**实现**：`public/`（复用原版 web_dist 编译产物）、wrangler `[assets]`、`src/routes/index.ts` 的 assets/SPA fallback、安全头、`NEXUS_ADMIN_BOOTSTRAP` 远程初始化、`scripts/deploy.sh`、`README.md`。
**Go→Workers 映射**：`go:embed web_dist` → Workers Static Assets；本地 `admin init` 命令 → 带一次性 bootstrap secret 的 HTTP 初始化端点。
**测试**：`test/ui.test.ts`（4，SPA index/no-store/immutable assets/安全头/request id）。
**验证**：`npx vitest run test/ui.test.ts`

## P8 AI 增强（失败降级）
**实现**：`src/lib/embedding.ts`、`src/routes/ai.ts`、`ControlDO.updateAiSettings/embeddingConfig`（API key AES-GCM 加密不回显）。
**Go→Workers 映射**：embedding HTTP 客户端 + RRF 融合保留；API key 文件加密 → masterSecret 派生 AES-GCM；无外部服务时本地 bigram embedding 兜底。
**关键实现**（`src/routes/ai.ts`）：
```ts
try {
  if (cfg.enabled && cfg.endpoint) { /* 外部 embedding */ }
  else { qVec = localEmbed(query); docVecs = entries.map(e => localEmbed(e.text)); }
} catch {
  return lexicalIds.map((id, i) => ({ id, score: 1/(60+i+1) })); // 纯词法兜底
}
return rrfFuse(lexicalIds, semantic).slice(0, maxResults);
```
**测试**：`test/ai.test.ts`（5，设置读写/key 加密不泄露/状态/语义搜索降级）。
**验证**：`npx vitest run test/ai.test.ts`

---

## 全量验证
```bash
npm run typecheck        # tsc --noEmit，无错误
npx vitest run           # 16 文件 / 76 用例全绿
npx wrangler deploy --dry-run   # 构建通过，3 DO + assets 绑定
```

## 逐阶段验证（渐进式的直接证据）
```bash
npm run verify:phases    # bash scripts/verify-phases.sh
```
实跑输出（2026-11-17）：
```
typecheck: PASS
--- P0 地基 ---        P0 地基: PASS (test/health.test.ts)
--- P1 认证 ---        P1 认证: PASS (test/auth.test.ts)
--- P2 配对与节点 ---  P2 配对与节点: PASS (test/nodes.test.ts test/ws.test.ts)
--- P3 RPC 桥 ---      P3 RPC 桥: PASS (test/rpc.test.ts)
--- P4 MCP与OAuth ---  P4 MCP与OAuth: PASS (test/mcp.test.ts test/oauth.test.ts)
--- P5 Recall与Workflow --- P5 Recall与Workflow: PASS (test/recall.test.ts)
--- P6 Artifact与加密 ---   P6 Artifact与加密: PASS (test/artifacts.test.ts)
--- P7 前端运维 ---    P7 前端运维: PASS (test/ui.test.ts)
--- P8 AI增强 ---      P8 AI增强: PASS (test/ai.test.ts)
--- P9 节省模式 ---    P9 节省模式: PASS (test/economy.test.ts test/usage.test.ts)
--- P10 可观测性 ---   P10 可观测性: PASS (test/ops.test.ts)
--- 产品级 错误与边界 --- 产品级 错误与边界: PASS (test/errors.test.ts)
--- 运维 初始化闭环 ---   运维 初始化闭环: PASS (test/bootstrap.test.ts)
=== 结果：13/13 阶段通过 ===
```
每一阶段有独立测试文件集，可单独 `npx vitest run <文件>` 运行，证明功能是一层层叠加、每层都可运行。
线上：https://<your-domain> （`/health` = `{"ok":true}`，`/ready` = `{"ok":true}`）

## 已知取舍（不是缺失）
- 无 R2：内容存 DO SQLite，超大向量 blob 场景可加 R2。
- Stage3 后台进化 worker 未实现（最外层可选增强），AI 设置与 embedding 已就位。
- 密码 Argon2id→PBKDF2、加密 age→AES-GCM：Workers 无对应原生库，已在 hash/密文格式里标注算法便于迁移。
