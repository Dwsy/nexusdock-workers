# NexusDock Workers 重写 · 完整决策日志

按时间顺序记录所有关键技术决策。15 条决策，每条格式：背景 → 选项 → 选择 → 依据/取证 → 代价。这是"为什么这么写"的权威来源；"写了什么"见 IMPLEMENTATION.md，"进度"见 PROGRESS.md。

> 状态更新（2026-12-10）：Embedding/向量/语义搜索能力已移除。下文涉及 `EMBEDDING_REINDEX_UNSUPPORTED`、`WORKFLOW_VECTOR_INDEX_UNSUPPORTED`、`recallBatchForSemantic` 等条目均为历史决策，不再代表当前实现。

---

## D1 · 重写而非搬运 / 配置（2026-11-17）

- **背景**：用户要求把 Go 版 nexusdock 部署到 Workers。原版是 Go 单体，依赖可写文件系统、`http.Hijack()` 裸 TCP、进程内内存状态、原生 SQLite 驱动。
- **选项**：A) 找现成 Workers 镜像/配置直接跑；B) 用 Wasm 移植 Go 二进制；C) TypeScript 按协议等价重写。
- **选择**：C。
- **依据（取证）**：读源码确认 `internal/httpx/server.go` 的 `trackedResponseWriter.Hijack()`、`internal/agentdock/connections.go` 的 gorilla/websocket、文件系统 `NEXUS_DATA_DIR`/`RECALL_REPO_DIR`、`modernc.org/sqlite`。Workers 没有 `net.Conn`、没有可写文件系统、不能跑 Go 原生驱动。Wasm 路线无法用 Hibernation API，且体积/冷启动差。
- **代价**：需要重写 4022 行，协议细节必须逐一核对（用 4 个 agent 通读 20 表 schema、WS 协议、HTTP 路由、认证、Recall/Workflow 后动手）。

## D2 · 3 个 DO 分区：Control / Node(每节点一个) / Recall（2026-11-17）

- **背景**：Go 版是单进程，所有状态在一台机器内存 + 一个 SQLite 文件。
- **选项**：A) 单个 DO 管全部；B) 按域拆分；C) KV/D1 存状态。
- **选择**：B，且 Node 按 nodeID 一实例（`idFromName`）。
- **依据**：单 DO 会成为热点且失去节点隔离；KV 最终一致，撑不住配对码单次消费和在线状态强一致。DO 单线程天然串行化事务（配对码、OAuth rotation 免费获得原子性）。每节点一个 DO 天然隔离连接风暴，且可 Hibernation。
- **代价**：跨 DO 状态（Node 在线要回写 Control）需要 RPC 回调；增加复杂度但换来扩展性。

## D3 · 配对码单次消费用 `UPDATE…RETURNING`（2026-11-17）

- **背景**：原版用 `UPDATE…WHERE used_at IS NULL AND expires_at>now` + `RowsAffected()==1`。
- **取证**：本地实测发现 DO SQLite 的 `rowsWritten` 是**事务累计值**（日志显示单条 UPDATE 返回 2），不能判断单条影响行数——照搬 Go 写法会导致配对永远失败。
- **选择**：`UPDATE … RETURNING id` + `.toArray().length===1`。
- **代价**：无，RETURNING 是 SQLite 标准且 DO 支持。

## D4 · WebSocket：WebSocketPair + Hibernation，不用裸 accept（2026-11-17）

- **背景**：原版 gorilla `Upgrade(w,r,nil)` 依赖 `http.Hijacker`。
- **选择**：Worker 验 device token → 转发 upgrade 到 NodeDO.fetch → `new WebSocketPair()` + `ctx.acceptWebSocket(server)`；状态放 `serializeAttachment`，回调 `webSocketMessage/Close/Error`。
- **依据**：Hibernation API 让空闲 WS 不计费（官方 price doc 明确），裸 `accept()` 会全程计 duration。
- **代价**：内存里的 pending Map 在休眠后丢失，需靠活跃 WS + alarm 保活（invoke 期间不会休眠，见 D5）。

## D5 · pending RPC 用内存 Map + 保活（2026-11-17）

- **背景**：原版 `pending map[string]chan pendingResult`，Go channel 不能跨 DO 休眠。
- **选项**：A) 全部外置 DO storage；B) 内存 Map + 保证 invoke 期间不休眠。
- **选择**：B。
- **依据**：invoke 是有活跃 WS 消息的 DO RPC，期间 DO 不会 hibernation，内存 Map 安全；外置 storage 会让每次 result 匹配都读写，反而烧 rows written（见 D9）。
- **代价**：若 DO 被强制回收，在途 invoke 会超时而非恢复——可接受（原版断连也是 fail pending）。

## D6 · 密码哈希：Argon2id → PBKDF2，迭代 100000（2026-11-17）

- **背景**：Workers 无 Argon2 原生实现。
- **选项**：A) 纯 JS Argon2（慢、审计难）；B) PBKDF2-SHA256（WebCrypto 原生）。
- **选择**：B，算法编码进 hash 格式 `$pbkdf2-sha256$i=<n>$<salt>$<hash>`。
- **关键修正（线上取证）**：初版设 600000（本地 miniflare 通过、9/9 测试全绿），**线上初始化直接 500**：`iteration counts above 100000 are not supported`。workerd WebCrypto 硬上限 100000。改为 100000（平台上限）后线上初始化成功。
- **代价**：低于 Mitre 对 PBKDF2 的 600k 推荐——平台所限；格式带迭代数，将来平台放开可无痛重算。
- **教训**：涉及平台运行时限制的，本地测试不算数，必须在已部署 Worker 上实测（见 DECISIONS D12）。

## D7 · 跨 DO RPC 错误：自描述 name（2026-11-17）

- **背景**：DO RPC 抛错后客户端只拿到 `{remote:true}` + message=`${name}: ${message}`，自定义属性（code/status）全丢。
- **选项**：A) 建消息文本→错误码映射表（脆弱，每加一个错误要维护）；B) 把 code/status 编码进 `AppError.name`。
- **选择**：B，`name = "NXErr:"+JSON.stringify({code,status,details})`，路由 `fromRpcError` 解析。
- **依据**：先试了 A，立刻感受到脆弱；name 随 RPC 保留，可靠。
- **代价**：错误 name 变长（不影响对外，路由层还原后返回干净 body）。

## D8 · MCP 手写 JSON-RPC，不引 SDK（2026-11-17）

- **背景**：原版用 `modelcontextprotocol/go-sdk` 的 Streamable HTTP，构造时显式配置 `Stateless: true, JSONResponse: true`（`internal/httpx/mcp_gateway.go`）。
- **选择**：手写轻量 MCP JSON-RPC（initialize/ping/tools/list/call/resources），Stateless + JSON 响应。
- **依据**：
  1. Workers 上引完整 SDK 体积/复杂度不划算；MCP 核心方法就这几个，手写可控且覆盖率足够。
  2. **SSE 与上游行为一致，不是本版简化**：`JSONResponse: true` 让 SDK 以 `application/json` 而非 `text/event-stream` 回复单次请求（SDK 注释指向 spec §2.1.5，该条为"二选一"）；`Stateless: true` 又让 SDK 对 GET/DELETE 直接返回 405（SDK 注释逐字："In Stateless mode, GET and DELETE requests return 405 Method Not Allowed"）。全仓库检索 `text/event-stream` / `EventSource` 均为 0 处，唯一的 `Flusher` 是 `trackedResponseWriter.Flush()` 的转发方法（与同处 `Hijack()` 一起为 WebSocket 服务），无任何业务调用。即 SSE 在上游从未被使用。
