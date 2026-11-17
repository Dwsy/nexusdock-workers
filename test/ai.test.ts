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
  expect(body.embedding.enabled).toBe(false);
  expect(body.embedding.has_key).toBe(false);
  expect(body.embedding).not.toHaveProperty("key_ciphertext");
});

it("AI settings PUT encrypts key and never echoes ciphertext", async () => {
  const res = await call("/v1/settings/ai", {
    method: "PUT", headers: hdrs(),
    body: JSON.stringify({ embedding: { enabled: true, model: "text-embedding-3-small", api_key: { action: "replace", value: "sk-secret-key-12345" } } }),
  });
  expect(res.status).toBe(200);
  const get = await (await call("/v1/settings/ai", { headers: { Cookie: cookie } })).json() as any;
  expect(get.embedding.enabled).toBe(true);
  expect(get.embedding.has_key).toBe(true);
  expect(JSON.stringify(get)).not.toContain("sk-secret-key-12345");
  expect(JSON.stringify(get)).not.toContain("key_ciphertext");
});

it("embedding status reports external mode when configured", async () => {
  const res = await call("/v1/embeddings/status", { headers: { Cookie: cookie } });
  const body = await res.json() as any;
  expect(body.enabled).toBe(true);
  expect(body.model).toBe("text-embedding-3-small");
});

it("semantic search degrades gracefully with local fallback", async () => {
  // Seed a recall entry.
  await call("/v1/recall", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ path: "recall/docs/inbox/semantic.md", content: "---\ntitle: Kubernetes notes\n---\ncontainer orchestration kubernetes pods", overwrite: true, confirmed: true }),
  });
  // Disable external endpoint so it uses local fallback (no network in tests).
  await call("/v1/settings/ai", {
    method: "PUT", headers: hdrs(),
    body: JSON.stringify({ embedding: { endpoint: "" } }),
  });
  const res = await call("/v1/recall/search", {
    method: "POST", headers: hdrs(),
    body: JSON.stringify({ query: "kubernetes pods", semantic: true, max_results: 10 }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.mode).toBe("hybrid-local");
  expect(Array.isArray(body.results)).toBe(true);
});

it("AI settings require full admin session", async () => {
  const res = await call("/v1/settings/ai");
  expect(res.status).toBe(401);
});
