import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { handleMcpRpc } from "../src/routes/mcp";
import { defaultToolProfileState } from "../src/lib/tool-profiles";
import type { NodeSettingsView } from "../src/routes/node-settings";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";
const TOOL_NAME = "probe_tool";
/** Isolated control plane: the default node must not leak into other suites. */
const DO_NAME = "default-node-" + Math.random().toString(36).slice(2, 8);

const testEnv = env as any;

function ctx(): ExecutionContext { return {} as ExecutionContext; }
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}

let adminCookie = "";
let adminCsrf = "";
let mcpToken = "";
/** Public ids of the two paired nodes used by the API tests. */
let nodeA = "";
let nodeB = "";

beforeAll(async () => {
  testEnv.CONTROL_DO_NAME = DO_NAME;
  await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }), env, ctx());
  const login = await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  adminCookie = cookieFrom(login);
  adminCsrf = ((await login.json()) as { session: { csrf_token: string } }).session.csrf_token;
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;

  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName(DO_NAME));
  for (const [deviceId, name] of [["device-node-a-0001", "Node A"], ["device-node-b-0002", "Node B"]]) {
    const { code } = await control.createPairingCode();
    const paired = await control.pair(code, deviceId, name);
    // Publish a tool contract so the node shows up in the MCP tool registry.
    await control.updateHello(paired.node.id, {
      device_id: deviceId, version: "0.9.0", protocol_version: "2", os: "linux", arch: "x64",
      capabilities: [TOOL_NAME], bridge_capabilities: [], tool_contract_hash: "",
      tools: [{ name: TOOL_NAME, inputSchema: { type: "object", properties: {} } }], ui_resources: [],
    });
    if (name === "Node A") nodeA = paired.node.public_id;
    else nodeB = paired.node.public_id;
  }
});

afterAll(() => {
  delete testEnv.CONTROL_DO_NAME;
});

async function setDefaultNode(defaultNodeId: unknown): Promise<Response> {
  return call("/v1/settings/nodes", {
    method: "POST",
    headers: { Cookie: adminCookie, Origin: BASE, "Content-Type": "application/json", "X-CSRF-Token": adminCsrf },
    body: JSON.stringify({ default_node_id: defaultNodeId }),
  });
}

