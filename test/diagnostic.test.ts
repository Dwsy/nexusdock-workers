import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

/** Capture waitUntil promises so fire-and-forget writes can be awaited. */
const background: Promise<unknown>[] = [];
function ctx(): ExecutionContext {
  return { waitUntil: (p: Promise<unknown>) => { background.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
}
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}

let adminCookie = "";
let mcpToken = "";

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
  adminCookie = cookieFrom(login);
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;
});

/**
 * Seed N trace rows (economy audit on, so recordTrace writes) and a node with
 * an explicit version, so report shape / clamping / redaction can be asserted.
 */
async function seedTraces(count: number): Promise<void> {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  for (let i = 0; i < count; i += 1) {
    await control.recordTrace({
      traceparent: "",
      tool: `diagnostic_seed_${i}`,
      client: "diagnostic-secret-ua/1.0",
      status: "success",
      durationMs: 1,
      message: "x".repeat(300),
      economyOverride: { enabled: true, alarmWindowMs: 0, touchIntervalMs: 0, auditEnabled: true },
    });
  }
}

it("GET /v1/system/diagnostic requires an admin session (401 when unauthenticated)", async () => {
  expect((await call("/v1/system/diagnostic")).status).toBe(401);
});

it("GET /v1/system/diagnostic with MCP bearer token is not enough (admin session only)", async () => {
  const res = await call("/v1/system/diagnostic", {
    headers: { Authorization: `Bearer ${mcpToken}` },
  });
  expect(res.status).toBe(401);
});

it("GET /v1/system/diagnostic returns the full bundle with the required sections", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));

  // Pair a node and stamp a version onto it, so the node projection (and the
  // B4 version source) can be asserted end-to-end. B4 stays frontend-only:
  // this is the diagnostic bundle's node row, not a new node-list field.
  const deviceId = "diag-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Diag Node");
  await control.execute(
    "UPDATE agentdock_devices SET version = '9.9.9-diag' WHERE id = ?",
    paired.node.id,
  );
  await seedTraces(3);

  const res = await call("/v1/system/diagnostic?limit=3", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as any;

  expect(body.ok).toBe(true);
  expect(typeof body.generated_at).toBe("string");
  expect(body.system).toBeTruthy();
  expect(body.system.service).toBe("nexusdock");
  expect(typeof body.system.version).toBe("string");
  expect(body.system.schema_version).toBe(7);

  expect(body.ops).toBeTruthy();
  expect(body.ops.nodes).toBeTruthy();
  expect(Array.isArray(body.ops.recent_errors)).toBe(true);

  expect(body.usage).toBeTruthy();
  expect(body.usage.economy).toBeTruthy();

  expect(Array.isArray(body.traces.items)).toBe(true);
  expect(body.traces.items.length).toBeLessThanOrEqual(3);
  expect(body.traces.items.length).toBeGreaterThan(0);

  expect(body.tool_policy_summary).toBeTruthy();
  expect(typeof body.tool_policy_summary.active_profile).toBe("string");
  expect(typeof body.tool_policy_summary.enabled).toBe("number");
  expect(typeof body.tool_policy_summary.disabled).toBe("number");
  expect(body.tool_policy_summary.enabled + body.tool_policy_summary.disabled)
    .toBe(body.tool_policy_summary.total_tools);

  expect(Array.isArray(body.nodes)).toBe(true);
  const diagNode = body.nodes.find((n: any) => n.name === "Diag Node");
  expect(diagNode).toBeTruthy();
  expect(diagNode.version).toBe("9.9.9-diag");
  expect(typeof diagNode.online).toBe("boolean");
  expect(typeof diagNode.capabilities_count).toBe("number");
  expect("last_seen" in diagNode).toBe(true);

  expect(body.economy).toBeTruthy();
  expect(typeof body.economy.enabled).toBe("boolean");
});

it("GET /v1/system/diagnostic clamps traces limit to 1-50 and falls back to the default", async () => {
  await seedTraces(60);

  const huge = (await (await call("/v1/system/diagnostic?limit=9999", { headers: { Cookie: adminCookie } })).json()) as any;
  expect(huge.traces.items.length).toBeLessThanOrEqual(50);
  expect(huge.traces.items.length).toBeGreaterThan(0);

  const zero = (await (await call("/v1/system/diagnostic?limit=0", { headers: { Cookie: adminCookie } })).json()) as any;
  expect(zero.traces.items.length).toBeLessThanOrEqual(20);

  const garbage = (await (await call("/v1/system/diagnostic?limit=abc", { headers: { Cookie: adminCookie } })).json()) as any;
  expect(garbage.traces.items.length).toBeLessThanOrEqual(20);

  // Ops messages are truncated to 200 chars in the bundle.
  for (const err of huge.ops.recent_errors ?? []) {
    expect(String(err.message ?? "").length).toBeLessThanOrEqual(200);
  }
});

it("diagnostic bundle is redacted: no secret column names or values (allow-list asserted)", async () => {
  const res = await call("/v1/system/diagnostic?limit=5", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  const text = await res.text();

  // Forbidden key names anywhere in the payload. This list mirrors the
  // sensitive columns in src/lib/schema.ts that diagnosticReport must never
  // select: password_hash (users), token_hash (user_sessions / auth_tokens),
  // access_token_hash / refresh_token_hash (oauth_grants), code_hash
  // (agentdock_pairing_codes), tool_contract_hash (agentdock_devices),
  // master_secret + mcp token ciphertext (app_meta), stage3 api key
  // ciphertext (runtime_ai_setting_secrets).
  const forbiddenKeys = [
    "password_hash",
    "password_algorithm",
    "token_hash",
    "access_token_hash",
    "refresh_token_hash",
    "code_hash",
    "tool_contract_hash",
    "master_secret",
    "mcp_access_token",
    "csrf_token",
    "ciphertext",
    "capabilities_json",
    "descriptors_json",
    "device_id",
  ];
  for (const key of forbiddenKeys) {
    expect(text.includes(key), `diagnostic bundle must not contain "${key}"`).toBe(false);
  }

  // The seeded User-Agent (trace client) must be dropped from the bundle.
  expect(text.includes("diagnostic-secret-ua")).toBe(false);
  // The live MCP token value must never appear.
  expect(mcpToken.length).toBeGreaterThan(0);
  expect(text.includes(mcpToken)).toBe(false);

  // Node rows expose only the safe projection.
  const body = JSON.parse(text) as any;
  for (const node of body.nodes ?? []) {
    expect(Object.keys(node).sort()).toEqual(
      ["capabilities_count", "last_seen", "name", "online", "version"],
    );
  }
  // Trace rows must not carry the raw client string.
  for (const item of body.traces.items ?? []) {
    expect("client" in item).toBe(false);
  }
});
