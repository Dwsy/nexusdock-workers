# Workers 资源消耗评估 + 节省模式

## 一、官方限额（取证：Cloudflare 官方文档，dateModified 2026-11-13）

来源：`https://developers.cloudflare.com/durable-objects/platform/pricing/`（用 `curl …/index.md` 取纯文本正文核对）。

| 维度 | Workers Free | 说明 |
|---|---|---|
| DO Requests | 100,000 / 天 | 含 HTTP 请求、RPC 会话、WS 消息、alarm 调用 |
| Duration | 13,000 GB-s / 天 | Hibernation 状态不计费 |
| **Rows written** | **100,000 / 天** | **每次 `setAlarm()`=1 行；DELETE 也算写入** |
| Rows read | 5,000,000 / 天 | |
| SQL stored data | 5 GB | 2026-01 起计费 |

## 二、当前代码的实际消耗点（取证：源码路径统计 + 本地 DO 实测）

代码写入点统计：`ControlDO` 50 处 INSERT/UPDATE/DELETE，`RecallDO` 10 处，`storage.*` 调用 23 处。

**最大的持续消耗是节点心跳**（不是存取量）：

客户端 `heartbeat_ms=30000`，即每节点每天 2880 次心跳。默认模式下每条心跳触发：
1. `NodeDO.resetAlarm()` → `setAlarm()` = **1 row written**（官方文档明确）
2. `ControlDO.touchNode()` → 2 条 UPDATE（`agentdock_devices.last_seen_at` + `node_online.last_heartbeat_at`）= **2 rows written**

合计 **8640 rows written / 天 / 节点**。

估算（`src/lib/economy.ts` 的 `estimateDailyWritesPerNode`，被 `test/economy.test.ts` 断言锁死）：

| 模式 | alarm 写/天/节点 | touch 写/天/节点 | 合计 | 10 万额度可支撑节点数 |
|---|---|---|---|---|
| 默认（每消息刷 alarm + 每心跳落库） | 2880 | 5760 | **8640** | **11** |
| 节省模式（alarm 5分钟窗口 + touch 每5分钟） | 288 | 576 | **864** | **115** |

**结论：默认模式下仅 11 个常驻节点就会吃光 Free 的 rows written 额度；节省模式降 90%，可支撑约 115 个节点。** 这是一次性登录/配对操作之外的主要持续开销。

**存储量实测**（`test/usage.test.ts`，真实 DO SQLite 灌数据测量）：1KB Recall 记录实测 1072 字节/条（含 frontmatter+path，膨胀约 5%）。5GB 额度下约可存 500 万条 1KB 记录——存储不是瓶颈，**rows written 才是**。

## 三、节省模式实现

开关：`wrangler.toml [vars]`（默认已开启）
```toml
ECONOMY_MODE = "on"       # 总开关
ECONOMY_ALARM_WINDOW_MS = "300000"  # alarm 兜底每 5 分钟检查一次（不按消息条数）
ECONOMY_TOUCH_MS = "300000" # 心跳 last_seen 每 5 分钟才落库一次
ECONOMY_AUDIT = "off"       # 关闭审计写入
```

实现位置：
- `src/lib/economy.ts`：配置解析 + 用量估算（`economyFromEnv` / `estimateDailyWritesPerNode`）
- `src/do/NodeDO.ts`：`markSeen()`（每条消息只更新 attachment 的 lastSeenAt，不写 alarm）、`maybeTouch()`（时间节流）
- `src/do/ControlDO.ts`：`audit()` 在节省模式下跳过 INSERT；`usageReport()` 暴露实时配置与估算
- 路由：`GET /v1/system/usage`（admin）返回当前配置 + 官方限额 + 每节点估算

保活正确性（D14）：alarm 只作兜底。到点后比较每个连接的 `lastSeenAt`，只关闭超过 `READ_TIMEOUT_MS(60s)` 未收到任何帧的 socket；健康连接（心跳 30s/条）保留并续一个窗口。**注意**：不再按"每 N 条消息"节流——那会让 60s 兜底 alarm 在心跳场景下误杀健康连接。离线判定延迟从 60s 放宽到最多一个窗口（5 分钟），`node_online.last_heartbeat_at` 仍可用于判断新鲜度。

## 四、还能进一步省的地方（按需）

1. `ECONOMY_ALARM_WINDOW_MS` 调到 600000 → alarm 写降到 144/天/节点（离线判定延迟最多 10 分钟，需权衡）。
2. Recall 写入若频繁，可对同 path 的连续写做合并（当前每次写 = 1 row）。
3. 若节点数真要上百，考虑按 nodeID 分布到多个 DO 已天然做到（每节点一个 NodeDO），瓶颈是 ControlDO 的集中 touch 写——可把 last_seen 移到各 NodeDO 自己的存储，进一步去中心化。

## 五、验证

```bash
npx vitest run test/economy.test.ts test/usage.test.ts
npm run verify:phases   # 9/9 阶段仍全绿（节省模式是叠加优化，不破坏原功能）
```

`test/economy.test.ts`（4）：默认/节省估算数字、env 解析、usage 端点。
`test/usage.test.ts`（1）：真实 DO 灌 100 条 1KB 记录测得 1072 字节/条。
