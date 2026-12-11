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

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() as any };
}

interface TraceItemBody {
  at: string;
  trace_id: string;
  tool: string;
  node_id: string;
  node_name?: string;
  client?: string;
  status: string;
  duration_ms?: number;
  message?: string;
}

interface TracesBody {
  ok: boolean;
  items: TraceItemBody[];
  note?: string;
}

it("GET /v1/system/traces requires an admin session (401 when unauthenticated)", async () => {
  expect((await call("/v1/system/traces")).status).toBe(401);
});

it("GET /v1/system/traces with MCP bearer token is not enough (admin session only)", async () => {
  const res = await call("/v1/system/traces", {
    headers: { Authorization: `Bearer ${mcpToken}` },
  });
  expect(res.status).toBe(401);
});

it("GET /v1/system/traces returns 200 with items array and note for admin", async () => {
  const res = await call("/v1/system/traces?limit=5", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  const body = (await res.json()) as TracesBody;
  expect(body.ok).toBe(true);
  expect(Array.isArray(body.items)).toBe(true);
  expect(body.note).toMatch(/bounded ring/);
  for (const item of body.items) {
    expect(typeof item.at).toBe("string");
    expect(typeof item.trace_id).toBe("string");
    expect(typeof item.tool).toBe("string");
    expect(["success", "error"]).toContain(item.status);
  }
});

it("recordTrace writes a success row readable via tracesReport (tool/status/trace_id/duration)", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
  const before = (await (await call("/v1/system/traces?limit=200", { headers: { Cookie: adminCookie } })).json()) as TracesBody;

  // economy 开 + audit 开 → 写（与 audit() 同一开关）。
  await control.recordTrace({
    traceparent,
    tool: "record_trace_probe",
    nodeId: "trace-n-1",
    nodeName: "Trace Probe Node",
    client: "traces-test-client/1.0",
    status: "success",
    durationMs: 42,
    message: "",
    economyOverride: { enabled: true, alarmWindowMs: 0, touchIntervalMs: 0, auditEnabled: true },
  });

  const after = (await (await call("/v1/system/traces?limit=200", { headers: { Cookie: adminCookie } })).json()) as TracesBody;
  expect(after.items.length).toBeGreaterThan(before.items.length);
  const recorded = after.items.find((i) => i.tool === "record_trace_probe");
  expect(recorded).toBeTruthy();
  expect(recorded!.status).toBe("success");
  expect(recorded!.trace_id).toBe("01234567");
  expect(recorded!.node_id).toBe("trace-n-1");
  expect(recorded!.node_name).toBe("Trace Probe Node");
  expect(recorded!.client).toContain("traces-test-client");
  expect(recorded!.duration_ms).toBe(42);
  // Newest first.
  expect(Date.parse(after.items[0].at)).toBeGreaterThanOrEqual(Date.parse(before.items[0]?.at ?? "1970-01-01T00:00:00.000Z"));
});

it("recordTrace records an error row with message", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  await control.recordTrace({
    traceparent: "",
    tool: "record_trace_error_probe",
    status: "error",
    durationMs: 7,
    message: "boom: probe failure",
    economyOverride: { enabled: true, alarmWindowMs: 0, touchIntervalMs: 0, auditEnabled: true },
  });
  const after = (await (await call("/v1/system/traces?limit=200", { headers: { Cookie: adminCookie } })).json()) as TracesBody;
  const recorded = after.items.find((i) => i.tool === "record_trace_error_probe");
  expect(recorded).toBeTruthy();
  expect(recorded!.status).toBe("error");
  expect(recorded!.message).toContain("boom");
  expect(recorded!.trace_id).toBe("");
});

it("recordTrace is skipped when economy is on and audit is off (test env default)", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const before = (await (await call("/v1/system/traces?limit=200", { headers: { Cookie: adminCookie } })).json()) as TracesBody;
  // 不传 economyOverride → 用 wrangler.toml 的 ECONOMY_MODE=on/ECONOMY_AUDIT=off。
  await control.recordTrace({
    traceparent: "",
    tool: "economy_skipped_probe",
    status: "success",
    durationMs: 1,
  });
  const after = (await (await call("/v1/system/traces?limit=200", { headers: { Cookie: adminCookie } })).json()) as TracesBody;
  expect(after.items.find((i) => i.tool === "economy_skipped_probe")).toBeUndefined();
  expect(after.items.length).toBe(before.items.length);
});

it("a real tools/call still succeeds when economy skips the trace write", async () => {
  const res = await rpc("tools/call", { name: "agentdock_context", arguments: {} }, {
    Authorization: `Bearer ${mcpToken}`,
    traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
    "User-Agent": "traces-test-client/1.0",
  });
  expect(res.status).toBe(200);
  expect(res.body.result).toBeTruthy();
  expect(res.body.result.structuredContent.nodes).toBeTruthy();
});
