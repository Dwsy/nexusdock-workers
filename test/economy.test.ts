import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import {
  DEFAULT_ECONOMY,
  ECONOMY_PRESET,
  economyFromEnv,
  estimateDailyWritesPerNode,
} from "../src/lib/economy";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";
function ctx(): ExecutionContext { return {} as ExecutionContext; }
function cookieFrom(r: Response): string { return (r.headers.get("Set-Cookie") ?? "").split(";")[0]; }

it("默认模式：每节点每日写入估算 ≈ 8640 行，仅 11 节点耗尽 Free 额度", () => {
  const est = estimateDailyWritesPerNode(DEFAULT_ECONOMY);
  console.log("ECONOMY_DEFAULT", JSON.stringify(est));
  expect(est.alarmWrites).toBe(2880);          // 30s 心跳 × 2880/天，每条 setAlarm
  expect(est.touchWrites).toBe(5760);          // 每条心跳 2 行(last_seen+node_online)
  expect(est.total).toBe(8640);
  expect(est.maxNodesWithinFreeQuota).toBeLessThanOrEqual(12);
});

it("节省模式：每节点每日写入降到 864 行（降 90%），可支撑 115 节点", () => {
  const est = estimateDailyWritesPerNode(ECONOMY_PRESET);
  console.log("ECONOMY_ON", JSON.stringify(est));
  expect(est.alarmWrites).toBe(288);           // 24h / 5min 窗口
  expect(est.touchWrites).toBe(576);           // 288 次 × 2 行（每5分钟）
  expect(est.total).toBe(864);
  // 相比默认节省 90%
  const def = estimateDailyWritesPerNode(DEFAULT_ECONOMY).total;
  expect(est.total / def).toBeLessThan(0.15);
});

it("economyFromEnv 正确读取 env 开关", () => {
  expect(economyFromEnv({}).enabled).toBe(false);
  expect(economyFromEnv({ ECONOMY_MODE: "on" }).enabled).toBe(true);
  const cfg = economyFromEnv({ ECONOMY_MODE: "on", ECONOMY_ALARM_WINDOW_MS: "120000", ECONOMY_TOUCH_MS: "600000", ECONOMY_AUDIT: "on" });
  expect(cfg.alarmWindowMs).toBe(120000);
  expect(cfg.touchIntervalMs).toBe(600000);
  expect(cfg.auditEnabled).toBe(true);
  // 非法值回退默认
  expect(economyFromEnv({ ECONOMY_MODE: "on", ECONOMY_ALARM_WINDOW_MS: "abc" }).alarmWindowMs).toBe(300000);
});

it("usage 端点返回真实配置（受 admin 保护）", async () => {
  const unauth = await worker.fetch(new Request(BASE + "/v1/system/usage"), env, ctx());
  expect(unauth.status).toBe(401);

  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as any).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  const login = await worker.fetch(new Request(BASE + "/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }), env, ctx());
  const cookie = cookieFrom(login);
  const res = await worker.fetch(new Request(BASE + "/v1/system/usage", { headers: { Cookie: cookie } }), env, ctx());
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.limits.rows_written_per_day).toBe(100000);
  expect(body.per_node_daily.total).toBeGreaterThan(0);
  console.log("ECONOMY_ENDPOINT", JSON.stringify(body.economy));
});
