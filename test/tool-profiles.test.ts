import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import worker from "../src/index";
import type { Env } from "../src/do/ControlDO";
import { handleMcpRpc } from "../src/routes/mcp";
import {
  DEFAULT_TOOL_PROFILE,
  applyToolProfileAction,
  defaultToolProfileState,
  isToolEnabled,
  parseToolProfileState,
  serializeToolProfileState,
  validToolProfileName,
  type ToolProfileState,
} from "../src/lib/tool-profiles";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";
const CANONICAL = [
  "agentdock_context",
  "recall_search",
  "recall_read",
  "recall_write",
  "recall_maintain",
  "private_note_manage",
  "workflow_template_manage",
];

function ctx(): ExecutionContext {
  return {} as ExecutionContext;
}
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}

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
});

afterAll(async () => {
  // Leave the shared DO storage on the default policy for the other suites.
  try {
    await policyAction({ action: "activate", name: "default" });
  } catch {
    // the session may already be gone; the policy stays as the last test left it
  }
});

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { Cookie: adminCookie, Origin: BASE, "Content-Type": "application/json", ...extra };
}

async function policyAction(body: Record<string, unknown>): Promise<Response> {
  return call("/v1/settings/tools", {
    method: "POST",
    headers: adminHeaders({ "X-CSRF-Token": adminCsrf }),
    body: JSON.stringify(body),
  });
}

async function readView(): Promise<{
  active_profile: string;
  profiles: string[];
  tools: { name: string; title?: string; source: string; nodes: string[]; available: boolean; enabled: boolean }[];
}> {
  const res = await call("/v1/settings/tools", { headers: { Cookie: adminCookie } });
  expect(res.status).toBe(200);
  return res.json() as any;
}

/**
 * A synthetic node that publishes one tool. The descriptor is shaped like a
 * real node.hello payload so the MCP projection treats it like any other.
 */
async function insertSyntheticNode(nodeId: string, descriptors: unknown[]): Promise<void> {
  const { CONTROL } = env as unknown as Env;
  const control = CONTROL.get(CONTROL.idFromName("global"));
  await runInDurableObject(control, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT OR REPLACE INTO agentdock_devices(id, device_id, name, enabled, version, created_at, updated_at) VALUES(?,?,?,1,'0.9.0','2026-01-01','2026-01-01')",
      nodeId,
      nodeId,
      "policy-node",
    );
    sql.exec("INSERT OR REPLACE INTO agentdock_node_public_ids(node_id) VALUES(?)", nodeId);
    sql.exec(
      "INSERT OR REPLACE INTO agentdock_tool_contracts(node_id, descriptors_json, updated_at) VALUES(?,?,'2026-01-01')",
      nodeId,
      JSON.stringify(descriptors),
    );
  });
}

async function removeSyntheticNode(nodeId: string): Promise<void> {
  const { CONTROL } = env as unknown as Env;
  const control = CONTROL.get(CONTROL.idFromName("global"));
  await runInDurableObject(control, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec("DELETE FROM agentdock_tool_contracts WHERE node_id = ?", nodeId);
    sql.exec("DELETE FROM agentdock_node_public_ids WHERE node_id = ?", nodeId);
    sql.exec("DELETE FROM agentdock_devices WHERE id = ?", nodeId);
  });
}