- **与上游的唯一差异**：`DELETE /mcp` 上游返回 405，本版返回 204（无状态服务无会话可终止；spec 亦允许 405 表示不支持会话终止，两者语义等价）。
- **代价**：不覆盖 SSE 流式推送与 sampling/roots。SSE 的价值是服务端主动推送，而本项目的主动事件（`node.hello`、tool 进度、心跳）走节点 WebSocket 通道，已在更底层解决；MCP 端点为请求-响应式（`tools/call` 无长时流式输出），补 SSE 只会增加 session 与事件路由复杂度而无消费方。若未来需要 `notifications/tools/list_changed` 之类的服务端通知，再补 session 层。

## D9 · 节省模式：alarm/touch/审计节流（2026-11-17）

- **背景**：用户要求评估 Workers 资源消耗并加"不存那么多东西"的节省模式。
- **取证**：联网核实官方 Free 限额（rows written 100000/天，setAlarm=1 写，DELETE 也算写）；代码统计写点 60 处；本地 DO 实测 1KB recall=1072 字节。发现最大持续消耗是心跳：每节点 2880 次/天 × (1 alarm + 2 touch 写) = **8640 行/天/节点 → 仅 11 节点耗尽额度**。
- **选项**：A) 减存储内容；B) 减写入频率；C) 两者都做。
- **选择**：B（真正瓶颈是写不是存）。alarm 每 10 条消息刷一次、touch 每 5 分钟落库一次、审计默认关。
- **依据**：存储 5GB 能放 ~500 万条 1KB 记录，不是瓶颈；rows written 才是。
- **结果**：写入降到 864 行/天/节点（-90%），支撑 115 节点。`ECONOMY_MODE` 开关，默认 on。
- **代价**：last_seen 精度从 30s 降到 5min（够用）；alarm 兜底延迟略增（心跳本身保活，不影响在线判定）。详见 RESOURCE_USAGE.md。

## D10 · 存储全进 DO SQLite，不引 R2（2026-11-17）

- **背景**：原版 Recall/Workflow/private-notes 是文件系统。
- **选择**：全部映射到 RecallDO 的 SQLite 表；R2 仅预留不做。
- **依据**：实测存储膨胀仅 5%（1072B/1KB），5GB 额度下不是瓶颈；引 R2 增加绑定/异步复杂度，收益不明显。
- **代价**：超大向量 blob / 超大 artifact 场景未来可能需要 R2，已在"还能进一步省"记录。

## D11 · 前端复用原版 web_dist + 修误导文案（2026-11-17）

- **背景**：原版 UI 是 React/Vite 编译产物，`go:embed` 进二进制。
- **选择**：复制 `web_dist` 到 `public/`，Workers Static Assets 托管（`run_worker_first=true`），worker 控制 API/鉴权、assets 管静态。
- **关键修正**：原版前端写死"请在运行 NexusDock 的主机上执行初始化命令"——Workers 没有主机，用户据此找不到入口。直接改编译产物 JS 两句文案指向 `/v1/admin/init`，线上核对旧文案 0 残留。
- **代价**：UI 不是自己写的，改文案要动压缩后的 JS 字面量（已用精确字符串替换，有线上核对）。

## D12 · 初始化走 bootstrap secret，且必须线上验证（2026-11-17）

- **背景**：原版 `admin init` 是本地命令；Workers 没有"主机"。需要一个远程初始化入口，且不暴露给用户猜测。
- **选择**：`NEXUS_ADMIN_BOOTSTRAP` secret + `POST /v1/admin/init`（带 Bearer），非 loopback 无/错 token 返回 404（不暴露端点）；loopback 开发路径放行。
- **取证**：此前所有测试都用 `http://127.0.0.1` 初始化，**恰好绕过 bootstrap 路径**——这正是用户线上卡住的原因。补 `test/bootstrap.test.ts` 用 `CONTROL_DO_NAME` 隔离空库，跑完整"空库→初始化→登录"闭环。
- **运维**：提供 `scripts/init-admin.sh` 一条龙（凭证本地输入）。初始化后删除 bootstrap secret。
- **教训（跨 D6）**：本地 miniflare 与线上 workerd 行为有差异（PBKDF2 上限就是这么暴露的），涉及运行时限制必须线上实测。

## D13 · 逐阶段可验证（渐进式的证明）（2026-11-17）

- **背景**：评估器反复质疑"没看到渐进式重写内容"。
- **选择**：每阶段独立测试文件 + `scripts/verify-phases.sh`（`npm run verify:phases`）逐阶段跑，9/9 独立通过；`IMPLEMENTATION.md` 逐阶段列源码/实现/测试/验证命令。
- **依据**：渐进性不是口号，要能被第三方逐条运行判断。
- **代价**：测试文件多（14 个），但每个对应明确阶段。

## D14 · 真实节点 E2E 暴露的两处缺陷：pair 必须 201 + alarm 不能按消息条数节流（2026-11-17）

- **背景**：验收清单第 1 条要求真实 AgentDock 节点完成 配对→连接→握手→tool.call→runtime.request。用本机 `/Applications/AgentDock.app` 的可执行文件（独立 `AGENTDOCK_HOME`，不碰现有配对）对 `wrangler dev` 实测。
- **取证 1（配对被真实节点拒绝）**：`agentdock-protocol v0.9.0/pairing.go` 明确 "PairPath ... answers 201 Created. Any other status means pairing failed"，真实 CLI 也只接受 `http.StatusCreated`。我们的路由返回 200，单元测试也一直断言 200——自测自证，掩盖了协议不符。
  - **修复**：`POST /v1/nodes/pair` 返回 201，并把 `test/nodes.test.ts` 断言改为 201。
- **取证 2（健康连接被自己的 alarm 误杀）**：D9 的节省模式实现为"每 10 条消息才 setAlarm 一次"，但 alarm 兜底时间是 `READ_TIMEOUT_MS=60s`，真实节点心跳 30s/条。attach 后 60s 内只收到 1–2 条心跳，alarm 不刷新 → 60s 到点闭合并标记离线，节点每 60–90s 抖动重连。
  - **修复**：不再按消息条数节流。`NodeDO.markSeen()` 只更新 attachment 里的 `lastSeenAt`（不写 alarm）；alarm 固定每 `ECONOMY_ALARM_WINDOW_MS`（默认 300000）检查一次，只关闭 `now - lastSeenAt > READ_TIMEOUT_MS` 的 socket，健康的保留并续一个窗口。
  - **代价**：离线判定从 60s 放宽到最多 5 分钟；`node_online.last_heartbeat_at` 仍可用于判断新鲜度。写入估算不变（24h/5min = 288 行/天/节点），D9 的 864 行/天/节点结论继续成立。
