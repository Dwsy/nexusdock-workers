import { AppError, json } from "../lib/errors";
import { OP } from "../lib/constants";
import {
  MCP_PROTOCOL_VERSION,
  RPC_ERRORS,
  ok,
  fail,
  toolTextResult,
  toolErrorResult,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ToolDefinition,
  type ToolContext,
  type ToolResult,
} from "../lib/mcp";

/** Nexus-owned tools. Recall/Workflow tools get real data in P5. */
const NEXUS_TOOLS: ToolDefinition[] = [
  {
    name: "agentdock_context",
    title: "AgentDock fleet context",
    description: "Aggregated context of all enabled AgentDock nodes: capabilities, online status, and node IDs for routing tools.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    handler: async (_args, ctx) => {
      const nodes: any[] = await ctx.control.listNodes();
      const fleet = nodes.map((n) => ({
        id: n.id,
        name: n.name,
        online: n.online === 1,
        version: n.version,
        capabilities: n.capabilities,
      }));
      return toolTextResult({ nodes: fleet, note: "Use node_id to route node tools via tools/call." });
    },
  },
  {
    name: "recall_search",
    title: "Search shared recall",
    description: "Search the shared Recall workspace by keyword. (Backed by Recall DO from P5.)",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, prefix: { type: "string" }, max_results: { type: "number" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
    handler: async (args, ctx) => {
      const recall = (ctx.env as any).RECALL?.get((ctx.env as any).RECALL.idFromName("global"));
      if (!recall || typeof recall.search !== "function") return toolTextResult({ results: [], note: "recall backend pending" });
      const results = await recall.search(String(args.query ?? ""), {
        prefix: args.prefix as string | undefined,
        maxResults: (args.max_results as number) ?? 20,
      });
      return toolTextResult(results);
    },
  },
  {
    name: "workflow_template_manage",
    title: "Manage workflow templates",
    description: "Publish, list, match, and read reusable workflow templates. (Backed by Recall DO from P5.)",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["list", "match", "get"] }, goal: { type: "string" } },
      required: ["action"],
    },
    handler: async (args, ctx) => {
      const recall = (ctx.env as any).RECALL?.get((ctx.env as any).RECALL.idFromName("global"));
      if (!recall || typeof recall.workflow !== "function") return toolTextResult({ templates: [], note: "workflow backend pending" });
      return toolTextResult(await recall.workflow(String(args.action ?? "list"), args));
    },
  },
  {
    name: "private_note_manage",
    title: "Manage private notes",
    description: "Search/read/write private notes (metadata-only search; body never returned by search). (P5.)",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["search", "read", "status"] }, query: { type: "string" } },
      required: ["action"],
    },
    handler: async () => toolTextResult({ notes: [], note: "private-notes backend pending" }),
  },
];

/**
 * Handle a single MCP JSON-RPC request. Returns the JSON-RPC response object.
 * Notifications (no id) return null.
 */
