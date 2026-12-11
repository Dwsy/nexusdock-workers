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

let mcpToken = "";
let adminCookie = "";
let csrfToken = "";

async function rpc(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const res = await call("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return res.json() as any;
}
async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const body = await rpc("tools/call", { name, arguments: args });
  return body.result;
}
function adminHeaders(): Record<string, string> {
  return { Cookie: adminCookie, "X-CSRF-Token": csrfToken, Origin: BASE, "Content-Type": "application/json" };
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
  mcpToken = ((await (await call("/v1/settings/mcp-token", { headers: { Cookie: adminCookie } })).json()) as { token: string }).token;
});

it("tools/list publishes all canonical tools with outputSchema", async () => {
  const body = await rpc("tools/list");
  const tools = body.result.tools as Record<string, any>[];
  const names = tools.map((t) => t.name);
  for (const name of ["agentdock_context"]) {
    expect(names).toContain(name);
  }
  for (const t of tools) {
    expect(t).not.toHaveProperty("handler");
    expect(t.inputSchema).toBeTruthy();
    expect(t.outputSchema?.type).toBe("object");
  }
  // Output contract for the fleet tool is the canonical fleet schema, not a bespoke shape.
  const fleet = tools.find((t) => t.name === "agentdock_context")!;
  expect(Object.keys(fleet.outputSchema.properties)).toEqual(["nodes", "shared"]);
});