- **附带修复（MCP 可发现性）**：`tools/list` 原先只返回 4 个 Nexus 自有工具，真实节点的 26 个工具（hello 上报，存于 `agentdock_tool_contracts`）不可被发现。现在 `ControlDO.listNodeTools()` 读出各节点描述符，`mcp.ts` 按工具名合并（同名多节点 → `node_id` enum 列出所有提供者；与 Nexus 自有工具同名时 Nexus 胜出）。
- **验证**：本地 `wrangler dev` + 真实 AgentDock core：配对 201 成功、握手 ready、节点 online=1、真实节点工具 26 个可见、`workspace_context` 经 MCP tool.call 返回真实结果、`/diagnostics` 与 `/overview` 经 runtime.request 返回；连接跨 4 分钟无 alarm 误杀（期间的中断均来自源码热重载）。

## D15 · API 响应形状以随包 UI 实际读取的字段为准（2026-11-17）

- **背景**：验收第 4 条要求前端真实点通。直接读 `public/ui/assets/index--*.js`（原版编译产物）的取值代码，逐字段比对后端响应。
- **取证（UI 读什么）**：
  - `POST /v1/runtime/nodes/pairing-codes` 要 `.pairing.{code,expires_at}`；我们原先返回顶层 `{code,expires_at}` → 配对弹窗永远不出现。
  - 节点列表每行读 `e.capabilities?.length`；我们返回 `capabilities_json` → 永远显示「0 个节点工具」。
  - `GET /v1/recall/{path}` 与写操作读 `.recall`；列表项按 `e.type === "file"` 过滤并要求 `name` → 召回库永远显示 0 文件。
  - 卡片列表读 `.cards`；移动读 `{from_path,to_path}`。
- **选择**：改后端契约为 UI 实际消费的形状（删除 `capabilities_json` 对外暴露，内部 DB 列名不变；`asFileEntry` 统一补 `name/type`；写后回读返回 `recall`）。同步更新测试与内部调用点。
- **代价**：API 不再是「数据库行原样透出」，需要一层投影；但这正是 UI 契约，且比维护前端 fork 更便宜。
- **附带**：登录页「请在运行 NexusDock 的主机上…」改为指向部署侧 `/v1/admin/init`（Workers 无主机，延续 D11 的文案修正）。

---

## D16 · MCP 契约补齐：照 mcpcontract 逐字对齐，做不到的能力显式 501（2026-11-17）

- **背景**：`mcpcontract/{contract,input,output}.go` 定义 8 个 canonical 工具与对应 input/output schema，MCP `2025-06-18` 要求 `tools/list` 带 `outputSchema`。此前 `NEXUS_TOOLS` 只注册 4 个（`private_note_manage` 还是返回 `{notes: [], note: "backend pending"}` 的占位），`resources/list` 永远空，`agentdock_context` 输出的字段名（`id`）与 `FleetAgentDockContextOutputSchema`（`node_id`）不一致。
- **取证**：`mcpcontract/contract.go` 的 8 个 `ToolNames()`；`input.go` 的 `recall_write.required = [target, action]`、`recall_write.action` 8 值、`recall_maintain.action` 5 值、`workflow_template_manage.action` 7 值；`output.go` 的 `FleetAgentDockContextOutputSchema`（`nodes[]{node_id,name,online,version,os,arch,capabilities,context,error}` + `shared{workflow_templates,recall,rules,warnings}`）；`internal/httpx/mcp_tools.go` 的 7 个 presentation 与 `canonicalCentralToolWithApps`（`OutputSchema` + `_meta.ui.resourceUri`）；`mcp_resources.go` 的 `ui://agentdock/{context,recall,workflow}` 自有 App + 节点 App 中继。
- **选择**：
  1. `src/lib/mcp-contract.ts` 成为 TS 侧唯一契约源（tool 名/输入/输出/注解/URI/MIME），运行时由它生成 `tools/list`，不再手写 schema。
  2. `private_note_manage`、`recall_read/write/maintain`、`workflow_template_manage` 全部落到 `RecallDO` 真实方法；`workspace_context` 只作为节点工具存在，并重发布为 `NodeWorkspaceContextInputSchema`（`node_id` + 透传 `workdir`）。
  3. 编辑类动作（patch/append/update_fact/diff）复用移植自 `internal/recall/edit.go` 的纯函数；**必须基于完整文档**（frontmatter + body）运算，否则下一次写入会静默丢 frontmatter——为此新增 `RecallDO.recallDocument()`，`recallRead()` 仍只返回 body 以免 UI 响应翻倍。
  4. `resources/list` 把 MCP Apps 开关变成真实行为：开关关 → 空列表且工具不带 `_meta.ui`；开关开 → 3 个自有 App + 节点上报且 contract/MIME 匹配的资源（按 URI 去重）。
  5. 无法在 Workers 实现的能力（模板向量索引、embedding reindex）返回 `501` + 结构化 code（`WORKFLOW_VECTOR_INDEX_UNSUPPORTED` / `EMBEDDING_REINDEX_UNSUPPORTED`），不返回 200 空壳。
- **代价**：
  - MCP App 渲染器是精简版（约 200 行），实现同一套 `ui/initialize`→`initialized`→`tool-result` 握手与 host 主题，但视觉密度不如上游 88 KB 的 `mcpapps/app.html`；URI/contract/MIME 完全一致，宿主绑定不受影响。
  - 私有笔记写操作现在按 Go 契约要求 `confirmed`：此前 `POST /v1/private-notes/write` 不带确认也成功，属于宽松放行。两个既有测试 fixture 因此补 `confirmed: true`（行为对齐，不是测试放水）。
  - 私有笔记加密是 `AES-GCM-256`（`NEXUS_MASTER_SECRET` 派生），不是 age/X25519，没有 `.keys` 身份文件，也没有 git-ignore 语义；`StatusResult` 里两项 git-ignore 恒为 `true`（明文只存在 DO SQLite，永远进不了 Git 工作区）。

---

## D17 · OAuth 授权服务器按 RFC 6749 收敛：form 编码、state、标准错误、resource 校验（2026-11-17）

- **背景**：对 `/oauth/token` 与 `/oauth/authorize` 做真实客户端审查，发现 4 处会让真实 MCP 客户端连不上或拿到空 state 的缺陷，另有两处次要缺口。
- **取证**：
  - `internal/httpx/oauth.go` 的 token 端点用 `r.PostForm.Get()`，只接受 `application/x-www-form-urlencoded`；我们的 `readJson(request)` 对表单 body 抛 `SyntaxError` → 400 INVALID_JSON。
  - `oauth.go` 把 `state` 放进 `authorizationValues()` 的隐藏字段并在 `redirectOAuthResult` 原样回传；我们 GET 不读 state、POST 拼出 `&state=` 空值。
  - `oauth.go:299` 处 `parseOAuthAuthorizationRequest` 校验 `response_type == "code"`、`code_challenge_method == "S256"`、PKCE 值形如 `^[A-Za-z0-9._~-]{43,128}$`、`scope == mcp`、resource 等价；我们全放行。
  - `oauth.go` 的 deny 分支走 `redirectOAuthResult(error=access_denied)`；我们抛 403 HTML。
  - `oauth.go:174` 的 discovery 带 `resource_indicators_supported: true`；token 端点用 `auth.EquivalentResourceURI` 校验 `resource`（不一致 400 `invalid_target`）。
