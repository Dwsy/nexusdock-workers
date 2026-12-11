# 交接：NexusDock Workers 前端重写

> 状态更新（2026-11-30）：React/Vite 前端已落在 `web/`，`public/index.html` 已切到新指纹资源，旧 Go 前端与独立 OAuth Web Component 已删除。当前实现边界见第 6 节；测试、类型检查和部署验证状态以实际运行记录为准。
>
> 状态更新（2026-12-10）：Embedding/向量搜索 UI 与端点已移除（含 `/v1/embeddings/reindex`、`/v1/settings/ai/test/embedding`）；下文相关描述为历史记录。

你是接手的资深前端工程师。任务是在**本仓库内**重写 `nexusdock-workers` 的 Web 控制台。

本文件是唯一入口。所有结论都有可复核的命令，请自己跑一遍核对。

---

## 0. 目标与边界（先读这段，它决定后面所有取舍）

**目标是迭代 Workers 版，不是跟 Go 版对齐。**

`public/ui/assets/index-*.js` 是 Go 版前端的编译产物，**它是黑盒，不再作为资产维护**。它的定位从「正在运行的 UI」降级为**行为说明书**——用来查「这个页面该展示哪些字段」「这个按钮该调哪个端点」，仅此而已。

三条推论，请严格遵守：

| 事项 | 结论 |
|---|---|
| 上游 Go 仓库的 `web/` 源码 | **不拷贝、不引入、不跟随同步**。它是 Go 版的前端，不是我们的 |
| `public/ui/assets/*` | **删掉重建**，不做增量修改，不逆向压缩代码 |
| 接口契约 | 以 `src/routes/*.ts` 的**实际实现**为准，不以产物里的取值代码为准 |

理由：那份产物绑死了 Go 版的数据模型和交互假设。把它的源码搬进来，等于在 Workers 仓库里维护一份 Go 前端的分叉——每次上游改动都要人工裁决「跟不跟」，而且它的 2353 行 CSS、手写 hash 路由、i18next 双语体系全是历史包袱。重写的成本远低于长期分叉的成本。

**本文档后面的「上游同步」章节已全部删除**——那套方案（拷源码 + 追提交）是上一版方向，作废。

---

## 1. 现状取证（已验证，可复核）

### 1.1 产物是什么

```
public/index.html                       20 行，<div id="root"></div> + <script> + <link>
public/ui/assets/index-f216fd42fa8d.js  457118 B  React 19 + 手写 CSS，无组件库
public/ui/assets/index-zCb3bEE0.css      98291 B  419 个 class，--nx-* token
public/ui/oauth-clients.js / .css        253 + 135 行，原生 Web Component，手写
```

确认它来自上游 Go 版（`uvwt/nexusdock` 提交 `678287e`，2026-10-25），只多一行 `import "/ui/oauth-clients.js";`：

```bash
# 复现方式（只为取证，不为了复用）
git clone https://github.com/uvwt/nexusdock.git /tmp/nxprobe
git -C /tmp/nxprobe checkout 678287e && cd /tmp/nxprobe/web && npm ci && npm run build
shasum -a 256 /tmp/nxprobe/internal/httpx/web_dist/assets/*.css
shasum -a 256 <workers>/public/ui/assets/*.css
# 两者都是 025514ba7db81e0d98765422352437f8ac8b8c39d186e4756aeb609afbbd3b2c
```

**这个取证结果唯一的用途**：证明产物是 Go 版原样，所以它反映的是 Go 版的产品决策，不要当 Workers 的需求。

### 1.2 产物里有什么（= 需要重写的功能面）

12 个界面，导航分三组：

| 组 | 页面 | 主要数据 |
|---|---|---|
| Workspace | Overview | 系统状态、节点数、任务数、技能/MCP/插件计数 |
| Workspace | Recall（3 子页） | 文件树 / 体验卡 / 向量召回，master-detail 三分栏 |
| Workspace | Workflow | 模板列表 + 匹配 + 发布 |
| Runtime | Task | 任务中心，按节点筛选 |
| Runtime | Skill | 技能列表 + 详情（文件、digest、plugin 归属） |
| Runtime | Plugin | 插件列表 + 详情（skill_count / mcp_count） |
| Runtime | MCP | MCP 服务列表 + 详情（配置、env、鉴权、工具刷新） |
| Runtime | Diagnostics | 单节点运行诊断 |
| System | Settings（4 子页） | 账号会话 / MCP 接入 / AI 与向量 / 系统节点 |
| 独立 | 登录、改密 | — |
| Workers 独有 | Evolution 生命周期 | `GET /v1/evolution/lifecycle` |

