# NexusDock — Cloudflare Workers 版

把 Go 版 [uvwt/nexusdock](https://github.com/uvwt/nexusdock) 用 TypeScript 等价重写，跑在 Cloudflare Workers 上。渐进式实现，每个阶段都可运行、可验证。

文档导航（完整决策 + 进度）：
- **[DECISIONS.md](./DECISIONS.md)** — **完整决策日志**：14 条技术决策，每条含背景→选项→选择→取证依据→代价（"为什么这么写"看这份）
- **[PROGRESS.md](./PROGRESS.md)** — **完整进度**：P0–P9 + 线上运维状态总览、逐阶段明细、所有踩坑
- [IMPLEMENTATION.md](./IMPLEMENTATION.md) — 功能实现清单：逐阶段列源码/核心代码/测试/验证命令（"写了什么"看这份）
- [ARCHITECTURE.md](./ARCHITECTURE.md) — 架构设计与 Go→Workers 机制映射
- [RESOURCE_USAGE.md](./RESOURCE_USAGE.md) — 资源消耗取证 + 节省模式（写入 -90%，11→115 节点）

## 架构

- **Worker**（`src/index.ts`，`src/routes/`）：路由分发、认证、MCP Streamable HTTP、静态 UI
- **ControlDO**：账号/session/OAuth/节点注册表/配对码/MCP token/审计（单实例，强一致）
- **NodeDO**（每节点一个）：WebSocket Hibernation 长连接、pending RPC、心跳 alarm、Artifact 分块
- **RecallDO**：Recall/workflow/private-notes/lifecycle 索引与内容（DO SQLite）

## 本地开发

```bash
npm install
npm run typecheck       # 类型检查
npm test                # vitest-pool-workers，76 个测试
npm run verify:phases   # 逐阶段验证：13/13 项独立通过（渐进式证据）
npm run dev             # wrangler dev（local）
```

## 部署（从空账号到线上可用）

前提：`npx wrangler login`，且 `wrangler.toml` 的 `name` 是可用的 Worker 名。

```bash
bash scripts/deploy.sh https://your-domain.example
```

脚本按顺序做：登录态检查 → `typecheck` + 全量测试 → 从 `.env.local` 写入 `PUBLIC_URL` secret → 生成 `NEXUS_MASTER_SECRET`（已存在则保留）→ `wrangler deploy` → 轮询 `/health` `/ready` → 未初始化则进入 `scripts/init-admin.sh`（凭证本地输入）→ 登录验证 → 删除一次性 `NEXUS_ADMIN_BOOTSTRAP`。

手工等价步骤：

```bash
# 主密钥（HMAC/AES 签名与加密根密钥；只写一次，之后不可见）
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put NEXUS_MASTER_SECRET
# 可选：固定 MCP token（不设则首次访问自动生成并存 DO）
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put MCP_ACCESS_TOKEN
# PUBLIC_URL 由 deploy.sh 从 .env.local 写成 secret
npx wrangler deploy
bash scripts/init-admin.sh https://your-domain.example
```

> 忘记密码：Workers 版没有「主机内恢复命令」。确需重置只能删除该 Worker（会清空全部 DO 数据）后重新部署并初始化。

## 使用

1. 打开 `https://<your-worker>`，用管理员账号登录。
   - 首次需本地初始化管理员（在 Worker 上通过 loopback 调 `/v1/admin/init`，或通过 `wrangler secret` + 初始化端点——见下）。
2. 设置 → 系统与节点 → 创建配对码。
3. 在 AgentDock 节点上执行 `agentdock nexus pair --endpoint https://<your-worker> --code <code>`。
4. AI 客户端接入 MCP：`https://<your-worker>/mcp`，用 MCP Access Token（Bearer）或 OAuth。

MCP 工具：`agentdock_context`、`recall_search`、`workflow_template_manage`、`private_note_manage`，以及节点透传工具（带 `node_id` 参数，经 WebSocket 路由）。

## 与原版的差异（已知取舍）

- **密码哈希**：PBKDF2-SHA256(100k，workerd 上限) 替代 Argon2id（Workers 无 Argon2），格式标注算法便于迁移。
- **存储**：全部落 Durable Object SQLite，无文件系统/R2（大向量 blob 在 P8 可加 R2）。
- **加密备份**：WebCrypto AES-GCM 替代 age/X25519（Workers 无 age）。
- **Artifact**：完整签名 + 分块 + SHA 校验；单文件上限 512MB（Workers 响应流限制）。
- **Web UI**：复用原版编译产物（`public/`），未重写前端。
- **OAuth**：完整 DCR + PKCE S256 + refresh rotation + 重放检测。
- **会话/审计迁移**：全新部署从空库开始，不兼容旧 Go 库的数据文件。

## 首次部署与初始化

部署地址不写进仓库：把公开域名填到本地 `.env.local`（参考 `.env.example`，已被 git 忽略），然后：

```bash
bash scripts/deploy.sh
```

需要设置/轮换的 secrets：`NEXUS_MASTER_SECRET`（deploy.sh 自动生成并保留）、`PUBLIC_URL`（deploy.sh 从 `.env.local` 写入）、可选的 `MCP_ACCESS_TOKEN`；一次性 `NEXUS_ADMIN_BOOTSTRAP` 只在初始化期间存在，成功后由 `init-admin.sh` 删除。

单独初始化管理员（密码本地输入，不经过任何第三方）：

```bash
bash scripts/init-admin.sh
```

脚本会：检查状态 → 输入或自动生成 bootstrap → 写入 Cloudflare secret → 设置账号密码 → 调 `/v1/admin/init` → 验证登录 → 删除 bootstrap secret。

> Workers 没有「主机」：初始化走 `/v1/admin/init`，不要在本机找 `admin init` 命令。

## 验证状态

typecheck ✅ · **76 测试全绿（16 个测试文件）** · `npm run verify:phases` 13/13 项独立通过 · wrangler dry-run ✅ · 真实部署且**线上闭环实测**：initialized=true、admin=<admin> 登录 HTTP 200、session 有效、`/v1/system/status` ok。
真实节点闭环（本地 wrangler dev + AgentDock core）：pair 201 → WS 握手 → tool.call → runtime.request 全部跑通，详见 PROGRESS.md「产品级闭环推进」。

线上踩坑已记录：PBKDF2 线上硬上限 100000（本地 600k 通过但线上 500，见 DECISIONS D6）；前端误导文案已修正；pair 必须 201 与 alarm 误杀见 DECISIONS D14。