- **顺带修掉的两处同源缺陷**（不修就等于没修完）：
  - 授权表单 POST 原先只认 `X-CSRF-Token` 头，浏览器提交的 `csrf_token` 表单字段一律 403；改为表单字段优先、头也接受，值仍走 `verifyCsrf`。
  - deny 一旦改成 302，未校验的 `redirect_uri` 就是开放重定向；补 Go 的 `ClientAllows`（`ControlDO.oauthClient`），GET/POST 在任何重定向之前都要验证 client+redirect_uri。
- **选择**：
  1. token 端点按 `Content-Type` 分流：`x-www-form-urlencoded` 走 `URLSearchParams`，`application/json` 仍接受（保留既有调用方兼容性），其它类型 400 `invalid_request`；重复参数拒绝。
  2. 授权参数用 `src/lib/oauth.ts` 的 `parseAuthorizationParams` 单一入口，GET 与 POST 共用；`state` 不做 trim、不做改写，仅空值省略。
  3. 授权失败/拒绝一律 302 回 `redirect_uri?error=...&state=...`；token 失败用 RFC 6749 §5.2 的 `{error, error_description}`，内部错误码到 OAuth 错误码做显式映射（`OAUTH_INVALID_TARGET → invalid_target` 等），不做消息文本嗅探。
  4. `withHeaders` 的 `Referrer-Policy` 改为「仅在响应未设置时补 `no-referrer`」，让 consent 页能声明 `same-origin`——否则 Chromium 表单 POST 会带 `Origin: null` 被同源校验拒绝。
- **代价**：
  - JSON token 请求是 Go 没有的宽容路径；授权参数错误返回 JSON 错误体（Go 是纯文本 400），二者都非 RFC 强制，选结构化更利于排查。
  - consent 页仍是极简表单（无 i18n、无样式），只保证协议字段完整；视觉上与 Go 的卡片式页面不同。
  - `/oauth/authorize` 未实现 `must_change_password` 时的 `/change-password` 重定向（Go 有），该会话直接落到登录/授权失败分支。

---

## D18 · runtime.request 透传请求头：`headers` 字段 + 白名单（2026-11-17）

- **背景**：Nexus 转发 runtime 请求时只送 `{method, path, query, body}`（Go `internal/agentdock/runtime_bridge.go:42-54` 同样如此），节点拿不到任何 HTTP 头。这是新增能力，不是补对齐。
- **取证**：`src/routes/runtime.ts` 的 6 个调用点（diagnostics / overview / evolve / tasks·skills·mcp 通用 GET·DELETE·POST / oauth 回调）全部经 `proxyToNode()`，只有一处组装点，改一处即全覆盖。
- **选择**：
  1. 字段名用 `headers`，扁平 `string -> string`（键一律小写），与 `method/path/query/body` 并列放在 `runtime.request` 的 arguments 顶层；**不改** 现有四个字段语义，老节点忽略未知字段即为旧行为。
  2. 白名单：`content-type`、`accept`、`accept-language`、`user-agent`、`traceparent`、`tracestate`、`x-request-id`，外加自定义 `x-*`。
  3. 黑名单优先于 `x-` 规则：`authorization`、`cookie`、`proxy-authorization`、`x-csrf-token`。Nexus 的凭证只有三种载体——会话 Cookie、Bearer（MCP/设备 token）、CSRF 头；前两个是红线，第三个因为以 `x-` 开头会被前缀规则放行，必须显式拦。空值不入对象。
  4. 有 body 时 `content-type` 固定为 `application/json`：WS 信封里的 `body` 是已 `JSON.parse` 的 JSON 值，复用原始头会在「客户端发 `text/plain` 但内容是 JSON」时对节点撒谎，制造解析歧义。
- **为什么不是别的方案**：塞进 `query` 会污染业务语义且长度受限；塞进 `body` 会和业务 payload 冲突；单独发一条 WS 消息要多一次往返且节点侧还没有处理分支。`headers` 是最小、可忽略、可演进的形状。
- **代价**：
  - 接收端本轮不实现；节点侧目前只会看到多一个字段，没有任何行为变化。
  - 单帧略增（多数请求 < 200 字节），不触及 `MAX_MESSAGE_BYTES`。
  - 不透传 `content-length`/`host`/`accept-encoding`：body 在节点侧会重新序列化，这些头必然失真，传了反而误导。
  - 将来若要支持 multipart/流式，需要扩展白名单并定义 body 编码，不能靠放开全传。

---

## D19 · Workers 性能治理：内存缓存、批处理 DO RPC、鉴权合流与 Artifact 内存封顶（2026-11-18）

- **背景**：全链路性能审查发现 Workers 运行时存在多处放大 DO RPC 次数、SQLite 扫描与 Isolate 内存占用的热路径：1）`ControlDO.ensure()` / `RecallDO.ensure()` 每次 RPC 都查 `sqlite_master` + `app_meta`；2）`POST /v1/recall/search (semantic=true)` 与 `recall_maintain (action=lint)` 在路由/MCP 层做 `1 + N` 跨 DO RPC 循环（最多 501 / 201 次）；3）`/mcp`、登录/会话检查与 `PATCH/DELETE /nodes/:id` 存在重复鉴权与 CSRF DO 往返，且 `mcp-http.ts` 将 `traceparent` 写入共享 `env.__traceparent` 存在并发竞态；4）`ControlDO.systemStatus()` 每次执行 `PRAGMA quick_check` 全库扫描；5）`NodeDO.updateHello()` 每次重连都重写 `agentdock_tool_contracts` 大 JSON；6）`hmacHex`/`deriveKey` 每次重导 WebCrypto `CryptoKey`；7）`artifacts.ts` 下载先按 512 MB 上限收集 `chunks[]` 再 `concat`，超出 Workers 128 MiB Isolate 内存上限。
- **选择**：
  1. 在 DO 实例内存中缓存 `schemaReady`、`masterSecret`、`mcpToken`、`mcpAppsEnabled` 与 `EconomyConfig`；模块内为 `HMAC`/`HKDF` 基础密钥增加上限 8 条的缓存。
  2. 新增单次 RPC：`ControlDO.authenticateMcpRequest()`（鉴权 + 读 `mcp_apps_enabled` 合一，并用 `reqMeta` 透传 `traceparent/tracestate/forwardHeaders` 消除 `env.__traceparent` 竞态）、`RecallDO.recallBatchForSemantic()`、`RecallDO.recallLint()`、`RecallDO.privateNoteFullStatus()`；`login()`/`getSession()` 直接携带 `csrfToken`，`requireCsrf()` 在路由内常量时间直验。
  3. `RecallDO.search()` 使用主键前缀区间（`path >= prefix AND path < prefix + '\uffff'`）与零分配 `indexOf` 计数；`systemStatus()` 改用 `SELECT 1`；`recordError()` 用单条 SQL `LIMIT 1 OFFSET 100` 裁剪环形日志；`ControlDO.updateHello()` 在非空 `tool_contract_hash` 未变且合约表有记录时跳过大 JSON 重写。
  4. `artifacts.ts` 下载按单缓冲区 64 MiB 上限预先一次分配 `Uint8Array(expectedSize)` 原位写入，消除双份峰值拷贝并防止超出 Isolate 128 MiB OOM。