视觉骨架：`grid-template-columns: 320px minmax(0,1fr)` 的主从两栏，在 ops / workflow / mcp / recall 四处复用，窄屏（≤760px）退化成 drilldown。

### 1.3 后端实际情况（这才是真契约）

`src/routes/` 是唯一权威。端点清单：

```bash
rg -o --no-filename 'path === "(/v1/[^"]+)"' src/routes/*.ts | tr -d '"' | sed 's/path === //' | sort -u
```

关键响应形状（直接读源码得到，不是从产物推测）：

| 端点 | 响应 | 位置 |
|---|---|---|
| `POST /v1/auth/login` | `{ok, session: {username, csrf_token, ...}}` + `Set-Cookie: nexus_session` | `routes/index.ts:107` |
| `GET /v1/auth/session` | `{ok, session: {...csrf_token}}` | `routes/index.ts:106` |
| `GET /v1/auth/csrf` | `{ok, csrf_token}` | `routes/index.ts:111` |
| `GET /v1/runtime/nodes` | `{ok, nodes: [...]}` | `routes/index.ts:280` |
| `GET /v1/runtime/nodes/{id}` | `{ok, node}` | `routes/index.ts:283` |
| `GET /v1/recall?prefix=` | `{ok, entries: [{path, name, type:"file", ...}]}` | `recall-http.ts:44` |
| `GET /v1/recall/cards` | `{ok, cards}` | `recall-http.ts:88` |
| `POST /v1/recall/search` | `{ok, results, mode}` | `recall-http.ts:80` |
| 任何错误 | `{ok:false, error:{code, message, details?}, request_id}` | `lib/errors.ts:62` |

`asFileEntry()`（`recall-http.ts:263`）会补 `name`（basename）和 `type:"file"`——前端直接渲染这两个字段，别自己再切路径。

认证三件套，实现见 `routes/auth.ts`：

```
Cookie: nexus_session=<token>;  HttpOnly; SameSite=Strict; [Secure]; [Max-Age=30d]
CSRF:   所有非 GET/HEAD/OPTIONS 请求必须带 X-CSRF-Token 头
Origin: 带 Origin 头时必须是同源，否则 403
CSRF token 来源：登录响应的 session.csrf_token，或 GET /v1/auth/csrf
```

`GET /v1/auth/csrf` **存在**（`routes/index.ts:111`），需要会话 cookie 才有返回值。刷新页面后可以先调它补 CSRF，不必强制重新登录。

### 1.4 后端故意不实现的东西（前端要处理，别当 bug）

| 端点 | 实际行为 |
|---|---|
| `POST /v1/embeddings/reindex` | 返回 `EMBEDDING_REINDEX_UNSUPPORTED`（Workers 无持久化向量索引） |
| `POST /v1/settings/ai/test/:target` | 只支持 `embedding` / `stage3` |
| Runtime 路由 | `src/routes/runtime.ts` 是**无条件透传**到 AgentDock 节点，不做字段过滤 |

最后一条很重要：Runtime 下的 skills / mcp / plugins / tasks 数据形状**由 AgentDock 决定**，Workers 侧不改写。UI 需要的 `source_type`、`plugin_name`、`skill_ref` 等字段会原样到达，但现场没有测试锁住这个行为（见第 5 节）。

---

## 2. 重写方案

### 2.1 源码放哪

在本仓库新建 `web/`，**从零起步**，不拷任何上游文件：

```
web/
  index.html              # 保留现有 meta / theme-color / favicon，<div id="root">
  package.json            # 自己定，不要照抄上游
  vite.config.ts          # base:'/ui/', outDir:'../public', emptyOutDir:true
  src/
    main.tsx
    api/client.ts         # fetch 封装：credentials、CSRF 头、错误归一
    api/types.ts          # 手写或从后端 TS 类型推导
    ...（路由、页面、组件）
```

**产物输出必须保持现在的路径约定**，因为 `src/routes/index.ts` 的静态资源分级依赖它：

```ts
// vite.config.ts
export default defineConfig({
  base: '/ui/',
  build: { outDir: '../public', emptyOutDir: true },
  server: { proxy: { '/v1': 'http://127.0.0.1:8787' } },
});
```

`npm run dev`（wrangler）和 `npm run dev`（vite）要能同时在跑，靠上面的 proxy 打通。

