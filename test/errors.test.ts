import { it, expect } from "vitest";
import { env } from "cloudflare:test";
import { MSG, PROTOCOL_VERSION, OP } from "../src/lib/constants";

/**
 * Boundary/error-path coverage for the node and RPC surfaces.
 * Each test pins one failure mode from the product-level acceptance list:
 * expired pairing code, invalid/disabled device token, hello identity mismatch,
 * invoke timeout + tool.cancel, and offline invoke.
 */

function ctx(): ExecutionContext { return {} as ExecutionContext; }

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

/** Ensure the shared admin exists and return a session cookie. */
async function adminCookie(): Promise<string> {
  const worker = (await import("../src/index")).default;
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  const login = await worker.fetch(new Request(BASE + "/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }), env, ctx());
  return (login.headers.get("Set-Cookie") ?? "").split(";")[0];
}

async function controlStub(): Promise<any> {
  const testEnv = env as any;
  return testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
}

interface Harness {
  nodeId: string;
  deviceToken: string;
  client: WebSocket;
  waitFor: (type: string) => Promise<any>;
}

async function connect(deviceId: string, helloDeviceId = deviceId): Promise<Harness> {
  const control = await controlStub();
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Error Node");
  const nodeId = paired.node.id as string;
  const deviceToken = paired.device_token as string;

  const testEnv = env as any;
  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const res = await stub.fetch(new Request("https://example.com/v1/nodes/connect", {
    headers: { Upgrade: "websocket", "X-Node-Id": nodeId },
  }));
  const client = res.webSocket!;
  client.accept();

  const waitFor = (type: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for " + type)), 3000);
      const handler = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === type) {
          clearTimeout(timer);
          client.removeEventListener("message", handler);
          resolve(msg);
        }
      };
      client.addEventListener("message", handler);
    });

  const ready = waitFor(MSG.NODE_READY);
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: helloDeviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION,
      os: "linux", arch: "x64", capabilities: [], bridge_capabilities: [],
      tool_contract_hash: "", tools: [], ui_resources: [],
    },
  }));
  await ready;
  return { nodeId, deviceToken, client, waitFor };
}

it("expired pairing code is rejected (AGENTDOCK_PAIRING_CODE_INVALID)", async () => {
  const control = await controlStub();
  const { code, expires_at } = await control.createPairingCode(-1000);
  expect(Date.parse(expires_at)).toBeLessThan(Date.now());
  await expect(control.pair(code, "expired-device-1", "Expired"))
    .rejects.toThrow(/AGENTDOCK_PAIRING_CODE_INVALID|pairing code invalid/);
});

it("invalid device token cannot open the node socket", async () => {
  const worker = (await import("../src/index")).default;
  const r = await worker.fetch(new Request("https://example.com/v1/nodes/connect", {
    headers: { Upgrade: "websocket", Authorization: "Bearer nx_not_a_real_token" },
  }), env, ctx());
  expect(r.status).toBe(401);
});

it("disabled node is rejected at connect time", async () => {
  const control = await controlStub();
  const deviceId = "disabled-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Disabled Node");
  await control.updateNode(paired.node.id, { enabled: false });

  const worker = (await import("../src/index")).default;
  const r = await worker.fetch(new Request("https://example.com/v1/nodes/connect", {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${paired.device_token}` },
  }), env, ctx());
  expect(r.status).toBe(401);
});

it("hello with a different device_id closes the socket", async () => {
  const control = await controlStub();
  const deviceId = "mismatch-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Mismatch Node");

  const testEnv = env as any;
  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(paired.node.id));
  const res = await stub.fetch(new Request("https://example.com", {
    headers: { Upgrade: "websocket", "X-Node-Id": paired.node.id },
  }));
  const client = res.webSocket!;
  client.accept();
  const closed = new Promise<number>((resolve) => {
    client.addEventListener("close", (ev: CloseEvent) => resolve(ev.code), { once: true });
    setTimeout(() => resolve(-1), 3000);
  });
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: "some-other-device", version: "0.9.0", protocol_version: PROTOCOL_VERSION,
      os: "linux", arch: "x64", capabilities: [], bridge_capabilities: [],
      tool_contract_hash: "", tools: [], ui_resources: [],
    },
  }));
  expect(await closed).toBe(1008);
});

it("failed logins throttle with RATE_LIMITED 429", async () => {
  const worker = (await import("../src/index")).default;
  const username = "ghost-" + Math.random().toString(36).slice(2, 10);
  const attempt = () => worker.fetch(new Request("https://example.com/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "wrong-password-123" }),
  }), env, ctx());

  expect((await attempt()).status).toBe(401);
  const second = await attempt();
  expect(second.status).toBe(429);
  const body = await second.json() as { error: { code: string } };
  expect(body.error.code).toBe("RATE_LIMITED");
});

it("HTTP runtime proxy returns 503 for a registered but offline node", async () => {
  const control = await controlStub();
  const deviceId = "offline-http-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Offline HTTP Node");

  const worker = (await import("../src/index")).default;
  const cookie = await adminCookie();
  const res = await worker.fetch(new Request(BASE + `/v1/runtime/nodes/${paired.node.id}/overview`, {
    headers: { Cookie: cookie },
  }), env, ctx());
  expect(res.status).toBe(503);
  const body = await res.json() as { error: { code: string } };
  expect(body.error.code).toBe("AGENTDOCK_CONNECTION_UNAVAILABLE");
});

it("invoke timeout rejects and sends tool.cancel", async () => {
  const node = await connect("timeout-device-" + Math.random().toString(36).slice(2, 8));
  const testEnv = env as any;
  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(node.nodeId));

  const pending = stub.invoke(OP.TOOL_CALL, { tool: "slow", arguments: {} }, { timeoutMs: 60 });
  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  expect(invoke.operation).toBe(OP.TOOL_CALL);
  const cancel = await node.waitFor(MSG.TOOL_CANCEL);
  expect(cancel.request_id).toBe(invoke.request_id);
  await expect(pending).rejects.toThrow(/timed out/);
  node.client.close();
});

it("invoke on an offline node fails with the connection error", async () => {
  const control = await controlStub();
  const deviceId = "offline-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Offline Node");

  const testEnv = env as any;
  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(paired.node.id));
  await expect(stub.invoke(OP.TOOL_CALL, { tool: "x", arguments: {} }))
    .rejects.toThrow(/AGENTDOCK_CONNECTION_UNAVAILABLE|node offline|not ready/);
});