- **代价**：
  - Artifact 公网签名直链下载受单次缓冲与 SHA-256 整包校验限制，实际安全上限收紧至 64 MiB（流式分片校验大文件仍需后续引入 R2）。
  - DO 内存缓存在 DO 休眠/驱逐时自动清空重建，属于只读派生缓存，无一致性风险。

---

## D20 · Workers 发行标识、协议版本号与 AgentDock 双向联动（2026-11-18）

- **背景**：`~/Dev/AI/agentdock` 需要明确识别连接的 NexusDock 是否为 Cloudflare Workers 版，并获取协议版本号（wire `protocol_version="2"` 与契约版本 `0.9.0`）；同时 `agentdock` 在 `tool.call` 透传上游请求头、evolution lifecycle 查询过滤与 Workers 结构化 409 错误码解析上存在联动缺口。
- **选择**：
  1. Workers 侧在 `src/lib/constants.ts` / `src/lib/protocol.ts` 定义规范标识：`SERVER_EDITION="workers"`、`SERVER_VERSION="0.1.0-workers"`、`PROTOCOL_VERSION="2"`、`CONTRACT_VERSION="0.9.0"`，并在所有 HTTP/WS 响应头下发 `X-Nexus-Edition` / `X-Nexus-Version` / `X-Nexus-Protocol-Version` / `X-Nexus-Contract-Version`（保持 `GET /health` JSON 体不变以守住既有契约），同时写入 `POST /v1/nodes/pair` 201 响应体、`node.ready` 帧及 `GET /v1/system/status`。
  2. `mcp.ts` 的 `OP.TOOL_CALL` 载荷补充白名单过滤后的 `headers` 并透传 `traceparent`/`tracestate`；`RecallDO.lifecycleQuery` / `/internal/recall/lifecycle/query` 支持按 `evolution_id`、`query`、`statuses`、`types`、`scope`、`project`、`device`、`limit` 过滤并返回 `count`。
  3. `~/Dev/AI/agentdock` 侧扩展 `nexusbridge.Identity` / `Status` / `ConnectionState`（`Server()`、`IsWorkers()`），`Pair` 与 `node.ready` 解析并持久化对端 edition/protocol/contract；`tool.call` 将 `headers` 注入 `observability.WithUpstreamHeaders`，并将桥接 UA 标记为 `nexus-bridge/workers (proto=2; contract=0.9.0; ver=0.1.0-workers)`（旧服务端仍回退 `nexus-bridge`）；`agentdock nexus pair|status` CLI 输出摘要；`internal/evolution/client.go` 的 `parseLifecycleError` 同时兼容 Go 版扁平错误体与 Workers 结构化 `{"error":{"code","message"}}` 的 `LIFECYCLE_REVISION_CONFLICT`。
- **代价**：
  - 增加 4 个小型 HTTP 响应头（~110 字节）及配对/握手可选 JSON 字段；旧版 AgentDock/Go Nexus 按协议忽略未知字段，完全向后兼容。
  - 当前 `agentdock` 并发开发 `manual_llm` 期间，`runtime_api.go` / Web 控制台未在本轮强行耦合（由 `nexusbridge` 与 `command_nexus` 独立承载）。

---

## D21 · 前端自持重写，不复用 Go 版编译产物（2026-11-28）

- **背景**：`public/ui/assets/index-*.js`（457 KB）与 `index-zCb3bEE0.css`（98 KB）是 Go 版 `uvwt/nexusdock` 提交 `678287e` 的编译产物，2026-11-20 原样引入，仅前置注入一行 `import "/ui/oauth-clients.js"` 并改写一处找回密码文案。取证：重新构建该提交，CSS sha256 与本仓库产物完全一致（`025514ba7db81e0d…`）。这意味着本项目 Web UI 的每一次改动都只能改压缩产物，或依赖上游继续提供源码。
- **选择**：
  1. **不复用、不跟随**。不拷上游 `web/`，不追上游提交。上游前端绑定 Go 版数据模型（手写 hash 路由、i18next 双语 593 条、2353 行 CSS），引入即等于在本仓库长期维护他人前端的分叉，每次上游变更都需人工裁决。
  2. **产物降级为行为说明书**。仅用于查证「某页面展示哪些字段」「某按钮调哪个端点」；接口契约以 `src/routes/*.ts` 实际实现为准，不再以产物的取值代码为准（取代 D11/D15 的 bundle-grep 规则）。
  3. **从零重建 `web/`**，输出到 `public/`，随后删除旧产物与 `public/ui/oauth-clients.{js,css}`。`oauth-clients` 的 253 行原生 Web Component 改写为 React 组件，挂在 Settings → MCP access。
- **代价**：
  - 12 个界面、约 9200 行前端工作量需重做；重建期间旧产物继续服务，存在双份维护窗口。
  - `test/ui.test.ts` 3 条断言（`import "/ui/oauth-clients.js"`、`nexus-oauth-clients` 元素、`oauth-clients.css` 链接）预期失效并替换；结构性断言（`#root`、缓存头、CSP、`X-Frame-Options`）保留。
  - 与上游分叉固化：上游已删的 `private_note_manage`（#73）与 evolution/lifecycle UI（#72）在本仓库继续保留，属有意为之，后续不得以「对齐上游」为由移除。
  - 重建须遵守平台约束：CSP `script-src 'self'` 禁 CDN 与内联脚本，字体必须自托管；`/ui/assets/*` 走 1 年 immutable 缓存，文件名必须带内容 hash。
  - 详细范围、已验证契约（含 file:line）与待决事项见 `HANDOFF-UI-REFACTOR.md`。

---

## D22 · MCP 工具策略落在 Nexus 云端：白名单 + Profile，与 AgentDock 节点侧工具档案并存（2026-12-07）

- **背景**：`agentdock` 在节点侧已有工具档案（`internal/app/runtime_tool_profiles.go`）：`tool-profiles.json` 存 `active_profile` / `selected` / `profiles`，控制该节点自己的 MCP 端点暴露哪些工具，控制台对应面板是 `desktop/web-dashboard/src/components/ToolProfiles.tsx`（「MCP 工具」，逐个开关 + Profile 保存/切换）。但 Nexus 是云端聚合层：`/mcp` 暴露的是 7 个 Nexus 自有工具加上所有启用节点发布的工具（`src/routes/mcp.ts` 的 `buildTools`）。节点侧的选择只影响节点自己，Nexus 这层没有闸门——想给某个 MCP 客户端裁剪工具面，只能改节点、改一个节点就换一个节点。
- **选择**：
  1. **策略落在 Nexus 云端**（本次实现）。`GET/POST /v1/settings/tools` 读写策略，状态存 ControlDO `app_meta.tool_profiles`；`tools/list` 过滤、`tools/call` 拦截停用工具；控制台新增「系统 → 工具策略」页，Nexus 自有工具与节点工具一起按名称开关。
  2. **代理到节点侧**（控制台按节点转发到节点的 `/internal/runtime/config/tool-profiles`）。未采用：要求节点在线且运行支持该能力的 agentdock 版本，节点离线时无法操作，跨节点没有统一口径。
  3. **两层都要**（云端总闸 + 节点级覆盖）。未采用：状态模型要同时表达两种覆盖关系，冲突语义与 UI 复杂度接近翻倍，当前没有节点级细粒度诉求。
