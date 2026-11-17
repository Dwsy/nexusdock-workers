import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://workers.example.com"; // 非 loopback，模拟线上
const BOOTSTRAP = "bootstrap-test-token-xyz";
const PASSWORD = "bootstrap-pass-123";
function ctx(): ExecutionContext { return {} as ExecutionContext; }
function cookieFrom(r: Response): string { return (r.headers.get("Set-Cookie") ?? "").split(";")[0]; }

/** 完整闭环：空库 → 远端 bootstrap 初始化 → 登录成功。用独立 DO 名隔离。 */
it("远端 bootstrap 初始化闭环：空库→初始化→登录", async () => {
  const testEnv = env as any;
  const doName = "bootstrap-e2e-" + Math.random().toString(36).slice(2, 8);
  testEnv.CONTROL_DO_NAME = doName;
  testEnv.NEXUS_ADMIN_BOOTSTRAP = BOOTSTRAP;

  const statusUrl = BASE + "/v1/auth/status";
  const before = await (await worker.fetch(new Request(statusUrl), env, ctx())).json() as any;
  expect(before.initialized).toBe(false);

  const init = (auth?: string, password = PASSWORD) => new Request(BASE + "/v1/admin/init", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ username: "bootadmin", password }),
  });

  // 无 token / 错 token → 404（不暴露端点）
  expect((await worker.fetch(init(), env, ctx())).status).toBe(404);
  expect((await worker.fetch(init("wrong"), env, ctx())).status).toBe(404);

  // 正确 token → 200，真正落库
  const okRes = await worker.fetch(init(BOOTSTRAP), env, ctx());
  expect(okRes.status).toBe(200);

  // 初始化后状态变 true
  const after = await (await worker.fetch(new Request(statusUrl), env, ctx())).json() as any;
  expect(after.initialized).toBe(true);

  // 用刚设的账号密码登录 → 200 + cookie
  const login = await worker.fetch(new Request(BASE + "/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "bootadmin", password: PASSWORD }),
  }), env, ctx());
  expect(login.status).toBe(200);
  const cookie = cookieFrom(login);
  expect(cookie).toContain("nexus_session=");

  // 带 cookie 能拿到 session
  const session = await worker.fetch(new Request(BASE + "/v1/auth/session", { headers: { Cookie: cookie } }), env, ctx());
  expect(session.status).toBe(200);

  // 再次初始化 → 409
  expect((await worker.fetch(init(BOOTSTRAP), env, ctx())).status).toBe(409);

  delete testEnv.CONTROL_DO_NAME;
  delete testEnv.NEXUS_ADMIN_BOOTSTRAP;
});

it("loopback 初始化不需要 bootstrap（本地开发路径）", async () => {
  const testEnv = env as any;
  testEnv.CONTROL_DO_NAME = "bootstrap-local-" + Math.random().toString(36).slice(2, 8);
  delete testEnv.NEXUS_ADMIN_BOOTSTRAP;
  const res = await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "localadmin", password: "local-pass-12345" }),
  }), env, ctx());
  expect(res.status).toBe(200);
  delete testEnv.CONTROL_DO_NAME;
});
