# NexusDock — Cloudflare Workers 版

[English](./README.md) | 简体中文

将 Go 版 [uvwt/nexusdock](https://github.com/uvwt/nexusdock) 以 TypeScript 等价重写并运行在 **Cloudflare Workers** 上，同时附带零外部依赖的 **Go 配套 CLI（`cli/` — `nexusdock-cli`）**，支持节点与策略管理、MCP 节点工具调用、JSONL 交互/批处理管道以及 Codemode（`run_code`）编排。

文档导航：
- **[cli/README.zh-CN.md](./cli/README.zh-CN.md)**（[English](./cli/README.md)）— Go 配套 CLI（`nexusdock-cli`）：节点管理、Tool 调用、JSONL 交互与 Codemode（`run_code`）
- **[docs/移植进度表.md](./docs/移植进度表.md)** — 移植进度表：逐阶段状态、验收项与已知差异
- **[DECISIONS.md](./DECISIONS.md)** — 架构与工程决策日志（D1–D24）：背景 → 选项 → 选择 → 取证依据 → 代价
- **[PROGRESS.md](./PROGRESS.md)** — 完整阶段记录、线上运维与踩坑总结
- **[IMPLEMENTATION.md](./IMPLEMENTATION.md)** — 各阶段源码、核心契约、测试与验证命令
- **[ARCHITECTURE.md](./ARCHITECTURE.md)** — 架构设计与 Go → Workers 机制映射
- **[RESOURCE_USAGE.md](./RESOURCE_USAGE.md)** — 资源消耗实测与节省模式（写入 −90%，11 → 115 节点）

## 架构

- **Worker（`src/index.ts`、`src/routes/`）**：HTTP 路由、认证与 CSRF、MCP Streamable HTTP（`/mcp`、`/mcp/manual`、`/mcp/manual/nodes/:id`）、OAuth 2.0 / DCR、节点 Runtime 透传代理、云端工具策略（`/v1/settings/tools`）、服务器图标（`serverInfo.icons` + favicon/manifest）以及静态 Web UI
- **ControlDO**：账号、会话、OAuth 授权、节点注册表、配对码、MCP Token、云端工具 Profile 与审计日志（单实例强一致 DO SQLite）
- **NodeDO**（每节点一个）：WebSocket Hibernation 长连接、pending RPC、心跳 alarm 与 Artifact 分块传输
- **RecallDO**：Recall 文档、工作流模板、卡片、加密私密笔记与生命周期记录（DO SQLite）
- **Web UI（`web/` → `public/`）**：Workers 独立维护的 React/Vite 管理后台，通过 `npm run web:build` 构建
- **Go 配套 CLI（`cli/`）**：零外部依赖的 `nexusdock-cli`，同时对接 `/v1/*` 控制面 API 与无状态 `/mcp` JSON-RPC 2.0

## Go 配套 CLI（`nexusdock-cli`）

在 `cli/` 目录编译或安装到 `GOPATH/bin`：

```bash
cd cli
make build          # 生成 ./bin/nexusdock-cli
make install        # 安装到 $(go env GOPATH)/bin/nexusdock-cli
make test-race      # 运行 go test -race -v ./...
```

核心能力：
- **集群与节点管理**：多 Profile 配置（`config set/show/use`）、管理员登录自动缓存 Session/CSRF 与 MCP Token（`login`/`logout`/`token`）、节点全生命周期管理（`nodes list/get/pair-code/enable/disable/rename/delete/overview/diagnostics/runtime`）、云端工具策略切换（`policy list/enable/disable/save/activate`）。
- **节点 Tool 发现与调用**：`context`、`tools list/search/inspect/call`、`call <tool> --arg k=v` 与动态 MCP 封装（`mcp search/inspect/call/raw`），支持按节点名称反查或在单在线节点时自动解析 `node_id`。
- **Codemode（`run_code`）**：内联异步 JS（`run '...'`）、单表达式简写（`run -e '...'`）、脚本文件与标准输入（`run -f script.js` / `run -`）、`--prelude` 公共前置脚本、内置模板（`codemode templates`）、`--dry-run` 预览以及按目标节点生成 TypeScript `tools.*` 类型声明（`codemode schema`）。
- **JSONL 交互 / 批处理模式**：通过 `nexusdock-cli jsonl [--concurrency N] [--fail-fast]` 从 stdin 读取逐行 JSON 指令并即时输出按 `id` 关联的单行 JSONL 响应。

```bash
# 快速上手
nexusdock-cli config set --url https://<your-worker>
nexusdock-cli login --username admin --password '<password>'
nexusdock-cli nodes list
nexusdock-cli --node mac call bash --arg cmd="uname -a"
nexusdock-cli --node mac run -e '(await tools.bash({cmd: args.c, execution_mode: "sync"})).stdout.trim()' --arg c="go version"
printf '{"id":"1","op":"health"}\n{"id":"2","op":"nodes.list"}\n' | nexusdock-cli jsonl --concurrency 2
```

完整命令与 JSONL 协议说明见 [cli/README.zh-CN.md](./cli/README.zh-CN.md)。

## 本地开发

```bash
npm install
npm run typecheck       # TypeScript 类型检查
npx vitest run          # @cloudflare/vitest-pool-workers 测试套件
npm run verify:phases   # 逐阶段独立验证（13/13）
npm run web:build       # 重新构建 Web UI 到 public/
npm run dev             # 本地 wrangler dev（loopback PUBLIC_URL）
```

## 部署（从空账号到线上可用）

前提：已执行 `npx wrangler login`，且 `wrangler.toml` 中的 `name` 为可用的 Worker 名称。

```bash
cp .env.example .env.local   # 填写 NEXUS_PUBLIC_URL（已被 git 忽略，切勿提交）
bash scripts/deploy.sh
```

`scripts/deploy.sh` 自动执行：登录态检查 → `typecheck` + 全量测试 → 通过 `wrangler deploy --var` 注入 `PUBLIC_URL` → 缺失时自动生成 `NEXUS_MASTER_SECRET` → 部署 → 轮询 `/health` 与 `/ready` → 未初始化时运行 `scripts/init-admin.sh` → 验证登录 → 删除一次性 `NEXUS_ADMIN_BOOTSTRAP` secret。

手工等价步骤：

```bash
# 主密钥（HMAC/AES 根密钥；只写不可读）
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put NEXUS_MASTER_SECRET
# 可选：固定 MCP Token（不设则由 ControlDO 自动生成）
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put MCP_ACCESS_TOKEN
# PUBLIC_URL 每次部署通过 --var 注入
npx wrangler deploy --var "PUBLIC_URL:https://your-domain.example"
bash scripts/init-admin.sh
```

> 密码重置：Workers 版没有宿主机本地恢复命令，可通过一次性 `NEXUS_ADMIN_BOOTSTRAP` secret 调用 `/v1/admin/reset-password` 重置，或重建 Worker。

## 使用说明

1. 访问 `https://<your-worker>` 并使用管理员账号登录。
2. 在 **设置 → 系统与节点** 生成配对码（或使用 `nexusdock-cli nodes pair-code`）。
3. 在 AgentDock 节点执行：`agentdock nexus pair --endpoint https://<your-worker> --code <code>`。
4. 在 AI 客户端接入 MCP：`https://<your-worker>/mcp`，支持 Bearer MCP Access Token 或 OAuth 2.0（DCR + PKCE S256）。
   - 手动 LLM 桥接接口独立隔离在 `/mcp/manual` 与 `/mcp/manual/nodes/:id`。
   - 可在 **设置 → 工具策略**（`/v1/settings/tools`）或通过 `nexusdock-cli policy` 精细控制 `/mcp` 暴露的工具白名单与 Profile。
   - 可在 **设置 → MCP 接入 → OAuth 客户端** 查看应用名称、User-Agent、最近请求时间并添加备注或单独撤销授权。

MCP 暴露 8 个核心规范工具（`agentdock_context`、`workspace_context`、`recall_search`、`recall_read`、`recall_write`、`recall_maintain`、`private_note_manage`、`workflow_template_manage`）以及所有已连接节点上报的工具（按 `node_id` 经 WebSocket 路由）。

## 与 Go 原版的差异（已知取舍）

- **密码哈希**：使用 PBKDF2-SHA256（100k 轮，workerd 上限）替代 argon2id；哈希串内保留算法标识便于后续平滑迁移。
- **存储**：全部落在 Durable Object SQLite（无本地文件系统或 R2；持久化向量重建接口明确返回 `501`）。
- **私密笔记加密**：基于 `NEXUS_MASTER_SECRET` 派生的 WebCrypto `AES-GCM-256`，替代 `age`/X25519 `.keys` 文件。
- **Artifact 下载**：支持签名 URL、分块读取与 SHA-256 校验；受 Workers 128 MiB isolate 内存限制，单次下载缓冲上限为 64 MiB。
- **MCP 传输**：无状态 HTTP POST JSON（`GET /mcp` 返回 `405`）；`ui://agentdock/*` 采用轻量兼容渲染器。
- **OAuth 2.0**：完整支持 DCR、PKCE S256、Refresh Token 轮换与重放检测。
