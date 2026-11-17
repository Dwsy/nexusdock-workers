/**
 * 节省模式（Economy mode）——针对 Cloudflare Workers Free 的真实限额优化。
 *
 * 官方 Free 限额（2026-11-13 docs，已联网核实）：
 *   - Durable Objects rows written: 100,000 / 天
 *   - rows read: 5,000,000 / 天
 *   - SQL stored data: 5 GB
 *   - 每次 setAlarm() = 1 row written；DELETE 也算 row written
 *
 * 默认模式下的问题（已用 test/usage.test.ts + 代码路径取证）：
 *   - NodeDO 每条 WS 消息都 setAlarm → 节点心跳 30s = 2880 次写/天/节点
 *   - 每次心跳 touchNode 写 2 行(last_seen + node_online) → 再 5760 行/天/节点
 *   - 合计 ~8640 行/天/节点 → 仅 12 个节点就吃光 10 万额度
 *
 * 节省模式策略：
 *   - alarm 兜底窗口：不按消息条数节流，而是固定每 WINDOW 检查一次
 *     （见 D14：按条数节流会在心跳 30s/条时让 60s 兜底 alarm 误杀健康连接）
 *   - 心跳落库节流：last_seen 每 TOUCH_INTERVAL_MS 才写一次，其余只回 ack
 *   - 可选关闭审计写入
 */

export interface EconomyConfig {
  enabled: boolean;
  /** alarm 兜底检查窗口 ms（0=每条消息都刷新 alarm，即默认行为） */
  alarmWindowMs: number;
  /** 心跳 last_seen 落库最小间隔 ms（0=每次都写，即默认行为） */
  touchIntervalMs: number;
  /** 是否写审计事件 */
  auditEnabled: boolean;
}

export const DEFAULT_ECONOMY: EconomyConfig = {
  enabled: false,
  alarmWindowMs: 0,
  touchIntervalMs: 0,
  auditEnabled: true,
};

/** 节省模式的推荐参数：alarm 每 5 分钟检查一次，心跳落库每 5 分钟一次。 */
export const ECONOMY_PRESET: EconomyConfig = {
  enabled: true,
  alarmWindowMs: 5 * 60_000,
  touchIntervalMs: 5 * 60_000,
  auditEnabled: false,
};

export function economyFromEnv(env: Record<string, unknown>): EconomyConfig {
  if (String((env as any).ECONOMY_MODE ?? "off").toLowerCase() !== "on") return DEFAULT_ECONOMY;
  const num = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: true,
    alarmWindowMs: num((env as any).ECONOMY_ALARM_WINDOW_MS, ECONOMY_PRESET.alarmWindowMs),
    touchIntervalMs: num((env as any).ECONOMY_TOUCH_MS, ECONOMY_PRESET.touchIntervalMs),
    auditEnabled: String((env as any).ECONOMY_AUDIT ?? "off").toLowerCase() === "on",
  };
}

/** 估算给定配置下每个节点的每日 rows written（用于 /v1/system/usage 展示）。 */
export function estimateDailyWritesPerNode(cfg: EconomyConfig, heartbeatMs = 30_000): {
  alarmWrites: number;
  touchWrites: number;
  total: number;
  maxNodesWithinFreeQuota: number;
} {
  const dayMs = 24 * 3600_000;
  const heartbeatsPerDay = Math.floor(dayMs / heartbeatMs); // 2880
  const alarmWrites = cfg.alarmWindowMs <= 0
    ? heartbeatsPerDay
    : Math.ceil(dayMs / cfg.alarmWindowMs);
  const touchWrites = cfg.touchIntervalMs <= 0
    ? heartbeatsPerDay * 2 // last_seen + node_online
    : Math.ceil(dayMs / cfg.touchIntervalMs) * 2;
  const total = alarmWrites + touchWrites;
  return {
    alarmWrites,
    touchWrites,
    total,
    maxNodesWithinFreeQuota: Math.floor(100_000 / Math.max(total, 1)),
  };
}
