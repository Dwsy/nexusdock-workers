import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import {
  CONTRACT_VERSION,
  MSG,
  NEXUS_HEADERS,
  OP,
  PROTOCOL_VERSION,
  SERVER_EDITION,
  SERVER_VERSION,
} from "../src/lib/constants";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext {
  return {} as ExecutionContext;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}

function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}

function expectIdentityHeaders(res: Response): void {
  expect(res.headers.get(NEXUS_HEADERS.EDITION)).toBe(SERVER_EDITION);
  expect(res.headers.get(NEXUS_HEADERS.VERSION)).toBe(SERVER_VERSION);
  expect(res.headers.get(NEXUS_HEADERS.PROTOCOL)).toBe(PROTOCOL_VERSION);
  expect(res.headers.get(NEXUS_HEADERS.CONTRACT)).toBe(CONTRACT_VERSION);
}

let adminCookie = "";
let adminCsrf = "";
let mcpToken = "";

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  const login = await call("/v1/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  adminCookie = cookieFrom(login);
  adminCsrf = ((await login.json()) as { session: { csrf_token: string } }).session.csrf_token;
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;
});

function adminHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": adminCsrf, Origin: BASE, "Content-Type": "application/json" };
}

async function connectNode(opts: {
  deviceId?: string;
  capabilities?: string[];
  tools?: Record<string, unknown>[];
  toolContractHash?: string;
} = {}) {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = opts.deviceId ?? ("link-dev-" + Math.random().toString(36).slice(2, 8));
  const { code } = await control.createPairingCode();
  const pairRes = await call("/v1/nodes/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, device_id: deviceId, name: "Linkage Node" }),
  });
  expect(pairRes.status).toBe(201);
  expectIdentityHeaders(pairRes);
  const paired = await pairRes.json() as Record<string, any>;
  const nodeId = paired.node.id as string;

  const wsRes = await worker.fetch(new Request(BASE + "/v1/nodes/connect", {
    headers: { Upgrade: "websocket", Authorization: `Bearer ${paired.device_token}` },
  }), env, ctx());
  expect(wsRes.status).toBe(101);
  expectIdentityHeaders(wsRes);

  const client = wsRes.webSocket!;
  client.accept();
  const waitFor = (type: string): Promise<any> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for " + type)), 4000);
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
    type: MSG.NODE_HELLO,
    protocol_version: PROTOCOL_VERSION,
    hello: {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "darwin",
      arch: "arm64",
      capabilities: opts.capabilities ?? ["tool.call", "runtime.request"],
      bridge_capabilities: ["bridge.tool.call.v1", "bridge.runtime.request.v1"],
      tool_contract_hash: opts.toolContractHash ?? "",
      tools: opts.tools ?? [],
      ui_resources: [],
    },
  }));
  const ready = await readyP;
  return { nodeId, deviceId, paired, ready, client, waitFor, control };
}

