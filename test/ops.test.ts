import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

/** Capture waitUntil promises so the fire-and-forget error recording can be awaited. */
const background: Promise<unknown>[] = [];
function ctx(): ExecutionContext {
  return { waitUntil: (p: Promise<unknown>) => { background.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
}
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}

let adminCookie = "";

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  const login = await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  adminCookie = (login.headers.get("Set-Cookie") ?? "").split(";")[0];
});

it("ops snapshot requires an admin session", async () => {
  expect((await call("/v1/system/ops")).status).toBe(401);
});

it("ops snapshot reports node counts, estimated writes, and recent errors", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "ops-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Ops Offline Node");

  // A registered-but-offline node is a real 5xx path; the router must record it.
  const failed = await call(`/v1/runtime/nodes/${paired.node.id}/overview`, { headers: { Cookie: adminCookie } });
  expect(failed.status).toBe(503);
  await Promise.all(background.splice(0));

  const res = await call("/v1/system/ops", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  const body = await res.json() as {
    ok: boolean;
    nodes: { total: number; online: number };
    today_estimated_writes: { per_node_daily: number; estimated: number; note: string };
    recent_errors: { request_id: string; path: string; code: string; status: number }[];
  };
  expect(body.ok).toBe(true);
  expect(body.nodes.total).toBeGreaterThan(0);
  expect(body.nodes.online).toBeGreaterThanOrEqual(0);
  expect(body.today_estimated_writes.per_node_daily).toBeGreaterThan(0);
  expect(body.today_estimated_writes.estimated).toBeGreaterThanOrEqual(0);
  expect(body.today_estimated_writes.note).toMatch(/estimate/);

  const recorded = body.recent_errors.find((e) => e.path.endsWith("/overview"));
  expect(recorded).toBeTruthy();
  expect(recorded!.code).toBe("AGENTDOCK_CONNECTION_UNAVAILABLE");
  expect(recorded!.status).toBe(503);
  expect(recorded!.request_id).toMatch(/^req_/);
});