describe("tool policy state", () => {
  it("starts on the default profile with everything enabled", () => {
    const state = defaultToolProfileState();
    expect(state.active_profile).toBe(DEFAULT_TOOL_PROFILE);
    expect(isToolEnabled(state, "recall_write")).toBe(true);
  });

  it("leaving the default profile materialises the registry as an allow-list", () => {
    const state = defaultToolProfileState();
    const applied = applyToolProfileAction(state, { action: "toggle", name: "recall_write", enabled: false }, CANONICAL);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.changed).toBe(true);
    expect(applied.state.active_profile).toBe("");
    expect(applied.state.selected).toEqual(CANONICAL.filter((n) => n !== "recall_write"));
    expect(isToolEnabled(applied.state, "recall_write")).toBe(false);
    expect(isToolEnabled(applied.state, "recall_search")).toBe(true);
  });

  it("toggling back on adds the tool to the allow-list", () => {
    const off = applyToolProfileAction(
      defaultToolProfileState(),
      { action: "toggle", name: "recall_write", enabled: false },
      CANONICAL,
    );
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    const on = applyToolProfileAction(off.state, { action: "toggle", name: "recall_write", enabled: true }, CANONICAL);
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(on.state.selected).toContain("recall_write");
    expect(on.state.selected).toHaveLength(CANONICAL.length);
  });

  it("keeps dormant names — a tool whose node is offline stays selected", () => {
    const state: ToolProfileState = {
      active_profile: "",
      selected: ["offline_node_tool", "recall_search"],
      profiles: {},
    };
    const applied = applyToolProfileAction(state, { action: "toggle", name: "recall_search", enabled: false }, CANONICAL);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.state.selected).toEqual(["offline_node_tool"]);
  });

  it("saves a profile from the current combination and activates it", () => {
    const off = applyToolProfileAction(
      defaultToolProfileState(),
      { action: "toggle", name: "recall_write", enabled: false },
      CANONICAL,
    );
    expect(off.ok).toBe(true);
    if (!off.ok) return;
    const saved = applyToolProfileAction(off.state, { action: "save", name: "readonly" }, CANONICAL);
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.state.active_profile).toBe("readonly");
    expect(saved.state.profiles.readonly).toEqual(off.state.selected);

    // Saving the same name again needs an explicit replace.
    const again = applyToolProfileAction(saved.state, { action: "save", name: "readonly" }, CANONICAL);
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.error.code).toBe("TOOL_PROFILE_EXISTS");
    const replaced = applyToolProfileAction(saved.state, { action: "save", name: "readonly", replace: true }, CANONICAL);
    expect(replaced.ok).toBe(true);

    // Activating default restores the registry selection.
    const activated = applyToolProfileAction(saved.state, { action: "activate", name: DEFAULT_TOOL_PROFILE }, CANONICAL);
    expect(activated.ok).toBe(true);
    if (!activated.ok) return;
    expect(activated.state.active_profile).toBe(DEFAULT_TOOL_PROFILE);
    expect(activated.state.selected).toEqual([]);
    expect(isToolEnabled(activated.state, "recall_write")).toBe(true);
  });

  it("rejects unknown actions, unknown tools and reserved profile names", () => {
    const state = defaultToolProfileState();
    const unknownTool = applyToolProfileAction(state, { action: "toggle", name: "nope", enabled: false }, CANONICAL);
    expect(unknownTool.ok).toBe(false);
    if (!unknownTool.ok) expect(unknownTool.error.code).toBe("TOOL_NOT_FOUND");

    const reserved = applyToolProfileAction(state, { action: "save", name: "default" }, CANONICAL);
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.error.code).toBe("TOOL_PROFILE_RESERVED");

    const missing = applyToolProfileAction(state, { action: "activate", name: "ghost" }, CANONICAL);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("TOOL_PROFILE_NOT_FOUND");
  });

  it("validates profile names", () => {
    expect(validToolProfileName("readonly")).toBe(true);
    expect(validToolProfileName("")).toBe(false);
    expect(validToolProfileName(" leading")).toBe(false);
    expect(validToolProfileName("with\u0000null")).toBe(false);
    expect(validToolProfileName("x".repeat(129))).toBe(false);
  });

  it("round-trips through the persisted shape and rejects broken payloads", () => {
    const state = defaultToolProfileState();
    expect(parseToolProfileState(serializeToolProfileState(state))).toEqual(state);
    expect(parseToolProfileState(null)).toEqual(state);
    expect(parseToolProfileState("not json")).toBeNull();
    expect(parseToolProfileState(JSON.stringify({ version: 99, active_profile: "default", selected: [], profiles: {} }))).toBeNull();
    // The default profile must not carry an explicit selection.
    expect(parseToolProfileState(JSON.stringify({ version: 1, active_profile: "default", selected: ["x"], profiles: {} }))).toBeNull();
  });
});