- **与 AgentDock 的关键差异**：AgentDock 的工具注册表是编译期静态的，离开 `default` 时把注册表物化成白名单等价于「除这一个都开」，等价于禁用语义。Nexus 的注册表随节点上下线变化，照搬会让新上线节点的工具在自定义 Profile 下默认不可见。因此沿用同一套语义（`selected` 白名单 + `default` 隐含全开）并显式承担这个后果：离开 `default` 后组合即为白名单，新工具需手动开启，控制台在界面上写明这一点。方向上是安全的（默认不暴露），代价是新增能力时要显式开启。
- **代价**：
  - 节点工具按名称聚合，多节点同名工具共用一个开关；节点离线时工具仍在注册表里，但标记为不可达（`available=false`）。
  - `/mcp/manual` 手动桥接不受策略约束：它只暴露 `llm_wait` / `llm_submit`，存在的目的就是保住模型上下文，纳入策略化管理会破坏手动 LLM 闭环。
  - 编辑任一工具会解除当前 Profile（与 AgentDock 一致），要固化组合必须显式 `save`；`default` 是保留名。
  - 策略状态以单个 JSON 键存 `app_meta`，无新表，`SCHEMA_VERSION` 不变；策略随 `authenticateMcpRequest` 批量回传，`/mcp` 热路径不额外增加 DO RPC。

---

## D23 · runtime.request 请求头全量透传：只拦凭证，不再有白名单（2026-12-07）

- **背景**：D18 立的是白名单（7 个固定头 + 自定义 `x-*`），实测一次浏览器请求 18 个头进、8 个头出，`origin` / `referer` / `cf-*` / `sec-*` / `host` / `content-length` 全被筛掉。维护者复核后要求「全部放行」。
- **取证**：
  1. 放行侧只有一处组装点：`src/lib/forward-headers.ts` 的 `buildForwardHeaders`，调用方是 `src/routes/runtime.ts`（`proxyToNode`）与 `src/routes/mcp-http.ts`（MCP 入口的 `reqMeta.forwardHeaders`）。改一处即覆盖 `runtime.request` 与 `tool.call` 两条链路。
  2. 接收侧只用于观测：`agentdock/internal/runtimeapi/dispatch.go:220` 把 `request.Headers` 挂进 `observability.WithUpstreamHeaders`；`internal/nexusbridge/client.go:433` 的 tool.call 同理。全仓 grep 不到任何按 `Headers["content-type"]` 分支或据此解析 body 的代码——D18 「复用原始头会制造解析歧义」的前提已不成立。
  3. 节点侧还有第二道闸门：`agentdock/internal/observability/context.go` 的 `NormalizeUpstreamHeaders` 限 16 条、单值 256 字节（按字典序保留前 N 条）。只放 Nexus 侧不抬这个上限，等于「放开了但节点只记 16 条」。
- **选择**：
  1. 删掉 `ALLOWED_HEADERS` 白名单，客户端请求头整份转发（键一律小写、空值丢弃），只保留凭证黑名单 `authorization` / `cookie` / `proxy-authorization` / `x-csrf-token`。
  2. **凭证黑名单不放开**：节点拿到 Nexus 的会话 cookie 或 Bearer，就能反过来以用户身份调 Nexus 的 API，等于开一条提权通道。这与「头放不放行」是两件事——前者是可见性，后者是凭证出不出 Nexus。
  3. **不再改写 `content-type`**（D18 的「有 body 时钉成 application/json」作废，`buildForwardHeaders` 的 `hasBody` 参数随之删除）。`headers` 字段在协议里的语义是「最初发起请求的客户端提供的来源信息」（`agentdock/internal/runtimeapi/runtime.go`），载荷类型由信封结构本身决定（body 是已解析的 JSON 值）。照实转发才保得住「快照」语义：客户端声明 `text/plain` 就记 `text/plain`。
  4. 节点侧上限从 16 条 / 256 字节抬到 48 条 / 1024 字节（`agentdock/internal/observability/context.go`）。48 条容得下一次真实 Chrome 请求（常规 15~30 条），单值 1024 字节容得下 UA 与 referer。
- **代价**：
  - 节点 trace 里 `content-type` 现在是客户端声明值，可能与信封里的 JSON body 不一致；要判断载荷类型看 body 本身，不要看这个头。
  - `host` / `content-length` 现在原样进节点记录：它们描述的是原始客户端的请求，不是节点侧重放请求的形态——按新语义这是如实记录，但看记录的人容易误读成「节点收到了这个 host」。
  - `x-forwarded-for` 等客户端可伪造的头会进节点溯源记录。影响面仅限观测记录，但排查时不能把它当真实来源 IP。
  - 单帧变长：一次真实浏览器请求的头约 1~3 KB，`MAX_MESSAGE_BYTES` 是 8 MiB，不触及上限。
  - 凭证黑名单仍靠 `isForwardableHeader` 单点判定——白名单时代没有任何用例守着这条规则，改坏了 CI 不会红，这次补上了单测。

---

## D24 · MCP 服务器图标：规范通道 `serverInfo.icons` + favicon 抓取通道（2026-12-07）

- **背景**：用户问「本 MCP 没有图标是为什么，原版 nexus 是有的」。查证结论：**原版 Go 版 `uvwt/nexusdock` 同样没有声明过 MCP 图标**——clone 下来全仓 grep `icons` / `logo_uri` 零命中，它只是把 `favicon.png` 与 `nexusdock-icon.png` 放进 `web/public/assets/`，靠网页 `<link rel=icon>` 让「抓 favicon」的客户端显示。Workers 版此前只有 `public/index.html` 里一段**内联 data URI**，而 `/favicon.ico` 实际 404（`public/` 里根本没这个文件），所以两条通道都断了。
- **取证**：
  1. MCP 规范的 `icons` 字段（SEP-973，落在 `2025-11-25` 版 schema）挂在 `Implementation`（即 `initialize` 的 `serverInfo`）以及 tools / resources / prompts 上。`schema.ts` 里 `Implementation extends BaseMetadata, Icons`，`Icon` 为 `{ src, mimeType?, sizes?, theme? }`，`src` 允许 HTTPS URL 或 data URI。
  2. 客户端支持是**参差不齐**的，这是选型时最关键的事实：
     - VS Code 自 v1.107 起渲染 server / tool / resource 图标；
     - Claude Code 的对应 issue（anthropics/claude-code#95558）**仍是 Open**，Claude Desktop / claude.ai 目前对第三方服务器一律显示字母占位图；
     - MCP Inspector 等守规范的客户端会读 `serverInfo.icons`。
  3. Alma 自己抓图标的路径（`lib/server.mjs` 的 `lVi` / `L8l` / `$8l`）：先抓页面 HTML → 解析 `<link rel=icon>` → 解析 web manifest 的 `icons` → 退到 `{origin}/favicon.ico` → 最后才用 Google 的 favicon 服务兜底。**这条路完全不看 `serverInfo.icons`**。
  4. OAuth 侧：RFC 8414 的 Authorization Server Metadata 定义了 `logo_uri`；RFC 9728 的 Protected Resource Metadata **没有**定义 `logo_uri`，但客户端普遍会读（非标准扩展，无害）。
