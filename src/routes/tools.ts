import { AppError, json } from "../lib/errors";
import { TOOL_PRESENTATIONS } from "../lib/mcp-contract";
import {
  DEFAULT_TOOL_PROFILE,
  applyToolProfileAction,
  isToolEnabled,
  type ToolProfileAction,
  type ToolProfileState,
} from "../lib/tool-profiles";
import { requireCsrf, requireFullSession } from "./auth";

export const TOOLS_PATH = "/v1/settings/tools";

export interface ToolPolicyTool {
  name: string;
  title?: string;
  /** "nexus" for Nexus-owned tools, "node" for tools published by a node. */
  source: "nexus" | "node";
  /** Names of the nodes publishing this tool (Nexus-owned tools may have some too). */
  nodes: string[];
  /** Whether the tool is currently published by Nexus or an enabled node. */
  available: boolean;
  /** Whether the current policy exposes it to MCP clients. */
  enabled: boolean;
}

export interface ToolPolicyView {
  active_profile: string;
  profiles: string[];
  tools: ToolPolicyTool[];
}

/**
 * Admin API for the cloud-side tool policy.
 *
 * GET  /v1/settings/tools -> the current policy and the tool registry.
 * POST /v1/settings/tools -> one action: toggle / save / activate.
 */
export async function handleToolsRoute(
  request: Request,
  control: any,
  path: string,
): Promise<Response | null> {
  if (path !== TOOLS_PATH) return null;
  const method = request.method.toUpperCase();
  if (method === "GET") {
    await requireFullSession(request, control);
    return json(await toolPolicyView(control));
  }
  if (method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const body = await readJson(request);
    const action = decodeToolProfileAction(body);
    const registry = await toolRegistry(control);
    const current: ToolProfileState = await control.toolProfileState();
    const applied = applyToolProfileAction(current, action, registry.map((tool) => tool.name));
    if (!applied.ok) {
      throw new AppError(applied.error.code, applied.error.message, 400);
    }
    if (applied.changed) await control.saveToolProfileState(applied.state);
    return json(await toolPolicyView(control));
  }
  throw new AppError("METHOD_NOT_ALLOWED", "method not allowed", 405);
}

async function toolPolicyView(control: any): Promise<ToolPolicyView> {
  const [state, registry] = await Promise.all([control.toolProfileState(), toolRegistry(control)]);
  return {
    active_profile: state.active_profile,
    profiles: [DEFAULT_TOOL_PROFILE, ...Object.keys(state.profiles).sort()],
    tools: registry.map((tool) => ({ ...tool, enabled: isToolEnabled(state, tool.name) })),
  };
}

/**
 * The tool registry as it looks right now: Nexus-owned canonical tools plus
 * every tool published by an enabled node. Node tools are merged by name, the
 * same way the MCP `tools/list` projection merges them.
 *
 * `available` means "reachable right now": Nexus-owned tools always are, a node
 * tool only while one of the nodes publishing it is online.
 */
async function toolRegistry(control: any): Promise<Omit<ToolPolicyTool, "enabled">[]> {
  const entries = new Map<string, Omit<ToolPolicyTool, "enabled">>();
  for (const presentation of TOOL_PRESENTATIONS) {
    entries.set(presentation.name, {
      name: presentation.name,
      title: presentation.title,
      source: "nexus",
      nodes: [],
      available: true,
    });
  }
  const [groups, nodes] = await Promise.all([control.listNodeTools(), control.listNodes()]);
  const online = new Set<string>();
  for (const node of nodes as Record<string, unknown>[]) {
    if (node.online === 1 || node.online === true) online.add(String(node.public_id ?? ""));
  }
  for (const group of groups) {
    for (const tool of group.tools) {
      const name = typeof tool?.name === "string" ? tool.name : "";
      if (!name) continue;
      const reachable = online.has(group.publicId);
      const existing = entries.get(name);
      if (existing) {
        // Nexus-owned names win the listing, but the node still provides it.
        if (!existing.nodes.includes(group.nodeName)) existing.nodes.push(group.nodeName);
        continue;
      }
      entries.set(name, {
        name,
        title: typeof tool.title === "string" ? tool.title : undefined,
        source: "node",
        nodes: [group.nodeName],
        available: reachable,
      });
    }
  }
  // A tool provided by several nodes is reachable when any of them is online.
  for (const group of groups) {
    if (!online.has(group.publicId)) continue;
    for (const tool of group.tools) {
      const name = typeof tool?.name === "string" ? tool.name : "";
      const entry = entries.get(name);
      if (entry && entry.source === "node") entry.available = true;
    }
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function decodeToolProfileAction(body: Record<string, unknown>): ToolProfileAction {
  const action = body.action;
  const name = body.name;
  if (typeof action !== "string" || typeof name !== "string") {
    throw new AppError("TOOL_PROFILE_INVALID", "action and name must be strings", 400);
  }
  switch (action) {
    case "toggle": {
      if (typeof body.enabled !== "boolean") {
        throw new AppError("TOOL_PROFILE_INVALID", "toggle requires a boolean enabled", 400);
      }
      return { action: "toggle", name, enabled: body.enabled };
    }
    case "save": {
      if (body.replace !== undefined && typeof body.replace !== "boolean") {
        throw new AppError("TOOL_PROFILE_INVALID", "replace must be a boolean", 400);
      }
      return { action: "save", name, replace: body.replace === true };
    }
    case "activate":
      return { action: "activate", name };
    default:
      throw new AppError("TOOL_PROFILE_INVALID", "action must be toggle, save or activate", 400);
  }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return body && typeof body === "object" ? body : {};
  } catch {
    throw new AppError("INVALID_JSON", "invalid JSON body", 400);
  }
}
