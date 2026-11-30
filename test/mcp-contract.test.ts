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
  for (const name of [
    "agentdock_context", "recall_search", "recall_read", "recall_write",
    "recall_maintain", "private_note_manage", "workflow_template_manage",
  ]) {
    expect(names).toContain(name);
  }
  for (const t of tools) {
    expect(t).not.toHaveProperty("handler");
    expect(t.inputSchema).toBeTruthy();
    expect(t.outputSchema?.type).toBe("object");
  }
  const recallWrite = tools.find((t) => t.name === "recall_write")!;
  expect(recallWrite.inputSchema.required).toEqual(["target", "action"]);
  expect(recallWrite.inputSchema.additionalProperties).toBe(false);
  expect(recallWrite.annotations.readOnlyHint).toBe(false);
  expect(recallWrite._meta.ui.resourceUri).toBe("ui://agentdock/recall");

  const privateNote = tools.find((t) => t.name === "private_note_manage")!;
  expect(privateNote.inputSchema.properties.action.enum).toEqual(
    ["search", "read", "write", "delete", "status", "maintain"],
  );
  const workflow = tools.find((t) => t.name === "workflow_template_manage")!;
  expect(workflow.inputSchema.properties.action.enum).toEqual(
    ["publish", "retire", "list", "get", "get_many", "match", "vector_index"],
  );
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
      { uri: "ui://agentdock/workflow", contract: "agentdock.workflow.v1", mimeType: "text/html;profile=mcp-app" },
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
        workflow_templates: [],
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
  expect(shared.rules.length).toBe(4);
  expect(shared.recall).toHaveProperty("enabled");
  expect(Array.isArray(shared.workflow_templates)).toBe(true);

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
  expect(uris).toContain("ui://agentdock/workflow");
  expect(uris).toContain("ui://agentdock/task-progress/v2");
  expect(uris.filter((u) => u === "ui://agentdock/workflow")).toHaveLength(1);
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
    expect(tools.find((t) => t.name === "recall_write")._meta).toBeUndefined();
  } finally {
    await call("/v1/settings/mcp", {
      method: "PUT", headers: adminHeaders(), body: JSON.stringify({ mcp_apps_enabled: true }),
    });
  }
});

it("recall_write/recall_read/recall_maintain operate on RecallDO", async () => {
  const path = `recall/docs/inbox/mcp-parity-${Math.random().toString(36).slice(2, 8)}.md`;
  const create = await tool("recall_write", {
    target: "markdown", action: "create", path,
    content: "---\ntitle: Parity Note\n---\nvalue: old\nConnector leak here\n",
  });
  expect(create.isError).toBeUndefined();
  expect(create.structuredContent.recall.path).toBe(path);
  expect(create.structuredContent.recall_endpoint).toBeTruthy();

  // recall_search decorates hits with the citation identity fields the contract requires.
  const search = await tool("recall_search", { query: "Parity", kind: "markdown" });
  expect(search.structuredContent.recall_kind).toBe("markdown");
  const hit = (search.structuredContent.results as any[]).find((r) => r.id === path);
  expect(hit).toBeTruthy();
  expect(hit.title).toBe("Parity Note");
  expect(hit.url).toContain("recall/library");
  expect(hit.url).toContain("path=");

  // Confirmed delete is required; an unconfirmed one returns a confirmation error.
  const unconfirmedDelete = await tool("recall_write", {
    target: "markdown", action: "delete", path, confirmed: false,
  });
  expect(unconfirmedDelete.isError).toBe(true);
  expect(unconfirmedDelete.content[0].text).toContain("CONFIRMATION_NEEDED");

  const diff = await tool("recall_write", {
    target: "markdown", action: "diff", path, content: "---\ntitle: Parity Note\n---\nvalue: new\nConnector leak here\n",
  });
  expect(diff.structuredContent.changed).toBe(true);
  expect(diff.structuredContent.diff).toContain("+++ " + path);
  expect(diff.structuredContent.diff).toContain("-value: old");

  const append = await tool("recall_write", {
    target: "markdown", action: "append", path, append: "appended line\n", confirmed: true,
  });
  expect(append.isError).toBeUndefined();

  const updateFact = await tool("recall_write", {
    target: "markdown", action: "update_fact", path, key: "value", value: "newer", confirmed: true,
  });
  expect(updateFact.structuredContent.written).toBe(true);
  expect(updateFact.structuredContent.updates[0]).toMatchObject({ key: "value", changed: true });

  const read = await tool("recall_read", { path, include_raw: true });
  expect(read.structuredContent.recall.path).toBe(path);
  // Go `UpdateMarkdownFacts` keeps the existing separator, so "value: old" becomes "value:newer".
  expect(read.structuredContent.recall.body).toContain("value:newer");
  expect(read.structuredContent.recall.raw_content).toContain("title: Parity Note");
  expect(read.structuredContent.recall.raw_content).toContain("appended line");

  const withoutRaw = await tool("recall_read", { path });
  expect(withoutRaw.structuredContent.recall.raw_content).toBeUndefined();

  // Card writes without confirmation only preview a capture plan.
  const cardPlan = await tool("recall_write", {
    target: "card", action: "plan", title: "MCP card plan",
    content: "Drain the queue before restarting the worker so no message is lost.",
  });
  expect(cardPlan.structuredContent.dry_run).toBe(true);
  expect(cardPlan.structuredContent.capture_plan.needs_review).toBe(true);
  expect(cardPlan.structuredContent.card.path.startsWith("recall/managed/cards/")).toBe(true);

  const privatePath = await tool("recall_read", { path: "private-notes/secret.md" });
  expect(privatePath.isError).toBe(true);

  const list = await tool("recall_maintain", { action: "list", prefix: "recall/docs/inbox/" });
  expect(list.structuredContent.recall_action).toBe("list");
  expect((list.structuredContent.entries as any[]).some((e) => e.path === path)).toBe(true);

  const lint = await tool("recall_maintain", { action: "lint", terms: ["Connector"], prefix: "recall/docs/inbox/" });
  expect(lint.structuredContent.terms).toEqual(["Connector"]);
  expect(lint.structuredContent.findings.some((f: any) => f.path === path)).toBe(true);

  const status = await tool("recall_maintain", { action: "embedding_status" });
  expect(status.structuredContent).toHaveProperty("enabled");

  const reindex = await tool("recall_maintain", { action: "reindex" });
  expect(reindex.isError).toBe(true);
  expect(reindex.content[0].text).toContain("EMBEDDING_REINDEX_UNSUPPORTED");

  const removed = await tool("recall_write", {
    target: "markdown", action: "delete", path, confirmed: true,
  });
  expect(removed.structuredContent.deleted).toBe(true);
});