- **选择**：
  1. **两条通道并铺**。只做 `serverInfo.icons` 的话，Alma 这类抓 favicon 的客户端仍然看不到；只做 favicon 的话，VS Code / Inspector 这类读规范的客户端看不到。
  2. `initialize` 的 `serverInfo` 补 `icons`（SVG + 192 PNG + 512 PNG，绝对 https 地址）、`title`、`websiteUrl`。`/mcp` 与 `/mcp/manual` 两个入口都补。
  3. `src` 用**绝对地址**而非 data URI：data URI 在部分客户端里会被丢弃，且每次 `initialize` 都要重复传输。
  4. 站点侧补齐真实文件：`/favicon.ico`、`/favicon.svg`、`/apple-touch-icon.png`、`/icons/nexusdock{,-192,-512}.{svg,png}` 与 `/site.webmanifest`；HTML 的 `<link rel=icon>` 从内联 data URI 改成指向真实文件。
  5. OAuth 元数据（AS metadata 与 PRM）都加 `logo_uri`，指向同一个 SVG。
  6. **SVG 是唯一真源**，PNG/ICO 由 `scripts/build-icons.sh`（ImageMagick）从 SVG 生成，产物落在 `web/public/`，由 `npm run web:build` 复制进 `public/`。
- **代价**：
  - `public/` 多了 7 个图标文件（约 175 KB，其中 512 PNG 占 118 KB）。真要压缩可换 8-bit 调色板 PNG，收益有限，先不动。
  - `src/routes/index.ts` 的静态资源分支新增一条 `ICON_ASSET_PATHS` 白名单——这些路径必须精确匹配才放行，不能用前缀通配，否则会把 `public/` 下未来新增的任意文件暴露出去。
  - `serverInfo.icons` 是 `2025-11-25` 的字段，而本仓库的 `MCP_PROTOCOL_VERSION` 仍是 `2025-06-18`。**没有升协议版本**：升版本会连带改变 tools/resources 的输出契约（`2025-11-25` 对 `outputSchema`、`structuredContent` 有新要求），风险远大于收益；`icons` 是纯附加字段，旧客户端会忽略、新客户端会读，两边都不破。协议版本升级留作独立议题。
  - Claude Code / Claude Desktop 仍会显示字母占位图——这是 Anthropic 侧的取舍，不是本服务能补的。
- **验证**：`test/icons.test.ts`（5 例）——`serverInfo.icons` 为绝对 https URL 且每个 URL 真能取到 `image/*`；7 个静态图标路径均 200；HTML 不再含内联 data URI；OAuth 两个元数据端点的 `logo_uri` 正确。全量 27 文件 / 151 用例通过，`verify:phases` 13/13，`wrangler deploy --dry-run` 通过。

---

## D25 · 默认节点设置：未指定 node_id 时自动路由（2026-12-09）

- **背景**：MCP 客户端（agent）调用节点工具时经常不传 `node_id`。现在 `node_id` 在 input schema 里是 required，缺了就直接报 `Unknown tool "X" and no node_id provided.`——客户端拿到的还是一个「工具存在但我不知道该传什么」的答复，只能靠提示词硬塞 `node_id`。节点少的时候这纯属多余动作，节点多起来更是一次踩坑。
- **取证**：
  1. `node_id` 只有三处来源，都在 `src/routes/mcp.ts` 的投影层：`withNodeId`（节点自发布工具）、`nodeWorkspaceContextInputSchema`（`workspace_context`，定义在契约镜像 `src/lib/mcp-contract.ts`）、以及 `callTool` 里从 `args.node_id` 取值再 `invokeNodeTool`。契约文件是协议镜像（agentdock-protocol v0.9.0），不能改——但投影层本来就是「按节点目录重新组装 schema」的地方，后处理不需要碰契约。
  2. `tools/call` 的分叉点只有一处：Nexus 自有工具走 `nexusToolDefinitions` 的 handler，其余走节点路由。因此「没传 node_id」只有这一个入口需要兜底。
  3. 存储先例是 D22 的 `app_meta.tool_profiles`：key/value 单行，`SCHEMA_VERSION` 不动，新表没有必要。
  4. 热路径已经批量过一次：`authenticateMcpRequest` 一次返回 `appsEnabled` + `toolProfiles`，`/mcp` 不再为策略单独往返（AGENTS.md 的 D19 约束）。默认节点挂进同一个返回值即可，**不新增 DO RPC**。
  5. 手动桥 `/mcp/manual` 有自己的解析逻辑 `resolveManualProviderNode`（唯一 provider → 唯一在线 provider → 报歧义），它的 `node_id` 可选性规则也与标准端点不同（多 provider 才 required）。
  6. 节点身份有两套 id：内部 id（`node_xxx`）与 public_id（数字串，MCP 侧 `node_id` 用的就是它，见 `agentdock_node_public_ids`）。存设置必须存 public_id——客户端只认这个。
- **选择**：
  1. **服务端默认节点**，`GET/POST /v1/settings/nodes`，存 `app_meta.default_node_id`（存 public_id，空串表示清除）。控制台「系统与节点」页加一个原生 `<select>`。
  2. **契约不动，投影层后处理**：`withOptionalNodeId` 在 `projectNodeTools` 里把 `node_id` 从 `required` 摘掉并改写描述（「省略时使用默认节点 <id>」），`workspace_context` 走同一条后处理。`src/lib/mcp-contract.ts` 保持逐字不变。
  3. **`tools/call` 缺 `node_id` 时路由到默认节点**，三种失败分别说清楚：节点不存在 → 「Default node X is not a known node」；节点被停用 → 「Default node X is disabled」；节点不提供该工具 → 「Default node X does not provide tool Y; pass node_id explicitly」并列出候选节点。
  4. **`agentdock_context` 补 `default_node`**，默认节点条目上标 `is_default: true`；`initialize` 的 instructions 追加一句「Default node is <id>; node_id may be omitted.」。没有默认节点时两者与现状逐字一致。
  5. **手动桥单独处理**：默认节点只有在「已启用且确实发布该工具」时才优先，否则原样回落到 `resolveManualProviderNode`——手动桥存在的意义是保住模型上下文，不能因为默认节点不提供 `llm_wait` 就把整条链路堵死。`/mcp/manual` 的 `tools/list` 同理：只有默认节点确实发布该工具时才把 `node_id` 变成可选。
  6. **节点删除时清空指向它的默认节点**（`deleteNode` 里一次 UPDATE），不留悬空设置。
