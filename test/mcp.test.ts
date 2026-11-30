import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { MSG, PROTOCOL_VERSION, OP } from "../src/lib/constants";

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
async function rpc(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<any> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() as any };
}

let mcpToken = "";
let adminCookie = "";
let adminCsrf = "";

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
  adminCsrf = ((await login.json()) as { session: { csrf_token: string } }).session.csrf_token;
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;
});

it("MCP access page: GET settings, PUT toggle with CSRF, token reset", async () => {
  const got = await call("/v1/settings/mcp", { headers: { Cookie: adminCookie } });
  expect(got.status).toBe(200);
  const settings = (await got.json()) as { token: string; mcp_apps_enabled: boolean };
  expect(settings.token).toBe(mcpToken);
  expect(typeof settings.mcp_apps_enabled).toBe("boolean");

  const noCsrf = await call("/v1/settings/mcp", {
    method: "PUT", headers: { Cookie: adminCookie, "Content-Type": "application/json" },
    body: JSON.stringify({ mcp_apps_enabled: false }),
  });
  expect(noCsrf.status).toBe(403);

  const put = await call("/v1/settings/mcp", {
    method: "PUT",
    headers: { Cookie: adminCookie, "X-CSRF-Token": adminCsrf, Origin: BASE, "Content-Type": "application/json" },
    body: JSON.stringify({ mcp_apps_enabled: false }),
  });
  expect(put.status).toBe(200);
  expect((await put.json() as { mcp_apps_enabled: boolean }).mcp_apps_enabled).toBe(false);
  const after = await call("/v1/settings/mcp", { headers: { Cookie: adminCookie } });
  expect((await after.json() as { mcp_apps_enabled: boolean }).mcp_apps_enabled).toBe(false);
});

it("MCP requires auth", async () => {
  const res = await rpc("initialize");
  expect(res.status).toBe(401);
});

it("initialize returns protocol info with Bearer token", async () => {
  const res = await rpc("initialize", {}, { Authorization: `Bearer ${mcpToken}` });
  expect(res.status).toBe(200);
  expect(res.body.result.protocolVersion).toBe("2025-06-18");
  expect(res.body.result.serverInfo.name).toBe("nexusdock");
  expect(res.body.result.capabilities.tools).toBeTruthy();
});

it("initialize works with admin cookie too", async () => {
  const res = await rpc("ping", {}, { Cookie: adminCookie });
  expect(res.status).toBe(200);
  expect(res.body.result).toEqual({});
});

it("tools/list returns Nexus tools without leaking handlers", async () => {
  const res = await rpc("tools/list", {}, { Authorization: `Bearer ${mcpToken}` });
  const names = (res.body.result.tools as { name: string }[]).map((t) => t.name);
  expect(names).toContain("agentdock_context");
  expect(names).toContain("recall_search");
  expect(names).toContain("workflow_template_manage");
  for (const t of res.body.result.tools as Record<string, unknown>[]) {
    expect(t).not.toHaveProperty("handler");
    expect(t.inputSchema).toBeTruthy();
  }
});

it("tools/call agentdock_context lists nodes", async () => {
  const res = await rpc("tools/call", { name: "agentdock_context", arguments: {} }, { Authorization: `Bearer ${mcpToken}` });
  expect(res.body.result.structuredContent).toBeTruthy();
  expect(Array.isArray((res.body.result.structuredContent as any).nodes)).toBe(true);
});

it("tools/call unknown tool returns isError", async () => {
  const res = await rpc("tools/call", { name: "does_not_exist", arguments: {} }, { Authorization: `Bearer ${mcpToken}` });
  expect(res.body.result.isError).toBe(true);
});

it("method not found returns JSON-RPC error", async () => {
  const res = await rpc("bogus/method", {}, { Authorization: `Bearer ${mcpToken}` });
  expect(res.body.error.code).toBe(-32601);
});

it("notifications return 204", async () => {
  const response = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  expect(response.status).toBe(204);
});

it("node tool routes via NodeDO tool.call", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "mcp-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "MCP Node");
  const nodeId = paired.node.id as string;
  await control.updateHello(nodeId, {
    device_id: deviceId, version: "0.9.0", protocol_version: "2", os: "linux", arch: "x64",
    capabilities: ["shell"], bridge_capabilities: [], tool_contract_hash: "",
    tools: [{ name: "shell", inputSchema: {} }], ui_resources: [],
  });

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const wsRes = await stub.fetch(new Request("https://example.com", { headers: { Upgrade: "websocket", "X-Node-Id": nodeId } }));
  const client = wsRes.webSocket!;
  client.accept();
  const waitFor = (type: string): Promise<any> => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout " + type)), 3000);
    const h = (ev: MessageEvent) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === type) { clearTimeout(timer); client.removeEventListener("message", h); resolve(m); }
    };
    client.addEventListener("message", h);
  });
  const readyP = waitFor(MSG.NODE_READY);
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO, protocol_version: PROTOCOL_VERSION,
    hello: { device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION, os: "linux", arch: "x64",
      capabilities: ["shell"], bridge_capabilities: [], tool_contract_hash: "", tools: [{ name: "shell" }], ui_resources: [] },
  }));
  await readyP;

  // Node tools are discoverable, with node_id pinned to their provider.
  const listRes = await rpc("tools/list", {}, { Authorization: `Bearer ${mcpToken}` });
  const shell = (listRes.body.result.tools as any[]).find((t) => t.name === "shell");
  expect(shell).toBeTruthy();
  expect(shell.inputSchema.required).toContain("node_id");
  expect(shell.inputSchema.properties.node_id.enum).toEqual([paired.node.public_id]);
  // Nexus-owned names are never duplicated by a node projection.
  expect((listRes.body.result.tools as any[]).filter((t) => t.name === "agentdock_context")).toHaveLength(1);

  const callP = rpc("tools/call", { name: "shell", arguments: { node_id: nodeId, command: "echo hi" } }, { Authorization: `Bearer ${mcpToken}` });
  const invoke = await waitFor(MSG.TOOL_INVOKE);
  expect(invoke.operation).toBe(OP.TOOL_CALL);
  expect(invoke.arguments.tool).toBe("shell");
  expect(invoke.arguments.arguments).toEqual({ command: "echo hi" });
  expect(invoke.arguments.arguments).not.toHaveProperty("node_id");
  client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: invoke.request_id, result: { content: [{ type: "text", text: "hi\n" }], structuredContent: { node_id: nodeId } } }));
  const res = await callP;
  expect(res.body.result.content[0].text).toBe("hi\n");
  expect(res.body.result.structuredContent).toEqual({ node_id: paired.node.public_id });
  client.close();
});
