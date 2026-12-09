import { AppError, json } from "../lib/errors";
import { requireCsrf, requireFullSession } from "./auth";

export const NODE_SETTINGS_PATH = "/v1/settings/nodes";

export interface NodeSettingsNode {
  /** Public id of the node (the id MCP clients pass as `node_id`). */
  node_id: string;
  name: string;
  online: boolean;
  enabled: boolean;
}

export interface NodeSettingsView {
  /** Public id of the default node; empty when none is configured. */
  default_node_id: string;
  nodes: NodeSettingsNode[];
}

/**
 * Admin API for the default node: the node that serves node tools when an MCP
 * client omits `node_id`.
 *
 * GET  /v1/settings/nodes -> the current default and the node directory.
 * POST /v1/settings/nodes -> set (or clear) the default node.
 */
export async function handleNodeSettingsRoute(
  request: Request,
  control: any,
  path: string,
): Promise<Response | null> {
  if (path !== NODE_SETTINGS_PATH) return null;
  const method = request.method.toUpperCase();
  if (method === "GET") {
    await requireFullSession(request, control);
    return json(await nodeSettingsView(control));
  }
  if (method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const body = await readJson(request);
    const requested = body.default_node_id;
    if (typeof requested !== "string") {
      throw new AppError("VALIDATION", "default_node_id must be a string", 400);
    }
    const nodeId = requested.trim();
    if (!nodeId) {
      await control.saveDefaultNodeId("");
    } else {
      // Both the public id and the internal node id are accepted.
      const node = await control.getNode(nodeId);
      if (!node) throw new AppError("UNKNOWN_NODE", `node ${nodeId} not found`, 400);
      await control.saveDefaultNodeId(String(node.public_id));
    }
    return json(await nodeSettingsView(control));
  }
  throw new AppError("METHOD_NOT_ALLOWED", "method not allowed", 405);
}

async function nodeSettingsView(control: any): Promise<NodeSettingsView> {
  const [defaultNodeId, nodes] = await Promise.all([control.defaultNodeId(), control.listNodes()]);
  return {
    default_node_id: String(defaultNodeId ?? ""),
    nodes: (nodes as Record<string, unknown>[]).map((node) => ({
      node_id: String(node.public_id ?? ""),
      name: String(node.name ?? ""),
      online: node.online === 1 || node.online === true,
      enabled: node.enabled === 1 || node.enabled === true,
    })),
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return body && typeof body === "object" ? body : {};
  } catch {
    throw new AppError("INVALID_JSON", "invalid JSON body", 400);
  }
}