describe("MCP tool policy enforcement", () => {
  const stubControl = {
    listNodeTools: async () => [],
    toolProfileState: async () => defaultToolProfileState(),
  };

  async function rpc(method: string, params: Record<string, unknown>, policy?: ToolProfileState) {
    const res = await handleMcpRpc(
      { jsonrpc: "2.0", id: 1, method, params },
      {},
      stubControl,
      "req-test",
      undefined,
      BASE,
      { appsEnabled: false, toolProfiles: policy },
    );
    return res as any;
  }

  const strict: ToolProfileState = {
    active_profile: "",
    selected: ["recall_search"],
    profiles: {},
  };

  it("hides disabled tools from tools/list", async () => {
    const res = await rpc("tools/list", {}, strict);
    const names = (res.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(["recall_search"]);
  });

  it("lists every tool when the default profile is active", async () => {
    const res = await rpc("tools/list", {}, defaultToolProfileState());
    const names = (res.result.tools as { name: string }[]).map((t) => t.name);
    for (const name of CANONICAL) expect(names).toContain(name);
  });

  it("rejects a call to a disabled tool", async () => {
    const res = await rpc("tools/call", { name: "recall_write", arguments: {} }, strict);
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("disabled by the Nexus tool policy");
  });
});

describe("tool policy admin API", () => {
  it("requires a session", async () => {
    const res = await call("/v1/settings/tools");
    expect(res.status).toBe(401);
  });

  it("rejects a write without CSRF", async () => {
    const res = await call("/v1/settings/tools", {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "toggle", name: "recall_write", enabled: false }),
    });
    expect(res.status).toBe(403);
  });

  it("lists the tool registry with the current policy", async () => {
    const res = await call("/v1/settings/tools", { headers: { Cookie: adminCookie } });
    expect(res.status).toBe(200);
    const view = (await res.json()) as {
      active_profile: string;
      profiles: string[];
      tools: { name: string; source: string; enabled: boolean; available: boolean; nodes: string[] }[];
    };
    expect(view.profiles[0]).toBe(DEFAULT_TOOL_PROFILE);
    for (const name of CANONICAL) {
      const tool = view.tools.find((t) => t.name === name);
      expect(tool, name).toBeTruthy();
      expect(tool!.source).toBe("nexus");
      expect(tool!.available).toBe(true);
      expect(tool!.enabled).toBe(true);
    }
  });

  it("toggles a tool off and back on", async () => {
    try {
      const off = await policyAction({ action: "toggle", name: "recall_write", enabled: false });
      expect(off.status).toBe(200);
      const offView = (await off.json()) as { active_profile: string; tools: { name: string; enabled: boolean }[] };
      expect(offView.active_profile).toBe("");
      expect(offView.tools.find((t) => t.name === "recall_write")!.enabled).toBe(false);

      // The change is persisted, not just echoed back.
      const again = await call("/v1/settings/tools", { headers: { Cookie: adminCookie } });
      const againView = (await again.json()) as { tools: { name: string; enabled: boolean }[] };
      expect(againView.tools.find((t) => t.name === "recall_write")!.enabled).toBe(false);
    } finally {
      const on = await policyAction({ action: "toggle", name: "recall_write", enabled: true });
      expect(on.status).toBe(200);
      const onView = (await on.json()) as { tools: { name: string; enabled: boolean }[] };
      expect(onView.tools.find((t) => t.name === "recall_write")!.enabled).toBe(true);
      // Editing a tool drops the saved profile, so hand the default back.
      await policyAction({ action: "activate", name: "default" });
    }
  });

  it("rejects malformed actions", async () => {
    const bad = await policyAction({ action: "nope", name: "x" });
    expect(bad.status).toBe(400);
    const reserved = await policyAction({ action: "save", name: "default" });
    expect(reserved.status).toBe(400);
    const missingFlag = await policyAction({ action: "toggle", name: "recall_write" });
    expect(missingFlag.status).toBe(400);
  });

  it("manages node tools by name and keeps the selection when the node disappears", async () => {
    const nodeId = "dev_tool_policy";
    await policyAction({ action: "activate", name: "default" });
    await insertSyntheticNode(nodeId, [{
      name: "node_only_tool",
      title: "Node only tool",
      description: "Published by the node only.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: { type: "object", properties: {} },
    }]);
    try {
      const view = await readView();
      const tool = view.tools.find((t) => t.name === "node_only_tool");
      expect(tool).toBeTruthy();
      expect(tool!.source).toBe("node");
      expect(tool!.title).toBe("Node only tool");
      expect(tool!.nodes).toContain("policy-node");
      // The synthetic node never goes online, so the tool is not reachable.
      expect(tool!.available).toBe(false);
      expect(tool!.enabled).toBe(true);

      const off = await policyAction({ action: "toggle", name: "node_only_tool", enabled: false });
      expect(off.status).toBe(200);
      const offView = (await off.json()) as { tools: { name: string; enabled: boolean }[] };
      expect(offView.tools.find((t) => t.name === "node_only_tool")!.enabled).toBe(false);

      // The node goes away: the tool leaves the registry, the selection stays.
      await removeSyntheticNode(nodeId);
      const after = await readView();
      expect(after.tools.find((t) => t.name === "node_only_tool")).toBeFalsy();
    } finally {
      await removeSyntheticNode(nodeId);
      await policyAction({ action: "activate", name: "default" });
    }
  });
});