it("agentdock_context returns the fleet shape with node-local context and shared sections", async () => {
  const testEnv = env as any;
  const control = testEnv.CONTROL.get(testEnv.CONTROL.idFromName("global"));
  const deviceId = "ctx-device-" + Math.random().toString(36).slice(2, 8);
  const { code } = await control.createPairingCode();
  const paired = await control.pair(code, deviceId, "Context Node");
  const nodeId = paired.node.id as string;
  const hello = {
    device_id: deviceId, version: "0.9.0", protocol_version: PROTOCOL_VERSION, os: "linux", arch: "x64",
    capabilities: ["agentdock_context", "workspace_context", "shell"],
    bridge_capabilities: [], tool_contract_hash: "",
    tools: [{
      name: "workspace_context",
      description: "Inspect the node workspace",
      inputSchema: { type: "object", properties: { workdir: { type: "string" } } },
    }],
    ui_resources: [
      { uri: "ui://agentdock/task-progress/v2", contract: "agentdock.task-progress.v2", mimeType: "text/html;profile=mcp-app" },
    ],
  };
  await control.updateHello(nodeId, hello);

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
  client.send(JSON.stringify({ type: MSG.NODE_HELLO, protocol_version: PROTOCOL_VERSION, hello }));
  await readyP;

  // node-local context is relayed from context.local
  const contextP = waitFor(MSG.TOOL_INVOKE);
  const fleetP = tool("agentdock_context", {});
  const invoke = await contextP;
  expect(invoke.operation).toBe("context.local");
  client.send(JSON.stringify({
    type: MSG.TOOL_RESULT, request_id: invoke.request_id,
    result: {
      content: [{ type: "text", text: "ok" }],
      structuredContent: {
        skills: [{ name: "deploy", description: "Deploy helper", file: "skill://deploy", skill_ref: "deploy", source_type: "managed" }],
        dynamic_mcp: [],
        rules: ["node-local rule"],
        warnings: [],
      },
    },
  }));
  const fleet = await fleetP;
  expect(fleet.isError).toBeUndefined();
  const node = (fleet.structuredContent.nodes as any[]).find((n) => n.node_id === paired.node.public_id);
  expect(node).toBeTruthy();
  expect(node.os).toBe("linux");
  expect(node.arch).toBe("x64");
  expect(node.online).toBe(true);
  // Canonical tool names never leak into the node capability list.
  expect(node.capabilities).not.toContain("agentdock_context");
  expect(node.context.skills[0].name).toBe("deploy");
  expect(node.context.rules).toEqual(["node-local rule"]);
  const shared = fleet.structuredContent.shared;
  expect(Array.isArray(shared.rules)).toBe(true);
  expect(shared.rules.length).toBe(0);

  // workspace_context is republished under the Nexus input/output profile.
  const list = await rpc("tools/list");
  const workspaceTool = (list.result.tools as any[]).find((t) => t.name === "workspace_context");
  expect(workspaceTool).toBeTruthy();
  expect(workspaceTool.inputSchema.required).toEqual(["node_id"]);
  expect(workspaceTool.inputSchema.properties.node_id.enum).toEqual([paired.node.public_id]);
  expect(workspaceTool.inputSchema.properties.workdir).toBeTruthy();
  expect(workspaceTool.outputSchema.properties.workspace_root).toBeTruthy();

  // Calling workspace_context routes to the node with node_id stripped.
  const workspaceP = waitFor(MSG.TOOL_INVOKE);
  const workspaceCallP = tool("workspace_context", { node_id: paired.node.public_id, workdir: "/srv/app" });
  const workspaceInvoke = await workspaceP;
  expect(workspaceInvoke.operation).toBe("tool.call");
  expect(workspaceInvoke.arguments.tool).toBe("workspace_context");
  expect(workspaceInvoke.arguments.arguments).toEqual({ workdir: "/srv/app" });
  client.send(JSON.stringify({
    type: MSG.TOOL_RESULT, request_id: workspaceInvoke.request_id,
    result: {
      content: [{ type: "text", text: "ok" }],
      structuredContent: { workdir: "/srv/app", workspace_root: "/srv", instructions: [], workspace_skills: [], warnings: [] },
    },
  }));
  const workspaceResult = await workspaceCallP;
  expect(workspaceResult.structuredContent.workspace_root).toBe("/srv");

  // resources/list advertises Nexus-owned apps plus relayed node apps (deduped by URI).
  const resources = (await rpc("resources/list")).result.resources as any[];
  const uris = resources.map((r) => r.uri);
  expect(uris).toContain("ui://agentdock/context");
  expect(uris).not.toContain("ui://agentdock/workflow");
  expect(uris).toContain("ui://agentdock/task-progress/v2");
  const relayed = resources.find((r) => r.uri === "ui://agentdock/task-progress/v2");
  expect(relayed.mimeType).toBe("text/html;profile=mcp-app");

  // Nexus-owned resource reads render locally.
  const read = await rpc("resources/read", { uri: "ui://agentdock/context" });
  expect(read.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
  expect(read.result.contents[0].text).toContain("ui/initialize");

  // Relay reads through resource.read on the provider node.
  const resourceP = waitFor(MSG.TOOL_INVOKE);
  const relayP = rpc("resources/read", { uri: "ui://agentdock/task-progress/v2" });
  const resourceInvoke = await resourceP;
  expect(resourceInvoke.operation).toBe("resource.read");
  expect(resourceInvoke.arguments.uri).toBe("ui://agentdock/task-progress/v2");
  client.send(JSON.stringify({
    type: MSG.TOOL_RESULT, request_id: resourceInvoke.request_id,
    result: { contents: [{ uri: "ui://agentdock/task-progress/v2", mimeType: "text/html;profile=mcp-app", text: "<p>node app</p>" }] },
  }));
  const relayedRead = await relayP;
  expect(relayedRead.result.contents[0].text).toBe("<p>node app</p>");

  // Unknown resource is a structured resource-not-found error.
  const missing = await rpc("resources/read", { uri: "ui://agentdock/does-not-exist" });
  expect(missing.error.code).toBe(-32002);

  client.close();
});

it("MCP Apps toggle disables resources and tool UI bindings", async () => {
  const off = await call("/v1/settings/mcp", {
    method: "PUT", headers: adminHeaders(), body: JSON.stringify({ mcp_apps_enabled: false }),
  });
  expect(off.status).toBe(200);
  try {
    const resources = (await rpc("resources/list")).result.resources;
    expect(resources).toEqual([]);
    const tools = (await rpc("tools/list")).result.tools as any[];
    expect(tools.find((t) => t.name === "agentdock_context")._meta).toBeUndefined();
  } finally {
    await call("/v1/settings/mcp", {
      method: "PUT", headers: adminHeaders(), body: JSON.stringify({ mcp_apps_enabled: true }),
    });
  }
});
