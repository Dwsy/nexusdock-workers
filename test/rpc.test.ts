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

interface ClientHarness {
  nodeId: string;
  client: WebSocket;
  waitFor: (type: string) => Promise<any>;
}

/** Pair a node, open WS, complete handshake, and return helpers to emulate node replies. */
async function connectNode(): Promise<ClientHarness> {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "rpc-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "RPC Node");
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
      os: "linux", arch: "x64", capabilities: ["runtime.request"],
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

it("HTTP runtime request -> tool.invoke -> tool.result -> HTTP response", async () => {
  const node = await connectNode();

  // Start the HTTP request (admin protected). We don't await it yet — the node
  // side must reply first.
  const httpP = call(`/v1/runtime/nodes/${node.nodeId}/overview`, { headers: { Cookie: adminCookie } });

  // Node receives tool.invoke with runtime.request operation.
  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  expect(invoke.operation).toBe("runtime.request");
  expect(invoke.request_id).toMatch(/^req_/);
  expect(invoke.arguments.path).toBe("/internal/runtime/overview");

  // Node replies with tool.result.
  node.client.send(JSON.stringify({
    type: MSG.TOOL_RESULT, request_id: invoke.request_id,
    result: { ok: true, tasks: [{ id: "t1" }], skills: [] },
  }));

  const res = await httpP;
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; tasks: unknown[] };
  expect(body.ok).toBe(true);
  expect(body.tasks).toHaveLength(1);
  node.client.close();
});

it("forwards the whole client header set and strips credentials", async () => {
  const node = await connectNode();
  const traceparent = "00-11111111111111111111111111111111-2222222222222222-01";
  const httpP = call(`/v1/runtime/nodes/${node.nodeId}/tasks?foo=bar`, {
    method: "POST",
    headers: {
      Cookie: adminCookie,
      Authorization: "Bearer leak-me",
      "X-CSRF-Token": "leak-csrf",
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Language": "zh-CN",
      "User-Agent": "vi-test-agent",
      traceparent,
      tracestate: "vendor=abc",
      "X-Request-Id": "req-forward-1",
      "X-Custom-Trace": "custom-1",
      // D23：白名单之外的客户端头同样照实转发。
      Origin: "https://example.com",
      Referer: "https://example.com/page?q=1",
      "CF-Connecting-IP": "203.0.113.7",
      "CF-Ray": "8abc-def",
      "Sec-Fetch-Site": "same-origin",
    },
    body: JSON.stringify({ title: "forwarded" }),
  });

  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  expect(invoke.operation).toBe("runtime.request");
  expect(invoke.arguments.method).toBe("POST");
  expect(invoke.arguments.path).toBe("/internal/runtime/tasks");
  expect(invoke.arguments.query).toEqual({ foo: ["bar"] });
  expect(invoke.arguments.body).toEqual({ title: "forwarded" });

  const headers = invoke.arguments.headers as Record<string, string>;
  expect(headers).toBeTruthy();
  expect(headers["content-type"]).toBe("application/json");
  expect(headers.accept).toBe("application/json");
  expect(headers["accept-language"]).toBe("zh-CN");
  expect(headers["user-agent"]).toBe("vi-test-agent");
  expect(headers.traceparent).toBe(traceparent);
  expect(headers.tracestate).toBe("vendor=abc");
  expect(headers["x-request-id"]).toBe("req-forward-1");
  expect(headers["x-custom-trace"]).toBe("custom-1");
  // 白名单之外的客户端头也照实转发（D23）。
  expect(headers.origin).toBe("https://example.com");
  expect(headers.referer).toBe("https://example.com/page?q=1");
  expect(headers["cf-connecting-ip"]).toBe("203.0.113.7");
  expect(headers["cf-ray"]).toBe("8abc-def");
  expect(headers["sec-fetch-site"]).toBe("same-origin");
  // Credentials never reach the node.
  expect(headers).not.toHaveProperty("authorization");
  expect(headers).not.toHaveProperty("cookie");
  expect(headers).not.toHaveProperty("x-csrf-token");
  expect(JSON.stringify(headers)).not.toContain("leak-me");
  expect(JSON.stringify(headers)).not.toContain(adminCookie.split("=")[1]);

  node.client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: invoke.request_id, result: { ok: true } }));
  expect((await httpP).status).toBe(200);
  node.client.close();
});

it("forwards the client's content-type verbatim and invents none for GET", async () => {
  const node = await connectNode();

  // POST with a JSON body but no content-type header: the runtime supplies
  // text/plain;charset=UTF-8 for a string body, and that is what rides along.
  // Nexus does not rewrite it to application/json (D23) — the headers field is
  // a snapshot of what the client sent, and the payload type is already
  // implicit in the envelope (body is a JSON value).
  const postReq = new Request(BASE + `/v1/runtime/nodes/${node.nodeId}/tasks`, {
    method: "POST",
    headers: { Cookie: adminCookie },
    body: JSON.stringify({ title: "no-content-type" }),
  });
  const clientContentType = postReq.headers.get("content-type");
  const postP = worker.fetch(postReq, env, ctx());
  const post = await node.waitFor(MSG.TOOL_INVOKE);
  expect((post.arguments.headers as Record<string, string>)["content-type"]).toBe(clientContentType);
  expect(post.arguments.body).toEqual({ title: "no-content-type" });
  node.client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: post.request_id, result: { ok: true } }));
  await postP;

  // GET has no body, so no content-type is invented.
  const getP = call(`/v1/runtime/nodes/${node.nodeId}/overview`, { headers: { Cookie: adminCookie, Accept: "application/json" } });
  const get = await node.waitFor(MSG.TOOL_INVOKE);
  const getHeaders = get.arguments.headers as Record<string, string>;
  expect(getHeaders.accept).toBe("application/json");
  expect(getHeaders).not.toHaveProperty("content-type");
  expect(getHeaders).not.toHaveProperty("cookie");
  node.client.send(JSON.stringify({ type: MSG.TOOL_RESULT, request_id: get.request_id, result: { ok: true } }));
  expect((await getP).status).toBe(200);
  node.client.close();
});

it("tool.error maps to HTTP error with node code", async () => {
  const node = await connectNode();
  const httpP = call(`/v1/runtime/nodes/${node.nodeId}/diagnostics`, { headers: { Cookie: adminCookie } });
  const invoke = await node.waitFor(MSG.TOOL_INVOKE);
  // Same assembly on the diagnostics route: headers present, credentials gone.
  expect(typeof invoke.arguments.headers).toBe("object");
  expect(invoke.arguments.headers).not.toHaveProperty("cookie");
  node.client.send(JSON.stringify({
    type: MSG.TOOL_ERROR, request_id: invoke.request_id,
    error: { code: "DIAGNOSTICS_UNSUPPORTED", message: "not supported", category: "not_found" },
  }));
  const res = await httpP;
  expect(res.status).toBe(404);
  const body = (await res.json()) as { error: { code: string } };
  expect(body.error.code).toBe("AGENTDOCK_RUNTIME_REQUEST_FAILED");
  node.client.close();
});

it("offline node returns 404 (not in registry path) / unreachable", async () => {
  const res = await call("/v1/runtime/nodes/node_nonexistent/overview", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(404);
});

it("runtime proxy requires admin session", async () => {
  const res = await call("/v1/runtime/nodes/anything/overview");
  expect(res.status).toBe(401);
});