it("private_note_manage covers all six actions without leaking bodies on search", async () => {
  const path = "mcp/secrets/prod-api.md";
  const write = await tool("private_note_manage", {
    action: "write", path, content: "---\ntitle: Prod API\nsummary: credentials\ncategory: secrets\ntags: [prod]\n---\nTOKEN_BODY_98765",
    confirmed: true, overwrite: true,
  });
  expect(write.isError).toBeUndefined();
  expect(write.structuredContent.written).toBe(true);
  expect(write.structuredContent.encrypted).toBe(true);
  expect(write.structuredContent.private_note_store).toBe("NexusDock Private Notes");

  const search = await tool("private_note_manage", { action: "search", query: "Prod API" });
  const serialized = JSON.stringify(search.structuredContent);
  expect(serialized).toContain("Prod API");
  expect(serialized).not.toContain("TOKEN_BODY_98765");
  expect(search.structuredContent.metadata_only).toBe(true);

  const read = await tool("private_note_manage", { action: "read", path: "private-notes/" + path });
  expect(read.structuredContent.content).toContain("TOKEN_BODY_98765");
  expect(read.structuredContent.contains_secret).toBe(true);

  const status = await tool("private_note_manage", { action: "status", status_action: "list" });
  expect(status.structuredContent.action).toBe("status");
  expect(status.structuredContent.notes_count).toBeGreaterThan(0);
  expect(Array.isArray(status.structuredContent.notes)).toBe(true);

  const maintain = await tool("private_note_manage", { action: "maintain", maintenance_action: "init" });
  expect(maintain.structuredContent.identity_created).toBe(false);
  expect(maintain.structuredContent.algorithm).toBe("AES-GCM-256");

  const badMaintain = await tool("private_note_manage", { action: "maintain", maintenance_action: "nope" });
  expect(badMaintain.isError).toBe(true);

  const remove = await tool("private_note_manage", { action: "delete", path: "private-notes/" + path, confirmed: true });
  expect(remove.isError).toBeUndefined();
  expect(remove.structuredContent.deleted_plaintext).toBe(true);
});

it("workflow_template_manage supports publish/get_many and reports the missing vector index", async () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  const template = (id: string) => ({
    id, version: "1.0.0", title: `Template ${id}`,
    match: { keywords: ["deploy"], type: "deploy", devices: [] },
    steps: [{ id: "s1", title: "Step one" }],
    completion_conditions: [{ id: "c1", description: "done" }],
  });
  const first = await tool("workflow_template_manage", { action: "publish", template: template(`parity-a-${suffix}`) });
  expect(first.isError).toBeUndefined();
  expect(first.structuredContent.template_id).toBe(`parity-a-${suffix}`);

  const second = await tool("workflow_template_manage", { action: "publish", template: template(`parity-b-${suffix}`) });
  expect(second.structuredContent.template_id).toBe(`parity-b-${suffix}`);

  const many = await tool("workflow_template_manage", {
    action: "get_many", template_ids: [`parity-a-${suffix}`, `parity-b-${suffix}`],
  });
  expect(many.structuredContent.composition_required).toBe(true);
  expect(many.structuredContent.count).toBe(2);
  expect(many.structuredContent.next_required_action).toContain("Combine these templates");

  const get = await tool("workflow_template_manage", { action: "get", template_id: `parity-a-${suffix}` });
  expect(get.structuredContent.template.status).toBe("active");

  const list = await tool("workflow_template_manage", { action: "list", template_status: "active" });
  expect((list.structuredContent.templates as any[]).some((t) => t.id === `parity-a-${suffix}`)).toBe(true);

  const match = await tool("workflow_template_manage", { action: "match", goal: "deploy the service" });
  expect(match._meta.ui.resourceUri).toBe("ui://agentdock/workflow");
  expect(Array.isArray(match.structuredContent.candidates)).toBe(true);

  const vectorIndex = await tool("workflow_template_manage", { action: "vector_index" });
  expect(vectorIndex.isError).toBe(true);
  expect(vectorIndex.content[0].text).toContain("WORKFLOW_VECTOR_INDEX_UNSUPPORTED");

  const retire = await tool("workflow_template_manage", {
    action: "retire", template_id: `parity-a-${suffix}`, template_version: "1.0.0",
  });
  expect(retire.structuredContent.template_summary.status).toBe("retired");

  const badGetMany = await tool("workflow_template_manage", { action: "get_many", template_ids: [`parity-b-${suffix}`] });
  expect(badGetMany.isError).toBe(true);
});