export async function handleMcpRpc(
  body: unknown,
  env: any,
  control: any,
  requestId: string,
  session?: { userId: string; username: string },
): Promise<JsonRpcResponse | null> {
  if (!body || typeof body !== "object") return fail(null, RPC_ERRORS.INVALID_REQUEST, "invalid request");
  const req = body as JsonRpcRequest;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return fail(req.id ?? null, RPC_ERRORS.INVALID_REQUEST, "invalid request");
  }
  const id = req.id ?? null;
  const isNotification = req.id === undefined;

  // notifications/initialized etc. — acknowledge with no response.
  if (req.method.startsWith("notifications/")) return null;

  const result = await dispatch(req.method, req.params ?? {}, id, env, control, requestId, session);
  if (isNotification) return null;
  return result;
}

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  id: string | number | null,
  env: any,
  control: any,
  requestId: string,
  session?: { userId: string; username: string },
): Promise<JsonRpcResponse> {
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: "nexusdock", version: "0.1.0-workers" },
        instructions: "NexusDock routes tools to connected AgentDock nodes. Pass node_id to node tools.",
      });
    case "ping":
      return ok(id, {});
    case "tools/list": {
      return ok(id, { tools: [...NEXUS_TOOLS.map(({ handler, ...t }) => t), ...(await projectNodeTools(control))] });
    }
    case "resources/list":
      return ok(id, { resources: [] });
    case "tools/call": {
      const name = params.name as string;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      if (!name) return fail(id, RPC_ERRORS.INVALID_PARAMS, "tool name required");

      const tool = NEXUS_TOOLS.find((t) => t.name === name);
      if (tool?.handler) {
        try {
          const ctx: ToolContext = { session, requestId, env, control };
          const res = await tool.handler(args, ctx);
          return ok(id, res);
        } catch (e) {
          return ok(id, toolErrorResult(e instanceof Error ? e.message : "tool error"));
        }
      }

      // Dynamic node tool: arguments.node_id selects the node; route via NodeDO.
      const nodeId = args.node_id as string;
      if (!nodeId) return ok(id, toolErrorResult(`Unknown tool "${name}" and no node_id provided.`));
      const node: any = await control.getNode(nodeId);
      if (!node) return ok(id, toolErrorResult(`Node ${nodeId} not found.`));
      const capabilities: string[] = Array.isArray(node.capabilities) ? node.capabilities : [];
      if (!capabilities.includes(name)) return ok(id, toolErrorResult(`Node ${nodeId} does not provide tool ${name}.`));

      const cleanArgs = { ...args };
      delete cleanArgs.node_id;
      try {
        const stub = env.NODE.get(env.NODE.idFromName(nodeId));
        const traceparent = (env as any).__traceparent as string | undefined;
        const res = await stub.invoke(OP.TOOL_CALL, { tool: name, arguments: cleanArgs }, { traceparent });
        return ok(id, normalizeNodeToolResult(res));
      } catch (e) {
        return ok(id, toolErrorResult(e instanceof Error ? e.message : "node tool call failed"));
      }
    }
    case "resources/read":
      return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, "no resources available");
    default:
      return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, `method "${method}" not found`);
  }
}

interface NodeToolGroup {
  nodeId: string;
  nodeName: string;
  tools: Record<string, unknown>[];
}

/**
 * Project node-published tool descriptors into MCP tool definitions.
 * Same-named tools from several nodes collapse into one definition whose
 * `node_id` enum lists every provider, so a client can discover and route them.
 * Names owned by Nexus itself always win (the node copy is dropped).
 */
async function projectNodeTools(control: any): Promise<ToolDefinition[]> {
  const groups: NodeToolGroup[] = await control.listNodeTools();
  const merged = new Map<string, { def: Record<string, unknown>; nodeIds: string[] }>();
  for (const group of groups) {
    for (const tool of group.tools) {
      const name = typeof tool?.name === "string" ? tool.name : "";
      if (!name || NEXUS_TOOLS.some((n) => n.name === name)) continue;
      const existing = merged.get(name);
      if (existing) {
        if (!existing.nodeIds.includes(group.nodeId)) existing.nodeIds.push(group.nodeId);
      } else {
        merged.set(name, { def: tool, nodeIds: [group.nodeId] });
      }
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { def, nodeIds }]) => {
      const inputSchema = isPlainObject(def.inputSchema)
        ? JSON.parse(JSON.stringify(def.inputSchema)) as Record<string, unknown>
        : { type: "object", properties: {} };
      const properties = isPlainObject(inputSchema.properties) ? { ...inputSchema.properties } : {};
      properties.node_id = {
        type: "string",
        enum: [...nodeIds],
        description: "AgentDock node that provides this tool.",
      };
      inputSchema.type = inputSchema.type ?? "object";
      inputSchema.properties = properties;
      const required = Array.isArray(inputSchema.required)
        ? (inputSchema.required as unknown[]).filter((r) => r !== "node_id")
        : [];
      inputSchema.required = [...required, "node_id"];
      return {
        name,
        title: typeof def.title === "string" ? def.title : undefined,
        description: typeof def.description === "string" ? def.description : "",
        inputSchema,
        annotations: isPlainObject(def.annotations) ? def.annotations : undefined,
        nodeTool: true,
      } satisfies ToolDefinition;
    });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize a node's tool.call result into MCP tool result shape. */function normalizeNodeToolResult(res: unknown): ToolResult {
  if (res && typeof res === "object" && "content" in res) return res as ToolResult;
  return toolTextResult(res);
}
