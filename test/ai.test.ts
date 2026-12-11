import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext { return {} as ExecutionContext; }
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}
let cookie = "", csrf = "";

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  cookie = cookieFrom(await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }));
  csrf = ((await (await call("/v1/auth/csrf", { headers: { Cookie: cookie } })).json()) as { csrf_token: string }).csrf_token;
});
function hdrs(): Record<string, string> {
  return { Cookie: cookie, "X-CSRF-Token": csrf, Origin: BASE, "Content-Type": "application/json" };
}

it("AI settings GET returns safe defaults without secrets", async () => {
  const res = await call("/v1/settings/ai", { headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body).not.toHaveProperty("embedding");
  expect(body.stage3.enabled).toBe(false);
  expect(body.stage3.has_key).toBe(false);
  expect(body.stage3).not.toHaveProperty("key_ciphertext");
});

it("AI settings PUT encrypts key and never echoes ciphertext", async () => {
  const res = await call("/v1/settings/ai", {
    method: "PUT", headers: hdrs(),
    body: JSON.stringify({ stage3: { enabled: true, model: "gpt-test", api_key: { action: "replace", value: "sk-secret-key-12345" } } }),
  });
  expect(res.status).toBe(200);
  const get = await (await call("/v1/settings/ai", { headers: { Cookie: cookie } })).json() as any;
  expect(get).not.toHaveProperty("embedding");
  expect(get.stage3.enabled).toBe(true);
  expect(get.stage3.has_key).toBe(true);
  expect(JSON.stringify(get)).not.toContain("sk-secret-key-12345");
  expect(JSON.stringify(get)).not.toContain("key_ciphertext");
});

it("Stage3 connection test reports unconfigured model without failing the request", async () => {
  const res = await call("/v1/settings/ai/test/stage3", { method: "POST", headers: hdrs(), body: "{}" });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.target).toBe("stage3");
  expect(body.ok).toBe(false);
  expect(typeof body.message).toBe("string");
});

it("AI settings require full admin session", async () => {
  const res = await call("/v1/settings/ai");
  expect(res.status).toBe(401);
});