### 2.2 必须保留的三条资产路径约定

`src/routes/index.ts:360-382` 的分级缓存逻辑不能改：

| 路径 | 缓存 | 说明 |
|---|---|---|
| `/ui/assets/*` | `immutable, max-age=31536000` | 指纹文件，文件名必须带 hash |
| `/ui/*.js` `.css`（非 assets） | `no-cache` | 可编辑资产 |
| `/`、`/login`、`/change-password`、SPA 回退 | `no-store, no-cache, must-revalidate` | 入口 |

### 2.3 oauth-clients 这块要重做，不要保留 Web Component

现在那 253 行原生 Web Component（`public/ui/oauth-clients.js` + 135 行 CSS）是 Go 产物时代的补丁：它被 `import` 进产物、自己调 `/v1/settings/mcp/oauth-grants`、自己管双语文案。

重写时**直接做成 React 组件**，挂在 Settings → MCP access 页面里。它的功能面很小，共 3 个端点（`routes/index.ts:203-220`）：

```
GET    /v1/settings/mcp/oauth-grants         → {ok, items: [...]}，no-store
PATCH  /v1/settings/mcp/oauth-grants/{id}    body {label}，改备注，需 CSRF
DELETE /v1/settings/mcp/oauth-grants/{id}    撤销授权，需 CSRF
```

注意 **PATCH 不是 PUT**，而且改备注/撤销都走 `/{id}` 子路径，不是查体里的 id。

字段以 `listOAuthGrants()` 的 SELECT 为准（`src/do/ControlDO.ts:955`）：

```
id, client_name, resource, created_at, refresh_expires_at, revoked_at,
label, user_agent, user_agent_source, last_seen_at,
status            // 'active' | 'expired' | 'revoked'，由 SQL 算出来
```

注意没有 `endpoint` 字段——旧 Web Component 里那个「接入端点」是自己拼的。`resource` 才是服务端给的值。

代价：`test/ui.test.ts` 里 3 条断言会失效（见第 5 节），这是**预期内的**，改测试而不是迁就旧结构。

### 2.4 技术选型

现成条件（都是硬约束，不是偏好）：

- **CSP `script-src 'self'`、`style-src 'self' 'unsafe-inline'`、`font-src 'self'`**（`routes/index.ts:432`）
  → 不能引 CDN，不能内联脚本。字体必须自托管到 `public/`，或者用系统字体栈。
- **Workers 免费档**：产物体积影响冷启动，别引重型 UI 库全量包。

建议：

| 项 | 建议 | 理由 |
|---|---|---|
| 框架 | React 19 + Vite | 产物就是 React，团队认知成本最低 |
| 样式 | 手写 CSS + CSS 变量（延续 `--nx-*` 的思路） | 12 个高密度页面，工具类会失控；现有 token 体系值得继承 |
| 路由 | 用 `react-router` 或自己写 | 现有是手写 hash 分发，这次可以换成正经路由，但要保证 SPA 回退仍然工作 |
| 状态 | `useState` / `useSWR` 级别的轻量方案 | 不需要 Redux |
| 组件库 | **建议不引**，或只引无样式 primitives（Base UI / Radix） | 详见 2.6 |
| 图标 | `lucide-react`（按需 tree-shake） | 体积可控 |
| 国际化 | **先只做中文**，或中英硬编码 | 现有是 i18next 双语 + 593 条 zh-CN 翻译。除非明确要求，别一开始就背上 i18n |

### 2.5 从产物里只能提取「行为」，不要提取「实现」

允许做的：

