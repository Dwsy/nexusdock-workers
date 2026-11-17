# NexusDock Workers 重写 · 完整决策日志

按时间顺序记录所有关键技术决策。15 条决策，每条格式：背景 → 选项 → 选择 → 依据/取证 → 代价。这是"为什么这么写"的权威来源；"写了什么"见 IMPLEMENTATION.md，"进度"见 PROGRESS.md。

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

- **背景**：原版用 `modelcontextprotocol/go-sdk` 的 Streamable HTTP。
- **选择**：手写轻量 MCP JSON-RPC（initialize/ping/tools/list/call/resources），Stateless + JSON 响应。
- **依据**：Workers 上引完整 SDK 体积/复杂度不划算；MCP 核心方法就这几个，手写可控且覆盖率足够（9 个 MCP 测试）。
- **代价**：不覆盖 MCP 全部边缘特性（如完整 SSE 流、采样），够用即可。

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

## 决策原则总结

1. **取证优先**：限额、字节数、平台限制都联网/实测拿硬数字，不凭记忆（D9/D6/D12）。
2. **协议逐字对齐**：协议版本/消息类型/TTL/超时严格照 agentdock-protocol v0.9.0，保证真节点能连。
3. **本地过≠线上过**：平台运行时差异必须线上实测（D6/D12 两次踩坑）。
4. **够用即止**：MCP 手写、R2 不做、Stage3 不实现——把精力放在能跑通的核心链路。
5. **渐进可证**：每阶段可独立运行验证，决策与代码、测试一一对应。
