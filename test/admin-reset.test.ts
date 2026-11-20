import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://workers.example.com"; // 非 loopback，模拟线上
const BOOTSTRAP = "bootstrap-reset-token-xyz";
const INIT_PASSWORD = "reset-initial-123";
const NEW_PASSWORD = "reset-new-pass-456";
const WRONG_PASSWORD = "reset-weak";
const USERNAME = "resetadmin";

function ctx(): ExecutionContext { return {} as ExecutionContext; }
function cookieFrom(r: Response): string { return (r.headers.get("Set-Cookie") ?? "").split(";")[0]; }

/** Bootstrap 保护的密码重置闭环：初始化 → 登录 → 重置 → 旧会话失效 + 新密码可用。 */
it("bootstrap 重置管理员密码：鉴权、改密与会话撤销", async () => {
  const testEnv = env as any;
  const doName = "admin-reset-" + Math.random().toString(36).slice(2, 8);
  testEnv.CONTROL_DO_NAME = doName;
  testEnv.NEXUS_ADMIN_BOOTSTRAP = BOOTSTRAP;

  try {
    const initRes = await worker.fetch(new Request(BASE + "/v1/admin/init", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${BOOTSTRAP}` },
      body: JSON.stringify({ username: USERNAME, password: INIT_PASSWORD }),
    }), env, ctx());
    expect(initRes.status).toBe(200);

    // 先登录，持有旧密码下的有效会话。
    const oldLogin = await worker.fetch(new Request(BASE + "/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: INIT_PASSWORD }),
    }), env, ctx());
    expect(oldLogin.status).toBe(200);
    const oldCookie = cookieFrom(oldLogin);
    const oldSession = await worker.fetch(new Request(BASE + "/v1/auth/session", { headers: { Cookie: oldCookie } }), env, ctx());
    expect(oldSession.status).toBe(200);

    const reset = (auth?: string, password = NEW_PASSWORD) => new Request(BASE + "/v1/admin/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify({ username: USERNAME, password }),
    });

    // 无 token / 错 token → 404（不暴露端点）。
    expect((await worker.fetch(reset(), env, ctx())).status).toBe(404);
    expect((await worker.fetch(reset("wrong"), env, ctx())).status).toBe(404);

    // 正确 bootstrap → 200 + user_id。
    const okRes = await worker.fetch(reset(BOOTSTRAP), env, ctx());
    expect(okRes.status).toBe(200);
    const body = await okRes.json() as { ok: boolean; user_id: string };
    expect(body.ok).toBe(true);
    expect(body.user_id).toBeTruthy();

    // 原会话失效。
    const afterReset = await worker.fetch(new Request(BASE + "/v1/auth/session", { headers: { Cookie: oldCookie } }), env, ctx());
    expect(afterReset.status).toBe(401);

    // 新密码登录成功；旧密码登录失败（放最后，避免失败尝试触发登录限流）。
    const newLogin = await worker.fetch(new Request(BASE + "/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: NEW_PASSWORD }),
    }), env, ctx());
    expect(newLogin.status).toBe(200);
    expect(cookieFrom(newLogin)).toContain("nexus_session=");

    // 不存在的用户 → 404。
    const missing = await worker.fetch(new Request(BASE + "/v1/admin/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${BOOTSTRAP}` },
      body: JSON.stringify({ username: "no_such_user", password: NEW_PASSWORD }),
    }), env, ctx());
    expect(missing.status).toBe(404);

    // 弱口令 → 400。
    const weak = await worker.fetch(reset(BOOTSTRAP, WRONG_PASSWORD), env, ctx());
    expect(weak.status).toBe(400);

    // 旧密码登录失败（最后验证，避免失败尝试触发登录限流影响前面的断言）。
    const oldLoginAgain = await worker.fetch(new Request(BASE + "/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USERNAME, password: INIT_PASSWORD }),
    }), env, ctx());
    expect(oldLoginAgain.status).toBe(401);
  } finally {
    delete testEnv.CONTROL_DO_NAME;
    delete testEnv.NEXUS_ADMIN_BOOTSTRAP;
  }
});