```bash
# 查某个页面调了哪些端点
rg -o '/v1/[a-z/\-]+' public/ui/assets/index-*.js | sort -u

# 查某个界面的文案（用来对照功能点是否遗漏）
rg -o '`[^`]{6,80}`' public/ui/assets/index-*.js | rg '[\u4e00-\u9fff]'
```

禁止做的：

- 把压缩 JS 反混淆后当源码用
- 逐行复刻它的 DOM 结构和 class 命名
- 保留它的 hash 路由语义（`#recall/files`、`#mcp/name` 之类）除非产品要求可深链

### 2.6 视觉方向

按你 X 收藏的画像（3205 书签 + 2590 喜欢统计）：

| 信号 | 命中 | 含义 |
|---|---|---|
| shadcn/ui | 32 | 主流，「复制代码，它就是你的」 |
| Base UI | 8（近 3 个月 3） | 无样式 35 组件 |
| 玻璃/液态玻璃 | 10 | 你存了「玻璃拟物 + ASCII + 复古未来主义」 |
| 表格/密度 | 33 | Dice UI、Kibo、Tremor 反复出现 |
| 极简北欧 | 19 | scandinavian-design、性冷淡 |

**推荐：主体哑光中性，只在顶栏 / 浮层 / Toast 用薄玻璃，等宽字体处理 ID 类数据。**

理由：这套 console 的重心是 Recall 三分栏、MCP 服务表、Workflow 模板列表——纯信息密度页面。玻璃效果铺在表格上会直接毁掉可读性。Cal.com 的 coss.com/ui 就是这个做法。

具体取舍：

- 现有 `--nx-*` token 的语义分层（bg / surface / surface-soft / line / text / text-soft / muted / subtle）是对的，**继续沿用这套命名**，重写时只调整色值和间距刻度
- 语义色（success / warning / danger / info）只用于状态，不用于装饰
- 正文 Inter 可换 Geist；Trace ID / sha256 / 时间戳 / 文件大小用等宽字体（Maple Mono 中文 2:1 对齐）
- 圆角现在 6px / 10px，偏高密度，可以保持

---

## 3. 重写顺序（每步都可验证）

```
第 1 步  骨架
        web/ 起工程，vite 输出到 public/，能跑 npm run dev
        产物替换掉现有 public/ui/assets，线上首页能打开（白屏也算通过）
        → 验收：GET / 返回 200、CSP 头正确、产物走 immutable

第 2 步  API 客户端 + 登录
        api/client.ts（credentials:include、X-CSRF-Token、错误归一）
        登录页 + 改密页 + session 恢复
        → 验收：真登录进得去，刷新不掉线，退出清 cookie

第 3 步  Shell + 导航
        三组导航、主从两栏布局、窄屏 drilldown
        → 验收：390×844 与 1440×900 都不塌；键盘可达

第 4 步  逐个模块迁移（建议顺序）
        Overview → Recall → Runtime(MCP/Skill/Plugin/Task) → Workflow → Settings → Evolution
        每个模块一轮：列表 → 详情 → 空态 → 错误态 → 加载态
        → 验收：每模块单独提交，附前后截图

第 5 步  删旧代码 + 收敛测试
        删 public/ui/oauth-clients.{js,css}
        更新 test/ui.test.ts
        补 Runtime 透传测试
        → 验收：全量测试绿，typecheck 绿，deploy --dry-run 绿
```

**第 4 步每个模块都要做完五态**（列表 / 详情 / 空 / 错 / 加载）。现有产物在错误态上做得不错（`nx-alert is-error` + `trace_id`），别退化成「白屏 + console.error」。

---

## 4. 硬约束（不要违反）

1. **CSP 写死在 `src/routes/index.ts:432`**。引任何外部资源前先确认它能过 CSP。
2. **`/ui/assets/*` 走 1 年 immutable 缓存**。文件名必须带内容 hash（Vite 默认行为，别关）。
3. **SPA 回退在 `routes/index.ts:373`**：`/`、`/login`、`/change-password`、`/ui/*`、以及任何不含 `.` 的 GET 都返回 `index.html`。新增客户端路由不用改后端，但**别用带 `.` 的路径**。
4. **`ECONOMY_MODE=on`**（`wrangler.toml`）。这个环境按写入量计费，UI 不要做秒级轮询。
5. **文案要对 Workers 版真实**：不能说「主机」「本地 CLI 恢复命令」这类 Go 版概念（`AGENTS.md` D11/D15）。
6. **不要改 `src/routes/` 的静态资源分级逻辑**，除非你同时更新 `test/ui.test.ts`。
7. **`run_worker_first = true`**：Worker 先处理请求，未命中的才落到 assets。所以新增页面不需要动 wrangler 配置。

---

## 5. 验收标准

```bash
npm run typecheck                  # tsc --noEmit
npx vitest run                    # 113 用例 / 22 文件（2026-11-28 实测）
npm run verify:phases             # 13 个阶段独立跑
npx wrangler deploy --dry-run     # 需要 .env.local 的 PUBLIC_URL
```

### 5.1 `test/ui.test.ts` 现有断言（重写后要逐条重判）

| 断言 | 处理 |
|---|---|
| `GET /` 含 `<div id="root"></div>` 与 `NexusDock` | **保留**，入口结构不变 |
| `Cache-Control` 含 `no-store` | **保留** |
| CSP 含 `default-src 'self'` | **保留** |
| `X-Frame-Options: DENY` | **保留** |
| `/ui/assets/index-*.js` 200 + `immutable` | **保留**，指纹方案不变 |
| 产物源码含 `import "/ui/oauth-clients.js"` | **删除**，Web Component 方案作废 |
| 产物源码含 `` `nexus-oauth-clients` `` | **删除**，同上 |
| `index.html` 含 `href="/ui/oauth-clients.css"` | **删除**，同上 |
| `/ui/oauth-clients.*` 分别为 `no-cache` | **删除**，同上 |
| `/health` 带 `X-Request-Id` / `X-Content-Type-Options` | **保留** |

换成两条新的：

```
- OAuth 客户端管理由 React 组件渲染（挂在 Settings → MCP access）
- 产物中不含任何未声明的外部资源引用（CSP 自检）
```

### 5.2 Runtime 透传回归测试

`test/runtime-passthrough.test.ts` 已覆盖 AgentDock `skills` 响应中的 `skill_ref` / `source_type` / `plugin_name`，以及 `mcp` 响应中的 `source_type` / `plugin_name`。改动路由时继续维护这条契约测试。

### 5.3 视觉验收（人工，要有证据）

- 主动作唯一且显眼（每屏最多一个主按钮）
- 明暗层级靠背景差，不靠描边堆叠
- 中文排版：行高 ≥ 1.6，正文 ≥ 13px，标题与正文字重差 ≥ 200
- 移动端 390×844 实测
- 尊重 `prefers-reduced-motion`（用户本机开了减弱动态效果）
- 表头 / 数字等宽，右对齐

---

## 6. 实施时采用的产品边界（2026-11-30）

以下决定以当前 Workers 前端实现为准；本节保留原始待决问题的结论，后续调整应先更新 UI 和决定记录：

1. **保留 Evolution 页面**：Workers 自有生命周期功能继续存在，见 `web/src/pages/EvolutionPage.tsx`。
2. **private_notes 不纳入本次 Web UI**：它仍是后端 MCP 能力，当前界面不提供单独管理页。
3. **保留中英双语**：文案分别维护在 `web/src/i18n/zh-CN.ts` 与 `web/src/i18n/en.ts`。
4. **一次切换到新 UI**：Vite 源码位于 `web/`，构建产物写入 `public/`；旧 Go 前端 bundle 与独立 OAuth Web Component 已从 `public/` 移除。
5. **品牌统一使用 NexusDock**：入口标题与 Workers 控制台使用 NexusDock 名称。

测试、类型检查和部署 dry-run 是否通过，需以实际执行记录为准；本交接文档不代替验证结果。

---

## 7. 快速复核清单

```bash
# 1. 确认产物是 Go 版原样（只为取证，不为复用）
git clone https://github.com/uvwt/nexusdock.git /tmp/nxprobe
git -C /tmp/nxprobe checkout 678287e && cd /tmp/nxprobe/web && npm ci && npm run build
shasum -a 256 /tmp/nxprobe/internal/httpx/web_dist/assets/*.css
shasum -a 256 <workers>/public/ui/assets/*.css     # 应完全相同

# 2. 确认后端是真契约源
rg -o --no-filename 'path === "(/v1/[^"]+)"' src/routes/*.ts | tr -d '"' | sed 's/path === //' | sort -u

# 3. 确认鉴权三件套
rg -n "nexus_session|X-CSRF-Token|SameSite" src/routes/auth.ts

# 4. 确认静态资源分级（重写后不能变）
rg -n "immutable|no-store|no-cache" src/routes/index.ts

# 5. 确认 CSP 白名单
rg -n "Content-Security-Policy" -A2 src/routes/index.ts

# 6. 确认 Runtime 是透传（不经 Workers 改写）
rg -n "proxyToNode" src/routes/runtime.ts | head

# 7. 确认透传测试缺口（应无输出）
rg -n "source_type|plugin_name" test/*.ts

# 8. 基线测试
npx vitest run --reporter=dot
```

---

## 8. 一句话总结给接手的人

> `public/` 里那 449 KB 是 Go 版前端，**别改它，删掉它**。接口以 `src/routes/` 为准，页面清单以产物里的文案为准，视觉按中性高密度 + 局部玻璃来。每一步都要能 `npm run typecheck && npx vitest run` 全绿。

> 2026-12-11：recall / workflow 模板 / private notes 已整栈砍除（工具、存储、HTTP 路由、网页三页）；`agentdock_context.shared.rules` 现为空。