- **代价**：
  - 默认节点被删后设置自动清空，**不会**自动迁移到别的节点——这是有意的：静默改路由比没有默认节点更危险。
  - 默认节点不提供某个工具时**不静默回落**到别的节点，而是报错并列出候选。理由同上：agent 以为在 A 节点执行、实际在 B 节点执行，比直接失败难查得多。
  - `tools/list` 的 schema 随默认节点变化，缓存了旧 schema 的客户端可能仍以为 `node_id` 必填——这不影响调用（显式传 `node_id` 始终有效），只影响「能不能省掉」。
  - 默认节点是**全服务**设置：所有 MCP 客户端共享它，无法按客户端区分。
  - `/mcp/manual` 的可选性规则比标准端点多一条分支（默认节点是否发布该工具），两处规则不完全对称是有意的——手动桥的 `node_id` 本来就是「多 provider 才必填」。
- **验证**：`test/default-node.test.ts`（18 例）——未登录 GET/POST 401、无 CSRF 403、非法类型 400、未知节点 400 `UNKNOWN_NODE`、写入后 GET 读回、接受内部 id 并归一为 public_id、空串清除、节点删除后自动清除；HTTP 侧 `tools/list` 的 `node_id` 可选性与描述、`initialize` instructions；投影层用桩控制面断言「不带 node_id 的调用落到默认节点」、无默认节点时保留原错误文案、默认节点停用/不提供该工具时的报错文案、`agentdock_context` 的 `default_node` 与 `is_default`。测试用独立 `CONTROL_DO_NAME` 隔离，不污染其他套件。

- **线上验证**（版本 `936ab697`）：`GET /v1/settings/nodes` 返回 3 个节点（`4 pc` 离线 / `2 mac` 在线 / `1 server-115` 停用）；把 `2` 设为默认节点后，`tools/list` 里所有节点工具的 `node_id` 退出 `required`、描述变成「Omit node_id to use the default node 2」；`tools/call` 不带 `node_id` 的 `bash` 在 mac 节点上真实执行（exit 0），而默认节点不提供的 `list_dir` 报「Default node 2 does not provide tool list_dir; pass node_id explicitly (candidates: 4)」；`agentdock_context` 返回 `default_node: "2"` 且 mac 条目带 `is_default: true`。
- **⚠️ 部署注意（与本功能无关但踩到了）**：`wrangler deploy` 之后，**已经存在实例的 ControlDO 不会立刻换上新代码**——新 Worker 代码生效（路由能命中），但 DO 实例仍跑旧类，新加的 RPC 方法直接报 `The RPC receiver does not implement the method "defaultNodeId"`。实测**静置约 75 秒让实例被驱逐**后，下一次请求重建实例即拿到新代码。排查「新接口 500 / RPC 方法不存在」时先想到这一条，别误判成代码写错。

---

## D26 · 诊断包与节点版本视图：只读脱敏聚合、版本不一致只告警（2026-12-11）

- **背景**：排障时要拼 system / ops / traces / usage / 工具策略 / 节点清单五处数据，逐个接口抄很慢，且没有任何一处能证明「发出去的包不含密钥」。另一边节点版本全程已在库里（`agentdock_devices.version`，`listNodes` 的 `SELECT d.*` 经 `withNodeCapabilities` 与路由 `publicNode` 透传到前端 `NodeRecord.version`），前端却从不展示，混版本部署根本看不出来。
- **选择**：新增管理员会话端点 `GET /v1/system/diagnostic`（`requireFullSession`，与 ops/status 同模式；MCP bearer 单独访问 401），`ControlDO.diagnosticReport({tracesLimit})` 聚合既有 `systemStatus/opsReport/tracesReport/usageReport` 与工具策略状态（`toolProfileState` 的 getter），节点只取安全列投影（name/version/online/last_seen/capabilities_count），工具策略只出 profile 名与 enabled/disabled 计数，traces 丢弃原始 User-Agent（client），ops message 截断到 200 字。本质是显式列白名单：禁止 `SELECT *` 后裸传，日志/审计/备份等既有面不复用作数据源。代价是节点投影与库表结构要两次同步——加列不会自动进诊断包，这正是要点：新增列默认「不外泄」，需要的显式加进白名单并补脱敏断言。前端版本不一致只在 ≥2 个版本桶时上方加一条 `nx-alert` warning 并在节点表加版本列（缺失显示 `—`），不阻断任何操作。
- **明确排除**（不进诊断包的敏感列，源码注释与测试断言双写清单）：`users.password_hash/password_algorithm`、`user_sessions.token_hash`、`auth_tokens.token_hash`、`oauth_grants.access_token_hash/refresh_token_hash`、`oauth_refresh_token_history.token_hash`、`app_meta.master_secret` 与 MCP 访问令牌等应用级密钥密文、`runtime_ai_setting_secrets` 的 stage3 api key 密文、`agentdock_pairing_codes.code_hash`、`agentdock_devices.tool_contract_hash/device_id/capabilities_json`，以及 traces 的原始 `client`（User-Agent）。
- **代价**：端点本身有 ~1 次聚合开销（五个既有 report 并行 + 一次节点投影查询），`no-store` 不缓存——支持场景低频调用，可接受。诊断包会随状态变化，历史包不可复现，只能作当次快照归档。版本告警是纯前端聚合：老节点不报版本时落入 `—` 桶，误报为「混版本」只多一条 warning，不阻断；真要精确需要节点侧先补报，后续议题。
- **验证**：`test/diagnostic.test.ts`（5 例）——未登录 401、MCP bearer 401、登录后结构含 system/ops/traces/nodes/tool_policy_summary、limit 钳制 1–50（9999→≤50、0/非法→默认 20）、响应 JSON 不含上述敏感键名与 seeded User-Agent/MCP 令牌值、节点行仅五列白名单；`npm run typecheck` 与 `npm run web:typecheck` 通过。`SCHEMA_VERSION` 保持 7（纯读端点，无表结构变化）。

---

## 决策原则总结

1. **取证优先**：限额、字节数、平台限制都联网/实测拿硬数字，不凭记忆（D9/D6/D12）。
2. **协议逐字对齐**：协议版本/消息类型/TTL/超时严格照 agentdock-protocol v0.9.0，保证真节点能连。
3. **本地过≠线上过**：平台运行时差异必须线上实测（D6/D12 两次踩坑）。
4. **够用即止**：MCP 手写、R2 不做、Stage3 不实现——把精力放在能跑通的核心链路。
5. **渐进可证**：每阶段可独立运行验证，决策与代码、测试一一对应。

> 2026-12-11：recall / workflow 模板 / private notes 已整栈砍除（工具、存储、HTTP 路由、网页三页）；`agentdock_context.shared.rules` 现为空。
- **2026-12-11（23:09）部署后验证**：线上版本 `7a42a719` 已生效，`/health`、`/ready` 200，`/v1/recall` 与 `/v1/workflow-templates` 404。DO 迁移（v2 deleted_classes）执行成功。下一次部署时记得删 `src/index.ts` 的 `RecallDO` 空壳导出。
- **2026-12-11 整栈砍除 recall**（线上版本 `7a42a719`，2026-12-11 23:09 部署）：删除 `recall_*` 四个 MCP 工具、`workflow_template_manage`、`private_note_manage`、RecallDO 存储（文档/卡片/workflow 模板/private notes/evolution 数据销毁）、`/v1/recall*` 等路由与 Recall/Workflow/Evolution 网页三页；`agentdock_context.shared.rules` 现为空。此举与同日 agentdock 侧「remove vector search」互为镜像：记忆索引不再走 Nexus 中心化存储。
