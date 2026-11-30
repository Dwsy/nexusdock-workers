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

async function connectNode() {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "passthrough-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Passthrough Node");
  const nodeId = paired.node.id as string;

  const stub = testEnv.NODE.get(testEnv.NODE.idFromName(nodeId));
  const res = await stub.fetch(new Request("https://example.com", {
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

  const readyP = waitFor(MSG.NODE_READY);
  client.send(JSON.stringify({
    type: MSG.NODE_HELLO, protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION,
      os: "darwin", arch: "arm64", capabilities: ["runtime.request"],
      bridge_capabilities: [], tool_contract_hash: "", tools: [], ui_resources: [],
    },
  }));
  await readyP;
  return { nodeId, client, waitFor };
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
  adminCookie = cookieFrom(await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }));
});

it.each([
  ["status=all&limit=100", { limit: ["100"] }],
  ["status=active&limit=100", { status: ["active"], limit: ["100"] }],
  ["status=active&status=completed&filter=", { status: ["active", "completed"], filter: [""] }],
])("/v1/runtime/nodes/{id}/tasks forwards AgentDock-compatible filters (%s)", async (search, query) => {
  const node = await connectNode();
  try {
    const invokePromise = node.waitFor(MSG.TOOL_INVOKE);
    const httpPromise = call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/tasks?${search}`, {
      headers: { Cookie: adminCookie },
    });
    const invoke = await invokePromise;
    const payload = { ok: true, items: [] };
    node.client.send(JSON.stringify({
      type: MSG.TOOL_RESULT,
      protocol_version: PROTOCOL_VERSION,
      request_id: invoke.request_id,
      result: payload,
    }));

    const res = await httpPromise;
    expect(invoke.arguments).toMatchObject({ method: "GET", path: "/internal/runtime/tasks" });
    expect(invoke.arguments.query).toEqual(query);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
  } finally {
    node.client.close(1000, "test completed");
  }
});

it("/v1/runtime/nodes/{id}/skills preserves skill_ref, source_type, and plugin_name untouched", async () => {
  const node = await connectNode();
  const httpP = call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/skills`, {
    headers: { Cookie: adminCookie },
  });

  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  expect(invoke.arguments.path).toBe("/internal/runtime/skills");

  const payload = {
    ok: true,
    items: [
      {
        id: "deploy",
        name: "deploy",
        source_type: "plugin",
        plugin_name: "ops-kit",
        skill_ref: "skill://plugin/ops-kit/deploy",
        digest: "sha256:abc123",
      },
      {
        id: "lint",
        name: "lint",
        source_type: "managed",
        skill_ref: "skill://managed/lint",
      },
    ],
  };

  node.client.send(JSON.stringify({
    type: MSG.TOOL_RESULT,
    protocol_version: PROTOCOL_VERSION,
    request_id: invoke.request_id,
    result: payload,
  }));

  const res = await httpP;
  expect(res.status).toBe(200);
  const body = (await res.json()) as typeof payload;
  expect(body.items[0]).toMatchObject({
    skill_ref: "skill://plugin/ops-kit/deploy",
    source_type: "plugin",
    plugin_name: "ops-kit",
  });
  expect(body.items[1]).toMatchObject({
    skill_ref: "skill://managed/lint",
    source_type: "managed",
  });
});

it("/v1/runtime/nodes/{id}/mcp preserves source_type and plugin_name untouched", async () => {
  const node = await connectNode();
  const httpP = call(`/v1/runtime/nodes/${encodeURIComponent(node.nodeId)}/mcp`, {
    headers: { Cookie: adminCookie },
  });

  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  expect(invoke.arguments.path).toBe("/internal/runtime/mcp");

  const payload = {
    ok: true,
    servers: [
      {
        name: "github",
        transport: "streamable_http",
        source_type: "plugin",
        plugin_name: "dev-tools",
        enabled: true,
      },
    ],
  };

  node.client.send(JSON.stringify({
    type: MSG.TOOL_RESULT,
    protocol_version: PROTOCOL_VERSION,
    request_id: invoke.request_id,
    result: payload,
  }));

  const res = await httpP;
  expect(res.status).toBe(200);
  const body = (await res.json()) as typeof payload;
  expect(body.servers[0]).toMatchObject({
    name: "github",
    source_type: "plugin",
    plugin_name: "dev-tools",
  });
});