async function readSettings(): Promise<NodeSettingsView> {
  const res = await call("/v1/settings/nodes", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  return res.json() as Promise<NodeSettingsView>;
}

async function mcpRpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

describe("default node settings API", () => {
  it("requires a session", async () => {
    expect((await call("/v1/settings/nodes")).status).toBe(401);
    const write = await call("/v1/settings/nodes", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default_node_id: nodeA }),
    });
    expect(write.status).toBe(401);
  });

  it("rejects a write without CSRF", async () => {
    const res = await call("/v1/settings/nodes", {
      method: "POST", headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ default_node_id: nodeA }),
    });
    expect(res.status).toBe(403);
  });

  it("rejects a malformed default_node_id", async () => {
    const res = await setDefaultNode(42);
    expect(res.status).toBe(400);
  });

  it("rejects a node that does not exist", async () => {
    const res = await setDefaultNode("999999");
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("UNKNOWN_NODE");
  });

  it("stores the default node and reads it back", async () => {
    const res = await setDefaultNode(nodeA);
    expect(res.status).toBe(200);
    const view = (await res.json()) as NodeSettingsView;
    expect(view.default_node_id).toBe(nodeA);
    expect(view.nodes.find((n) => n.node_id === nodeA)).toMatchObject({
      name: "Node A",
      online: false,
      enabled: true,
    });

    const readBack = await readSettings();
    expect(readBack.default_node_id).toBe(nodeA);
  });

  it("accepts the internal node id and stores the public id", async () => {
    const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName(DO_NAME));
    const internalId = String((await control.getNode(nodeB)).id);
    const res = await setDefaultNode(internalId);
    expect(res.status).toBe(200);
    expect(((await res.json()) as NodeSettingsView).default_node_id).toBe(nodeB);
  });

  it("clears the default node", async () => {
    await setDefaultNode(nodeA);
    const res = await setDefaultNode("");
    expect(res.status).toBe(200);
    expect(((await res.json()) as NodeSettingsView).default_node_id).toBe("");
    expect((await readSettings()).default_node_id).toBe("");
  });

  it("clears the default node when the node is deleted", async () => {
    const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName(DO_NAME));
    const { code } = await control.createPairingCode();
    const paired = await control.pair(code, "throwaway-" + Math.random().toString(36).slice(2, 8), "Throwaway");
    const doomedId = paired.node.public_id;
    await setDefaultNode(doomedId);
    expect((await readSettings()).default_node_id).toBe(doomedId);

    const del = await call(`/v1/runtime/nodes/${encodeURIComponent(doomedId)}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie, Origin: BASE, "X-CSRF-Token": adminCsrf },
    });
    expect(del.status).toBe(200);
    expect((await readSettings()).default_node_id).toBe("");
  });
});

describe("MCP default node over HTTP", () => {
  it("makes node_id optional in tools/list and names the default node", async () => {
    await setDefaultNode(nodeA);
    const res = await mcpRpc("tools/list");
    const probe = (res.result.tools as any[]).find((t) => t.name === TOOL_NAME);
    expect(probe).toBeTruthy();
    expect(probe.inputSchema.required ?? []).not.toContain("node_id");
    expect(probe.inputSchema.properties.node_id.description).toContain(nodeA);
  });

  it("keeps node_id required while no default node is set", async () => {
    await setDefaultNode("");
    const res = await mcpRpc("tools/list");
    const probe = (res.result.tools as any[]).find((t) => t.name === TOOL_NAME);
    expect(probe).toBeTruthy();
    expect(probe.inputSchema.required).toContain("node_id");
  });

  it("mentions the default node in the initialize instructions", async () => {
    await setDefaultNode(nodeA);
    const res = await mcpRpc("initialize");
    expect(res.result.instructions).toContain(`Default node is ${nodeA}`);

    await setDefaultNode("");
    const plain = await mcpRpc("initialize");
    expect(plain.result.instructions).not.toContain("Default node");
  });
});

// ---- MCP projection (stubbed control plane) ---------------------------------

interface StubNode {
  id: string;
  public_id: string;
  name: string;
  enabled: number;
  online: number;
  capabilities: string[];
}

const STUB_NODE: StubNode = {
  id: "node_stub",
  public_id: "12",
  name: "mac",
  enabled: 1,
  online: 1,
  capabilities: [TOOL_NAME],
};

interface Invocation {
  nodeId: string;
  operation: string;
  args: any;
}

/**
 * A control plane stub plus a fake NODE binding: the routing decision is
 * visible in the recorded invocation target.
 */
function stubMcp(node: StubNode, defaultNodeId: string) {
  const invocations: Invocation[] = [];
  const control = {
    listNodeTools: async () => [{
      nodeId: node.id,
      publicId: node.public_id,
      nodeName: node.name,
      tools: [{ name: TOOL_NAME, description: "probe", inputSchema: { type: "object", properties: {} } }],
    }],
    listNodes: async () => [node],
    getNode: async (id: string) => (id === node.id || id === node.public_id ? node : null),
    defaultNodeId: async () => defaultNodeId,
    toolProfileState: async () => defaultToolProfileState(),
  };
  const fakeEnv = {
    NODE: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        invoke: async (operation: string, args: any) => {
          invocations.push({ nodeId: name, operation, args });
          return { content: [{ type: "text", text: "probe ok" }] };
        },
      }),
    },
    RECALL: {
      idFromName: () => "global",
      get: () => ({ workflowList: async () => [], recallIndexItems: async () => [] }),
    },
  };
  const rpc = async (method: string, params: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
    handleMcpRpc(
      { jsonrpc: "2.0", id: 1, method, params },
      fakeEnv,
      control,
      "req-default-node",
      undefined,
      BASE,
      { appsEnabled: false, toolProfiles: defaultToolProfileState(), ...meta } as any,
    ) as Promise<any>;
  return { rpc, invocations };
}

describe("MCP default node routing", () => {
  it("routes a node tool call without node_id to the default node", async () => {
    const { rpc, invocations } = stubMcp(STUB_NODE, STUB_NODE.public_id);
    const res = await rpc("tools/call", { name: TOOL_NAME, arguments: { command: "echo hi" } });
    expect(res.result.isError).toBeFalsy();
    expect(res.result.content[0].text).toBe("probe ok");
    expect(invocations).toHaveLength(1);
    expect(invocations[0].nodeId).toBe(STUB_NODE.id);
    expect(invocations[0].args.arguments).toEqual({ command: "echo hi" });
    expect(invocations[0].args.arguments).not.toHaveProperty("node_id");
  });

  it("reads the default node from the control plane when the request meta omits it", async () => {
    const { rpc, invocations } = stubMcp(STUB_NODE, STUB_NODE.public_id);
    const res = await rpc("tools/call", { name: TOOL_NAME, arguments: {} });
    expect(res.result.isError).toBeFalsy();
    expect(invocations[0].nodeId).toBe(STUB_NODE.id);
  });

  it("keeps the original error when no default node is set", async () => {
    const { rpc, invocations } = stubMcp(STUB_NODE, "");
    const res = await rpc("tools/call", { name: TOOL_NAME, arguments: {} });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toBe(`Unknown tool "${TOOL_NAME}" and no node_id provided.`);
    expect(invocations).toHaveLength(0);
  });

  it("reports a disabled default node", async () => {
    const { rpc, invocations } = stubMcp({ ...STUB_NODE, enabled: 0 }, STUB_NODE.public_id);
    const res = await rpc("tools/call", { name: TOOL_NAME, arguments: {} });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("is disabled");
    expect(invocations).toHaveLength(0);
  });

  it("reports a default node that does not provide the tool and lists the candidates", async () => {
    const { rpc, invocations } = stubMcp({ ...STUB_NODE, capabilities: [] }, STUB_NODE.public_id);
    const res = await rpc("tools/call", { name: TOOL_NAME, arguments: {} });
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain(`Default node ${STUB_NODE.public_id} does not provide tool ${TOOL_NAME}`);
    expect(res.result.content[0].text).toContain(STUB_NODE.public_id);
    expect(invocations).toHaveLength(0);
  });

  it("reports the default node in agentdock_context", async () => {
    const { rpc } = stubMcp(STUB_NODE, STUB_NODE.public_id);
    const res = await rpc("tools/call", { name: "agentdock_context", arguments: {} });
    const structured = res.result.structuredContent;
    expect(structured.default_node).toBe(STUB_NODE.public_id);
    const entry = (structured.nodes as any[]).find((n) => n.node_id === STUB_NODE.public_id);
    expect(entry.is_default).toBe(true);
  });

  it("reports no default node in agentdock_context when none is set", async () => {
    const { rpc } = stubMcp(STUB_NODE, "");
    const res = await rpc("tools/call", { name: "agentdock_context", arguments: {} });
    const structured = res.result.structuredContent;
    expect(structured.default_node).toBe("");
    const entry = (structured.nodes as any[]).find((n) => n.node_id === STUB_NODE.public_id);
    expect(entry.is_default).toBeUndefined();
  });
});
