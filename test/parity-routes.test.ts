import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { MSG, PROTOCOL_VERSION } from "../src/lib/constants";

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

let adminCookie = "";
let csrfToken = "";

function adminHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": csrfToken, Origin: BASE, "Content-Type": "application/json" };
}
function jsonHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": csrfToken, Origin: BASE, "Content-Type": "application/json" };
}

interface ClientHarness {
  nodeId: string;
  publicId: string;
  deviceToken: string;
  client: WebSocket;
  waitFor: (type: string) => Promise<any>;
}

/** Pair a node, open its WebSocket, and complete the handshake. */
async function connectNode(deviceId: string, capabilities: string[]): Promise<ClientHarness> {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Parity Node");
  const nodeId = paired.node.id as string;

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
    hello: {
      device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION, os: "linux", arch: "x64",
      capabilities, bridge_capabilities: ["bridge.runtime.request.v1"], tool_contract_hash: "",
      tools: [], ui_resources: [],
    },
  }));
  await readyP;
  return { nodeId, publicId: paired.node.public_id, deviceToken: paired.device_token, client, waitFor };
}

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
  csrfToken = ((await login.json()) as { session: { csrf_token: string } }).session.csrf_token;
});

it("AI connection test reports an unconfigured Stage3 model without failing the request", async () => {
  const stage3 = await call("/v1/settings/ai/test/stage3", { method: "POST", headers: adminHeaders(), body: "{}" });
  expect(stage3.status).toBe(200);
  const stage3Body = await stage3.json() as any;
  expect(stage3Body.target).toBe("stage3");
  expect(stage3Body.ok).toBe(false);
  expect(typeof stage3Body.message).toBe("string");

  const anonymous = await call("/v1/settings/ai/test/stage3", { method: "POST", body: "{}" });
  expect(anonymous.status).toBe(401);
});

it("MCP OAuth node callback validates parameters and forwards to the node", async () => {
  const node = await connectNode("oauth-device-" + Math.random().toString(36).slice(2, 8), ["runtime.request"]);

  const missingState = await call("/oauth/mcp/nodes/" + node.nodeId + "/callback?code=abc");
  expect(missingState.status).toBe(400);
  expect(((await missingState.json()) as any).error.code).toBe("INVALID_MCP_AUTH_CALLBACK");

  const bothCodeAndError = await call("/oauth/mcp/nodes/" + node.nodeId + "/callback?state=s&code=a&error=denied");
  expect(bothCodeAndError.status).toBe(400);

  const wrongNode = await call("/oauth/mcp/nodes/node_missing/callback?state=s&code=a");
  expect(wrongNode.status).toBe(404);

  const invokeP = node.waitFor(MSG.TOOL_INVOKE);
  const callbackP = call("/oauth/mcp/nodes/" + node.publicId + "/callback?state=state-1&code=code-1&iss=https%3A%2F%2Fid.example");
  const invoke = await invokeP;
  expect(invoke.operation).toBe("runtime.request");
  expect(invoke.arguments.method).toBe("POST");
  expect(invoke.arguments.path).toBe("/internal/runtime/mcp/oauth/callback");
  // The callback route shares the runtime.request assembly, so headers ride along.
  // D23: headers is a snapshot of the client's request — nothing is invented for
  // it, so a client that sent no content-type contributes no content-type.
  expect(invoke.arguments.headers).not.toHaveProperty("content-type");
  expect(invoke.arguments.headers).not.toHaveProperty("cookie");
  expect(invoke.arguments.body).toEqual({
    state: "state-1", code: "code-1", iss: "https://id.example", error: "", error_description: "",
  });

  node.client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: invoke.request_id, result: { ok: true } }));
  const callback = await callbackP;
  expect(callback.status).toBe(200);
  expect(callback.headers.get("Cache-Control")).toBe("no-store");
  expect(await callback.text()).toContain("授权信息已发送到 AgentDock");

  node.client.close();
});
