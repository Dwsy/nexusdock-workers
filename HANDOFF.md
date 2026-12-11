# 交接：把 NexusDock Workers 版推进到「产品级闭环」

你是接手的 coding agent。本文件是你唯一需要的上下文入口——先读完本目录的文档，再动手。

## 项目是什么

把 Go 版 `github.com/uvwt/nexusdock` 用 TypeScript 重写成 Cloudflare Workers 版。已经从零写到**可登录、可部署、线上跑着**的状态，但还不是一个"产品级闭环"。你的任务把它推到产品级闭环。

- 线上：https://<your-domain> （已部署，initialized=true，管理员 <admin> 可登录）
- 项目根：本目录（`nexusdock-workers/`）
- 栈：TypeScript + 3 个 SQLite Durable Object + vitest-pool-workers + wrangler

## 先读这些（按顺序）

1. `AGENTS.md` — 项目级硬规则（协议不变量、隐私、测试、平台坑）
2. `README.md` — 英文默认；中文版见 `README.zh-CN.md`
3. `docs/移植进度表.md` — 逐阶段状态、7 条验收、已知差异
4. `DECISIONS.md` — 15 条技术决策（背景/选项/选择/依据/代价），**别推翻已有决策，除非有取证理由**
5. `PROGRESS.md` — P0–P10 + 线上运维的进度和所有踩坑
6. `IMPLEMENTATION.md` — 逐阶段"写了什么"：源码文件、核心代码、测试、验证命令
7. `ARCHITECTURE.md` — 架构与 Go→Workers 机制映射
8. `RESOURCE_USAGE.md` — 资源消耗取证 + 节省模式

## 当前真实状态（取证，别信过时描述）

**2026-11-17 产品级闭环推进后：**

- `npm run typecheck`：PASS
- `npx vitest run`：**76 测试 / 16 文件全绿**
- `npm run verify:phases`：**13/13 项独立通过**（新增 P10 可观测性、产品级错误边界）
- `npx wrangler deploy --dry-run`：PASS（PUBLIC_URL 通过 `.env.local` + `--var` 注入，不落仓库）
- 验收清单：**7/7 全部闭环**（取证见 PROGRESS.md「产品级闭环推进」与「线上复验」）；线上完成真实节点 E2E 与浏览器交互复验
- 新增关键决策：D14（pair 必须 201、alarm 窗口化、MCP 工具可发现）、D15（API 形状对齐随包 UI）
- 新增运维端点：`GET /v1/system/ops`（在线节点数、今日估算写入、最近 5xx）
- 用户线上报障已修：`/v1/settings/mcp` 404（补齐 GET/PUT）、UI CSRF 失败（登录/session 现在返回 `session.csrf_token`）
- 仓库已环境变量化：域名只在 gitignored 的 `.env.local`；`.wrangler/`、`.env*`、截图均忽略
- 线上踩过并已修：PBKDF2 硬上限 100000（见 D6）；前端误导文案（D11/D15）；bootstrap 初始化路径（D12）
- 节省模式：ECONOMY_MODE=on，alarm 5 分钟窗口 + 心跳 5 分钟落库 = 864 行/天/节点（D9/D14）

## 「产品级闭环」的定义（验收标准）

按这个清单推进，每条都要可判断、可验证：

1. **真实 Node 端到端**：用一个真的 AgentDock 节点（或高保真 fake）完成 配对→连接→握手→一次 tool.call→一次 runtime.request，全程在线上或 wrangler dev 跑通，不是只靠单元 mock。
2. **错误与边界**：关键失败路径有测试和清晰错误码——节点离线、配对码过期/重用、token 失效、PKCE 失败、artifact 坏数据、额度超限。已有部分，补齐缺口。
3. **可观测性**：`/v1/system/usage` 之外，补一个能看在线节点数、今日估算写入、最近错误的运维端点，并有测试。
4. **前端可用**：登录页 + 节点列表 + 配对码创建，能在浏览器真实点通（当前 UI 是原版产物，文案改过，但没验证过完整交互链）。
5. **数据不丢**：验证会话/节点数据重启 worker（新部署）后仍在 DO 中。
6. **部署可复现**：从空账号到线上可用，一条脚本或一份 runbook 走完（init-admin.sh 已有雏形，补齐到含 secrets/域名/验证）。
7. **回归保护**：任何改动后 typecheck + 全量测试 + verify:phases 全绿；新增功能必带测试。

## 约束（务必遵守）

- 用户 <admin> 用 fish shell；写文件用工具，不要在 fish 里用 heredoc。
- 不要在代码/文档/提交里写任何真实凭证（密码、token、API key）。
- 已有 15 条决策是取证后的结论；要改先读 DECISIONS.md，并在那里追加一条新决策说明理由。
- 涉及 Workers 运行时限制的东西（PBKDF2、WS、alarm、rows written），本地 miniflare 通过不算数——要么在 wrangler dev 验证，要么指出需线上验证。
- 保持"渐进式"：每一步都能独立运行验证，不要一次性大重构到不可验证状态。

## 期限 / 节奏

没有硬性期限。每完成上面一条验收项，就在 PROGRESS.md 追加一段"产品级闭环推进"记录，写清楚：改了什么、验证结果、还剩什么。一个 chat 专注推进，不要同时开多条线。

## 第一件事

先跑一遍 `npm run typecheck && npx vitest run && npm run verify:phases` 确认基线，然后从验收清单第 1 条（真实 Node 端到端）开始。遇到需要用户决定的（比如要不要真的拉一个 AgentDock 节点、要不要改线上域名），在 chat 里问清楚，不要自己假设。

> 2026-12-11：recall / workflow 模板 / private notes 已整栈砍除（工具、存储、HTTP 路由、网页三页）；`agentdock_context.shared.rules` 现为空。