describe("Workers edition identity, protocol linkage, and performance paths", () => {
  it("emits Workers edition and protocol headers/metadata across HTTP, pair, status, and WS handshake", async () => {
    const healthRes = await call("/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, service: "nexusdock" });
    expectIdentityHeaders(healthRes);

    const statusRes = await call("/v1/system/status", { headers: { Cookie: adminCookie } });
    expect(statusRes.status).toBe(200);
    expectIdentityHeaders(statusRes);
    const statusBody = await statusRes.json() as Record<string, unknown>;
    expect(statusBody.edition).toBe(SERVER_EDITION);
    expect(statusBody.version).toBe(SERVER_VERSION);
    expect(statusBody.protocol_version).toBe(PROTOCOL_VERSION);
    expect(statusBody.contract_version).toBe(CONTRACT_VERSION);
    expect(statusBody.database).toBe("ok");

    const mcpRes = await call("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {} }),
    });
    expect(mcpRes.status).toBe(200);
    expectIdentityHeaders(mcpRes);

    const node = await connectNode();
    expect(node.paired.server_edition).toBe(SERVER_EDITION);
    expect(node.paired.server_version).toBe(SERVER_VERSION);
    expect(node.paired.protocol_version).toBe(PROTOCOL_VERSION);
    expect(node.paired.contract_version).toBe(CONTRACT_VERSION);

    expect(node.ready.type).toBe(MSG.NODE_READY);
    expect(node.ready.server_edition).toBe(SERVER_EDITION);
    expect(node.ready.server_version).toBe(SERVER_VERSION);
    expect(node.ready.protocol_version).toBe(PROTOCOL_VERSION);
    expect(node.ready.contract_version).toBe(CONTRACT_VERSION);
    node.client.close();
  });

  it("forwards allow-listed headers on MCP tool.call and isolates concurrent trace contexts", async () => {
    const node = await connectNode({
      capabilities: ["echo_probe"],
      tools: [{
        name: "echo_probe",
        description: "Probe tool for header and trace forwarding",
        inputSchema: { type: "object", properties: { msg: { type: "string" } } },
      }],
    });

    const receivedInvokes: any[] = [];
    node.client.addEventListener("message", (ev: MessageEvent) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === MSG.TOOL_INVOKE) {
        receivedInvokes.push(msg);
        node.client.send(JSON.stringify({
          type: MSG.TOOL_RESULT,
          request_id: msg.request_id,
          result: {
            content: [{ type: "text", text: msg.traceparent ?? "" }],
            structuredContent: {
              traceparent: msg.traceparent,
              tracestate: msg.tracestate,
              headers: msg.arguments?.headers ?? {},
            },
          },
        }));
      }
    });

    const tp1 = "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1111111111111111-01";
    const tp2 = "00-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-2222222222222222-01";
    const [res1, res2] = await Promise.all([
      call("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mcpToken}`,
          Cookie: adminCookie,
          "User-Agent": "ClientOne/1.0",
          "X-Request-Id": "req-one",
          traceparent: tp1,
          tracestate: "vendor=one",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "echo_probe", arguments: { node_id: node.nodeId, msg: "first" } },
        }),
      }),
      call("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mcpToken}`,
          "User-Agent": "ClientTwo/2.0",
          "X-Request-Id": "req-two",
          traceparent: tp2,
          tracestate: "vendor=two",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "echo_probe", arguments: { node_id: node.nodeId, msg: "second" } },
        }),
      }),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    const body1 = await res1.json() as any;
    const body2 = await res2.json() as any;
    expect(body1.result.structuredContent.traceparent).toBe(tp1);
    expect(body1.result.structuredContent.tracestate).toBe("vendor=one");
    expect(body1.result.structuredContent.headers["user-agent"]).toBe("ClientOne/1.0");
    expect(body1.result.structuredContent.headers["x-request-id"]).toBe("req-one");
    expect(body1.result.structuredContent.headers).not.toHaveProperty("authorization");
    expect(body1.result.structuredContent.headers).not.toHaveProperty("cookie");

    expect(body2.result.structuredContent.traceparent).toBe(tp2);
    expect(body2.result.structuredContent.tracestate).toBe("vendor=two");
    expect(body2.result.structuredContent.headers["user-agent"]).toBe("ClientTwo/2.0");
    expect(body2.result.structuredContent.headers["x-request-id"]).toBe("req-two");
    expect(receivedInvokes).toHaveLength(2);
    node.client.close();
  });

  it("handles batched semantic search, single-RPC lint, private-notes status, and filtered lifecycle query", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const docPath = `recall/docs/projects/perf-${suffix}/guide.md`;
    const writeRes = await call("/v1/recall", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        path: docPath,
        content: `---\ntitle: Perf Guide ${suffix}\nscope: project\n---\nConnector migration uses Durable Object SQLite range scans.\n`,
        overwrite: true,
        confirmed: true,
      }),
    });
    expect(writeRes.status).toBe(200);

    const searchRes = await call("/v1/recall/search", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        query: `Durable Object SQLite ${suffix}`,
        prefix: `recall/docs/projects/perf-${suffix}/`,
        semantic: true,
      }),
    });
    expect(searchRes.status).toBe(200);
    const searchBody = await searchRes.json() as { results: { id: string }[]; mode: string };
    expect(searchBody.mode).toBe("hybrid-local");
    expect(searchBody.results.some((r) => r.id === docPath)).toBe(true);

    const lintRes = await call("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcpToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "recall_maintain",
          arguments: { action: "lint", prefix: `recall/docs/projects/perf-${suffix}/`, terms: ["Connector"] },
        },
      }),
    });
    expect(lintRes.status).toBe(200);
    const lintBody = ((await lintRes.json()) as any).result.structuredContent;
    expect(lintBody.files_scanned).toBe(1);
    expect(lintBody.finding_count).toBeGreaterThanOrEqual(1);
    expect(lintBody.findings[0].path).toBe(docPath);

    const noteRes = await call("/v1/private-notes/write", {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        path: `perf-note-${suffix}.md`,
        content: "---\ntitle: Perf Secret\n---\nencrypted note body",
        confirmed: true,
        overwrite: true,
      }),
    });
    expect(noteRes.status).toBe(200);
    const noteStatus = await call("/v1/private-notes/status", {
      method: "POST",
      headers: adminHeaders(),
      body: "{}",
    });
    expect(noteStatus.status).toBe(200);
    const noteStatusBody = await noteStatus.json() as Record<string, unknown>;
    expect(noteStatusBody.encrypted_backup_ok).toBe(true);
    expect(noteStatusBody.plaintext_git_ignored).toBe(true);
    expect(noteStatusBody.invalid).toBe(0);

    // Filtered lifecycle query via device token
    const node = await connectNode();
    const evoA = "evo_" + Array.from({ length: 16 }, () => "a")[0].repeat(16).slice(0, 14) + "01";
    const evoB = "evo_" + Array.from({ length: 16 }, () => "b")[0].repeat(16).slice(0, 14) + "02";
    const transition = (evolutionId: string, project: string, statement: string, opId: string) =>
      call("/internal/recall/lifecycle/transition", {
        method: "POST",
        headers: { Authorization: `Bearer ${node.paired.device_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          operation_id: opId,
          expected_revision: 0,
          policy_version: "v1",
          next_state: "active",
          record: {
            evolution_id: evolutionId,
            title: "Filtered record",
            statement,
            type: "runbook",
            scope: "project",
            project,
            revision: 0,
            support_count: 1,
            contradict_count: 0,
          },
        }),
      });
    expect((await transition(evoA, `proj-${suffix}`, `alpha-match-${suffix}`, `op_a_${suffix}`)).status).toBe(200);
    expect((await transition(evoB, `other-${suffix}`, `beta-other-${suffix}`, `op_b_${suffix}`)).status).toBe(200);

    const queryRes = await call("/internal/recall/lifecycle/query", {
      method: "POST",
      headers: { Authorization: `Bearer ${node.paired.device_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `alpha-match-${suffix}`,
        statuses: ["active"],
        project: `proj-${suffix}`,
        limit: 5,
      }),
    });
    expect(queryRes.status).toBe(200);
    const queryBody = await queryRes.json() as { ok: boolean; count: number; records: { evolution_id: string }[] };
    expect(queryBody.ok).toBe(true);
    expect(queryBody.count).toBe(1);
    expect(queryBody.records[0].evolution_id).toBe(evoA);
    node.client.close();
  });

  it("ControlDO.updateHello skips redundant contract rewrites when tool_contract_hash is unchanged", async () => {
    const testEnv = env as any;
    const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
    const deviceId = "hash-dev-" + Math.random().toString(36).slice(2, 8);
    const { code } = await control.createPairingCode();
    const paired = await control.pair(code, deviceId, "Hash Node");
    const nodeId = paired.node.id as string;

    await control.updateHello(nodeId, {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "linux",
      arch: "x64",
      capabilities: ["tool_a"],
      bridge_capabilities: ["bridge.tool.call.v1"],
      tool_contract_hash: "sha256:hash-v1",
      tools: [{ name: "tool_a", inputSchema: { type: "object" } }],
      ui_resources: [],
    });

    // Same non-empty hash -> tool descriptors write is skipped cleanly.
    await control.updateHello(nodeId, {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "linux",
      arch: "x64",
      capabilities: ["tool_a"],
      bridge_capabilities: ["bridge.tool.call.v1"],
      tool_contract_hash: "sha256:hash-v1",
      tools: [{ name: "tool_skipped", inputSchema: { type: "object" } }],
      ui_resources: [],
    });

    let groups = await control.listNodeTools() as { nodeId: string; tools: { name: string }[] }[];
    let mine = groups.find((g) => g.nodeId === nodeId)!;
    expect(mine.tools.map((t) => t.name)).toEqual(["tool_a"]);

    // Changed hash -> descriptors are updated.
    await control.updateHello(nodeId, {
      device_id: deviceId,
      version: "0.9.0",
      protocol_version: PROTOCOL_VERSION,
      os: "linux",
      arch: "x64",
      capabilities: ["tool_b"],
      bridge_capabilities: ["bridge.tool.call.v1"],
      tool_contract_hash: "sha256:hash-v2",
      tools: [{ name: "tool_b", inputSchema: { type: "object" } }],
      ui_resources: [],
    });

    groups = await control.listNodeTools() as { nodeId: string; tools: { name: string }[] }[];
    mine = groups.find((g) => g.nodeId === nodeId)!;
    expect(mine.tools.map((t) => t.name)).toEqual(["tool_b"]);
  });
});
