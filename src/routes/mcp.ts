import type { NodeRecord } from "../do/ControlDO";
import { AppError } from "../lib/errors";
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
  type McpRequestMeta,
  type ToolDefinition,
  type ToolContext,
  type ToolResult,
} from "../lib/mcp";
import { isToolEnabled, type ToolProfileState } from "../lib/tool-profiles";
import {
  MCP_APP_MIMETYPE,
  TOOL,
  TOOL_PRESENTATIONS,
  annotationContract,
  inputSchema,
  nodeWorkspaceContextInputSchema,
  outputSchema,
  toolUIResourceMeta,
  uiResourceContract,
  workspaceContextOutputSchema,
  type CanonicalToolName,
} from "../lib/mcp-contract";
import { NEXUS_OWNED_APPS, mcpAppResourceName, nexusOwnedApp, renderApp, resourceMeta } from "../lib/mcp-apps";
import { loadIconSvg, serverInfoIcons } from "../lib/icons";

const SHARED_RULES: string[] = [];


const MANUAL_TOOL_NAMES = new Set(["llm_wait", "llm_submit"]);
const MANUAL_MCP_INSTRUCTIONS =
  "Manual /v1/responses bridge. Claim turns and load context/history via llm_wait; stream outputs via llm_submit.";
const MCP_INSTRUCTIONS =
  "NexusDock routes tools to connected AgentDock nodes. Call agentdock_context first, then pass node_id to node tools such as workspace_context.";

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
  publicUrl = "",
  reqMeta?: McpRequestMeta,
): Promise<JsonRpcResponse | null> {
  return dispatchRpcEnvelope(body, env, control, requestId, session, publicUrl, reqMeta, (method, params, id, ctx) =>
    dispatch(method, params, id, ctx),
  );
}

/**
 * Dedicated compact 2-tool MCP handler for `/mcp/manual` and `/mcp/manual/nodes/:nodeId`.
 * Surfaces only `llm_wait` and `llm_submit` to preserve model context.
 */
export async function handleManualMcpRpc(
  body: unknown,
  env: any,
  control: any,
  requestId: string,
  session?: { userId: string; username: string },
  publicUrl = "",
  reqMeta?: McpRequestMeta,
  pinnedNodeId?: string,
): Promise<JsonRpcResponse | null> {
  return dispatchRpcEnvelope(body, env, control, requestId, session, publicUrl, reqMeta, (method, params, id, ctx) =>
    dispatchManual(method, params, id, ctx, pinnedNodeId),
  );
}

async function dispatchRpcEnvelope(
  body: unknown,
  env: any,
  control: any,
  requestId: string,
  session: { userId: string; username: string } | undefined,
  publicUrl: string,
  reqMeta: McpRequestMeta | undefined,
  handler: (method: string, params: Record<string, unknown>, id: string | number | null, ctx: ToolContext) => Promise<JsonRpcResponse>,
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

  const ctx: ToolContext = {
    session,
    requestId,
    env,
    control,
    publicUrl,
    appsEnabled: reqMeta?.appsEnabled ?? await appsEnabledFor(control),
    toolProfiles: reqMeta?.toolProfiles,
    defaultNodeId: reqMeta?.defaultNodeId,
    traceparent: reqMeta?.traceparent,
    tracestate: reqMeta?.tracestate,
    forwardHeaders: reqMeta?.forwardHeaders,
  };
  const result = await handler(req.method, req.params ?? {}, id, ctx);
  if (isNotification) return null;
  return result;
}

/** MCP Apps toggle; unknown/unreadable settings default to enabled (Go default). */
async function appsEnabledFor(control: any): Promise<boolean> {
  try {
    const settings = await control.mcpSettings();
    return settings?.mcp_apps_enabled !== false;
  } catch { return true; }
}

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  id: string | number | null,
  ctx: ToolContext,
): Promise<JsonRpcResponse> {
  switch (method) {
    case "initialize": {
      const defaultId = await defaultNodeId(ctx);
      const instructions = defaultId
        ? `${MCP_INSTRUCTIONS} Default node is ${defaultId}; node_id may be omitted.`
        : MCP_INSTRUCTIONS;
      return ok(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: {
          name: "nexusdock",
          title: "NexusDock",
          version: "0.1.0-workers",
          icons: serverInfoIcons(ctx.publicUrl, await loadIconSvg(ctx.env, ctx.publicUrl)),
          websiteUrl: ctx.publicUrl || undefined,
        },
        instructions,
      });
    }
    case "ping":
      return ok(id, {});
    case "tools/list": {
      const tools = await buildTools(ctx);
      return ok(id, { tools });
    }
    case "tools/call":
      return callTool(id, params, ctx);
    case "resources/list":
      return listResources(id, ctx);
    case "resources/read":
      return readResource(id, params, ctx);
    case "resources/templates/list":
      return ok(id, { resourceTemplates: [] });
    default:
      return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, `method "${method}" not found`);
  }
}

// ---- Tool registry ---------------------------------------------------------

/**
 * One canonical tool definition per Nexus-owned tool, plus every tool an enabled
 * node published. Nexus-owned names always win: a node copy is dropped.
 *
 * The tool policy filters the result: a disabled tool is neither advertised in
 * `tools/list` nor reachable through `tools/call`.
 */
async function buildTools(ctx: ToolContext): Promise<Record<string, unknown>[]> {
  const policy = await toolPolicy(ctx);
  const nexus = nexusToolDefinitions(ctx.appsEnabled);
  const nodeTools = await projectNodeTools(ctx.control, ctx.appsEnabled, await defaultNodeId(ctx));
  return [
    ...nexus.filter((definition) => isToolEnabled(policy, definition.name)).map(({ handler, ...definition }) => definition),
    ...nodeTools.filter((tool) => isToolEnabled(policy, String(tool.name))),
  ];
}

/** Read the tool policy, preferring the copy batched into the auth RPC. */
async function toolPolicy(ctx: ToolContext): Promise<ToolProfileState> {
  if (ctx.toolProfiles) return ctx.toolProfiles;
  return ctx.control.toolProfileState();
}

/**
 * Public id of the default node, preferring the copy batched into the auth RPC.
 * An empty id means "no default node": node tools keep requiring `node_id`.
 */
async function defaultNodeId(ctx: ToolContext): Promise<string> {
  if (ctx.defaultNodeId !== undefined) return ctx.defaultNodeId;
  try {
    return String((await ctx.control.defaultNodeId()) ?? "");
  } catch {
    return "";
  }
}

function nexusToolDefinitions(appsEnabled: boolean): ToolDefinition[] {
  return TOOL_PRESENTATIONS.map((presentation) => {
    const annotations = annotationContract(presentation.name);
    return {
      name: presentation.name,
      title: presentation.title,
      description: presentation.description,
      inputSchema: inputSchema(presentation.name)!,
      outputSchema: outputSchema(presentation.name)!,
      annotations: annotations ? { ...annotations } : undefined,
      _meta: appsEnabled && presentation.uiURI ? toolUIResourceMeta(presentation.uiURI) : undefined,
      handler: (args, ctx) => callNexusTool(presentation.name, args, ctx),
    } satisfies ToolDefinition;
  });
}

interface NodeToolGroup {
  nodeId: string;
  publicId: string;
  nodeName: string;
  tools: Record<string, unknown>[];
}

/**
 * Project node-published tool descriptors into MCP tool definitions.
 * Same-named tools from several nodes collapse into one definition whose
 * `node_id` enum lists every provider, so a client can discover and route them.
 * `workspace_context` is re-published under the canonical Nexus input/output
 * profile (node selection + request-local workdir).
 *
 * With a default node configured, `node_id` becomes optional: the client may
 * leave it out and the call is routed to the default node.
 */
async function projectNodeTools(control: any, appsEnabled: boolean, defaultId: string): Promise<Record<string, unknown>[]> {
  const groups: NodeToolGroup[] = await control.listNodeTools();
  const merged = new Map<string, { def: Record<string, unknown>; nodeIds: string[] }>();
  for (const group of groups) {
    for (const tool of group.tools) {
      const name = typeof tool?.name === "string" ? tool.name : "";
      if (!name || TOOL_PRESENTATIONS.some((p) => p.name === name)) continue;
      const existing = merged.get(name);
      if (existing) {
        if (!existing.nodeIds.includes(group.publicId)) existing.nodeIds.push(group.publicId);
      } else {
        merged.set(name, { def: tool, nodeIds: [group.publicId] });
      }
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { def, nodeIds }]) => {
      const canonical = name === TOOL.WORKSPACE_CONTEXT;
      const projected = canonical
        ? nodeWorkspaceContextInputSchema(nodeIds)
        : withNodeId(nodeIds, def.inputSchema, {
          required: true,
          description: "AgentDock node that provides this tool.",
        });
      const inputSchema = defaultId ? withOptionalNodeId(projected, defaultId) : projected;
      const meta = isPlainObject(def.meta) ? { ...def.meta } : undefined;
      if (meta && !appsEnabled) delete meta.ui;
      return {
        name,
        title: typeof def.title === "string" ? def.title : undefined,
        description: typeof def.description === "string" ? def.description : "",
        inputSchema,
        outputSchema: canonical ? workspaceContextOutputSchema() : (isPlainObject(def.outputSchema) ? def.outputSchema : undefined),
        annotations: isPlainObject(def.annotations) ? def.annotations : undefined,
        _meta: meta && Object.keys(meta).length > 0 ? meta : undefined,
        nodeTool: true,
      } satisfies ToolDefinition;
    });
}

/** Node tools take `node_id` first; provider names become the enum. */
function withNodeId(
  nodeIds: string[],
  schema: unknown,
  option: { required: boolean; description: string },
): Record<string, unknown> {
  const inputSchema = isPlainObject(schema)
    ? JSON.parse(JSON.stringify(schema)) as Record<string, unknown>
    : { type: "object", properties: {} } as Record<string, unknown>;
  const properties = isPlainObject(inputSchema.properties) ? { ...inputSchema.properties } : {};
  properties.node_id = {
    type: "string",
    enum: [...nodeIds],
    description: option.description,
  };
  inputSchema.type = inputSchema.type ?? "object";
  inputSchema.properties = properties;
  const required = Array.isArray(inputSchema.required)
    ? (inputSchema.required as unknown[]).filter((r) => r !== "node_id")
    : [];
  inputSchema.required = option.required ? [...required, "node_id"] : required;
  return inputSchema;
}

/**
 * Post-process a projected node-tool schema for the default node: `node_id`
 * leaves `required` and the description points at the default node. The
 * canonical contract schema is never touched.
 */
function withOptionalNodeId(schema: Record<string, unknown>, defaultId: string): Record<string, unknown> {
  const properties = isPlainObject(schema.properties) ? { ...schema.properties } : {};
  const nodeId: Record<string, unknown> = isPlainObject(properties.node_id)
    ? { ...properties.node_id }
    : { type: "string" };
  nodeId.description = `AgentDock node that provides this tool. Omit node_id to use the default node ${defaultId}.`;
  properties.node_id = nodeId;
  const required = Array.isArray(schema.required)
    ? (schema.required as unknown[]).filter((r) => r !== "node_id")
    : [];
  return { ...schema, properties, required };
}

/** 与 ControlDO.parseTraceId 同口径：traceparent -> trace-id 段（小写）。 */
function parseTraceIdForTrace(traceparent: string): string {
  const parts = traceparent.trim().split("-");
  const candidate = parts.length >= 2 ? parts[1] : parts[0] ?? "";
  return /^[0-9a-f]{32}$/i.test(candidate) ? candidate.toLowerCase() : candidate.slice(0, 32);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---- tools/call ------------------------------------------------------------

async function callTool(
  id: string | number | null,
  params: Record<string, unknown>,
  ctx: ToolContext,
): Promise<JsonRpcResponse> {
  const name = params.name as string;
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  if (!name) return fail(id, RPC_ERRORS.INVALID_PARAMS, "tool name required");
  const startedAt = Date.now();
  // tools/call 成功/失败各记一条有界 trace（economy 开且 audit 关时 DO 侧跳过）。
  // trace 写入自身失败绝不能影响工具结果。
  const trace = async (
    status: "success" | "error",
    nodeId = "",
    nodeName = "",
    message?: string,
  ) => {
    try {
      await ctx.control.recordTrace({
        traceparent: ctx.traceparent ?? "",
        tool: name,
        nodeId,
        nodeName,
        client: ctx.forwardHeaders?.["user-agent"] ?? "",
        status,
        durationMs: Date.now() - startedAt,
        message,
      });
    } catch { /* telemetry must never break the call */ }
  };

  // The policy gates the call as well as the listing: a client that cached the
  // tool list before the tool was disabled must not be able to reach it.
  const policy = await toolPolicy(ctx);
  if (!isToolEnabled(policy, name)) {
    const message = `Tool "${name}" is disabled by the Nexus tool policy.`;
    await trace("error", "", "", message);
    return ok(id, toolErrorResult(message));
  }

  const tool = nexusToolDefinitions(ctx.appsEnabled).find((t) => t.name === name);
  if (tool?.handler) {
    try {
      const result = await tool.handler(args, ctx);
      await trace(result?.isError ? "error" : "success");
      return ok(id, result);
    } catch (err) {
      await trace("error", "", "", describeToolError(err));
      return ok(id, toolErrorResult(describeToolError(err)));
    }
  }

  // Dynamic node tool: arguments.node_id selects the node; route via NodeDO.
  const nodeId = typeof args.node_id === "string" ? args.node_id.trim() : "";
  const cleanArgs = { ...args };
  delete cleanArgs.node_id;
  if (!nodeId) {
    const fallback = await resolveDefaultNode(ctx, name);
    if ("error" in fallback) {
      await trace("error", "", "", fallback.error);
      return ok(id, toolErrorResult(fallback.error));
    }
    const result = await invokeNodeTool(fallback.nodeId, name, cleanArgs, ctx);
    await trace(result?.isError ? "error" : "success", fallback.nodeId);
    return ok(id, result);
  }
  const result = await invokeNodeTool(nodeId, name, cleanArgs, ctx);
  await trace(result?.isError ? "error" : "success", nodeId);
  return ok(id, result);
}

/**
 * Route a node tool call that omitted `node_id` to the default node. Without a
 * default node the call keeps the original "no node_id" error.
 */
async function resolveDefaultNode(ctx: ToolContext, toolName: string): Promise<{ nodeId: string } | { error: string }> {
  const defaultId = await defaultNodeId(ctx);
  if (!defaultId) return { error: `Unknown tool "${toolName}" and no node_id provided.` };
  const node: any = await ctx.control.getNode(defaultId);
  if (!node) return { error: `Default node ${defaultId} is not a known node; pass node_id explicitly.` };
  if (node.enabled === 0 || node.enabled === false) {
    return { error: `Default node ${node.public_id} is disabled; pass node_id explicitly.` };
  }
  const capabilities: string[] = Array.isArray(node.capabilities) ? node.capabilities : [];
  if (!capabilities.includes(toolName)) {
    const candidates = await nodeIdsProviding(ctx.control, toolName);
    return {
      error: `Default node ${node.public_id} does not provide tool ${toolName}; pass node_id explicitly`
        + (candidates.length > 0 ? ` (candidates: ${candidates.join(", ")}).` : "."),
    };
  }
  return { nodeId: String(node.public_id) };
}

/** Public ids of the enabled nodes publishing a tool. */
async function nodeIdsProviding(control: any, toolName: string): Promise<string[]> {
  const groups: NodeToolGroup[] = await control.listNodeTools();
  const ids = new Set<string>();
  for (const group of groups) {
    for (const tool of group.tools) {
      if (typeof tool?.name === "string" && tool.name === toolName) ids.add(group.publicId);
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

async function dispatchManual(
  method: string,
  params: Record<string, unknown>,
  id: string | number | null,
  ctx: ToolContext,
  pinnedNodeId?: string,
): Promise<JsonRpcResponse> {
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: {
          name: "nexusdock-manual-llm",
          title: "NexusDock Manual LLM",
          version: "0.1.0-workers",
          icons: serverInfoIcons(ctx.publicUrl, await loadIconSvg(ctx.env, ctx.publicUrl)),
          websiteUrl: ctx.publicUrl || undefined,
        },
        instructions: MANUAL_MCP_INSTRUCTIONS,
      });
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: await buildManualTools(ctx.control, pinnedNodeId, await defaultNodeId(ctx)) });
    case "tools/call":
      return callManualTool(id, params, ctx, pinnedNodeId);
    case "resources/list":
      return ok(id, { resources: [] });
    case "resources/templates/list":
      return ok(id, { resourceTemplates: [] });
    default:
      return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, `method "${method}" not found`);
  }
}

async function buildManualTools(
  control: any,
  pinnedNodeId: string | undefined,
  defaultId: string,
): Promise<Record<string, unknown>[]> {
  const groups: NodeToolGroup[] = await control.listNodeTools();
  const merged = new Map<string, { def: Record<string, unknown>; nodeIds: string[] }>();
  for (const group of groups) {
    if (pinnedNodeId && group.nodeId !== pinnedNodeId && group.publicId !== pinnedNodeId) continue;
    for (const tool of group.tools) {
      const name = typeof tool?.name === "string" ? tool.name : "";
      if (!MANUAL_TOOL_NAMES.has(name)) continue;
      const existing = merged.get(name);
      if (existing) {
        if (!existing.nodeIds.includes(group.publicId)) existing.nodeIds.push(group.publicId);
      } else {
        merged.set(name, { def: tool, nodeIds: [group.publicId] });
      }
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { def, nodeIds }]) => ({
      name,
      title: typeof def.title === "string" ? def.title : undefined,
      description: typeof def.description === "string" ? def.description : "",
      inputSchema: pinnedNodeId
        ? (isPlainObject(def.inputSchema) ? JSON.parse(JSON.stringify(def.inputSchema)) : { type: "object", properties: {} })
        : withNodeId(nodeIds, def.inputSchema, manualNodeIdOption(groups, name, nodeIds.length, defaultId)),
      annotations: isPlainObject(def.annotations) ? def.annotations : undefined,
    }));
}

/**
 * Manual bridge `node_id` policy: required when several nodes publish the
 * tool, optional when a single node does. A default node that publishes the
 * tool makes it optional too — the call is routed to that node.
 */
function manualNodeIdOption(
  groups: NodeToolGroup[],
  toolName: string,
  providerCount: number,
  defaultId: string,
): { required: boolean; description: string } {
  const defaultPublishes = defaultId !== "" && groups.some((group) =>
    group.publicId === defaultId && group.tools.some((tool) => tool?.name === toolName));
  if (defaultPublishes) {
    return {
      required: false,
      description: `Optional AgentDock node id; omit it to use the default node ${defaultId}.`,
    };
  }
  if (providerCount > 1) {
    return { required: true, description: "AgentDock node that provides this tool." };
  }
  return {
    required: false,
    description: "Optional AgentDock node id (auto-selected when only one node provides manual LLM).",
  };
}

async function callManualTool(
  id: string | number | null,
  params: Record<string, unknown>,
  ctx: ToolContext,
  pinnedNodeId?: string,
): Promise<JsonRpcResponse> {
  const name = typeof params.name === "string" ? params.name : "";
  const args = (isPlainObject(params.arguments) ? params.arguments : {}) as Record<string, unknown>;
  const startedAt = Date.now();
  // 与 callTool 同口径：manual 桥也记一条有界 trace，失败不影响结果。
  const trace = async (status: "success" | "error", nodeId = "", message?: string) => {
    try {
      await ctx.control.recordTrace({
        traceparent: ctx.traceparent ?? "",
        tool: name,
        nodeId,
        client: ctx.forwardHeaders?.["user-agent"] ?? "",
        status,
        durationMs: Date.now() - startedAt,
        message,
      });
    } catch { /* telemetry must never break the call */ }
  };
  if (!name || !MANUAL_TOOL_NAMES.has(name)) {
    const message = `Unsupported manual tool "${name}"; only llm_wait and llm_submit are exposed.`;
    await trace("error", "", message);
    return ok(id, toolErrorResult(message));
  }
  const argNodeId = typeof args.node_id === "string" ? args.node_id.trim() : "";
  if (pinnedNodeId && argNodeId && argNodeId !== pinnedNodeId) {
    const node = await ctx.control.getNode(pinnedNodeId);
    if (!node || (argNodeId !== node.id && argNodeId !== node.public_id)) {
      const message = `Endpoint is pinned to node ${node?.public_id ?? pinnedNodeId}.`;
      await trace("error", pinnedNodeId, message);
      return ok(id, toolErrorResult(message));
    }
  }
  let targetNodeId = pinnedNodeId || argNodeId;
  if (!targetNodeId) {
    // The default node wins when it is enabled and publishes the tool.
    const defaultTarget = await resolveDefaultManualNode(ctx, name);
    if (defaultTarget) {
      targetNodeId = defaultTarget;
    } else {
      const resolved = await resolveManualProviderNode(ctx.control, name);
      if ("error" in resolved) {
        await trace("error", "", resolved.error);
        return ok(id, toolErrorResult(resolved.error));
      }
      targetNodeId = resolved.nodeId;
    }
  }
  const cleanArgs = { ...args };
  delete cleanArgs.node_id;
  const result = await invokeNodeTool(targetNodeId, name, cleanArgs, ctx);
  await trace(result?.isError ? "error" : "success", targetNodeId);
  return ok(id, result);
}

/**
 * The default node for a manual bridge tool. Only an enabled node that
 * actually publishes the tool qualifies; otherwise the caller falls back to
 * the regular provider resolution.
 */
async function resolveDefaultManualNode(ctx: ToolContext, toolName: string): Promise<string | null> {
  const defaultId = await defaultNodeId(ctx);
  if (!defaultId) return null;
  const node: any = await ctx.control.getNode(defaultId);
  if (!node) return null;
  if (node.enabled === 0 || node.enabled === false) return null;
  const capabilities: string[] = Array.isArray(node.capabilities) ? node.capabilities : [];
  if (!capabilities.includes(toolName)) return null;
  return String(node.public_id);
}

async function resolveManualProviderNode(control: any, toolName: string): Promise<{ nodeId: string } | { error: string }> {
  const nodes: Record<string, unknown>[] = await control.listNodes();
  const enabledProviders = nodes.filter((n) => {
    if (n.enabled === 0 || n.enabled === false) return false;
    const caps = Array.isArray(n.capabilities) ? n.capabilities : [];
    return caps.includes(toolName);
  });
  if (enabledProviders.length === 0) {
    return { error: `No connected node provides ${toolName}. Enable manual LLM on a node first.` };
  }
  if (enabledProviders.length === 1) {
    return { nodeId: String(enabledProviders[0].public_id ?? "") };
  }
  const onlineProviders = enabledProviders.filter((n) => n.online === 1 || n.online === true);
  if (onlineProviders.length === 1) {
    return { nodeId: String(onlineProviders[0].public_id ?? "") };
  }
  const candidateIds = (onlineProviders.length > 0 ? onlineProviders : enabledProviders).map((n) => String(n.public_id ?? ""));
  return { error: `Multiple nodes provide ${toolName}; pass node_id (${candidateIds.join(", ")}).` };
}

function nodeToolInvokeTimeoutMs(name: string, args: Record<string, unknown>): number | undefined {
  if (!MANUAL_TOOL_NAMES.has(name)) return undefined;
  const rawWait = args.wait_ms;
  const fallbackWait = name === "llm_wait" ? 30_000 : 0;
  const parsed = rawWait === undefined || rawWait === null ? fallbackWait : Number(rawWait);
  const clampedWait = Number.isFinite(parsed) ? Math.min(Math.max(Math.floor(parsed), 0), 55_000) : fallbackWait;
  return Math.min(Math.max(clampedWait + 5_000, 15_000), 65_000);
}

async function invokeNodeTool(
  nodeId: string,
  name: string,
  cleanArgs: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolResult> {
  const node: any = await ctx.control.getNode(nodeId);
  if (!node) return toolErrorResult(`Node ${nodeId} not found.`);
  const capabilities: string[] = Array.isArray(node.capabilities) ? node.capabilities : [];
  if (!capabilities.includes(name)) return toolErrorResult(`Node ${node.public_id} does not provide tool ${name}.`);

  try {
    const stub = ctx.env.NODE.get(ctx.env.NODE.idFromName(node.id));
    const invokeArgs: Record<string, unknown> = { tool: name, arguments: cleanArgs };
    if (ctx.forwardHeaders && Object.keys(ctx.forwardHeaders).length > 0) {
      invokeArgs.headers = ctx.forwardHeaders;
    }
    const timeoutMs = nodeToolInvokeTimeoutMs(name, cleanArgs);
    const res = await stub.invoke(OP.TOOL_CALL, invokeArgs, {
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      traceparent: ctx.traceparent,
      tracestate: ctx.tracestate,
    });
    const normalized = normalizeNodeToolResult(res, node);
    // node_name 回填到 trace：recordTrace 是「单次写入」语义，node_name 在
    // 调用点才知道，此处以最新 id 的一行补写 node_name（上限 200 环形，
    // 多 1 行写入换列完整可接受；失败静默）。
    try {
      const traceId = parseTraceIdForTrace(ctx.traceparent ?? "");
      if (traceId) {
        await ctx.control.execute(
          "UPDATE trace_events SET node_name = ? WHERE id = (SELECT MAX(id) FROM trace_events) AND traceparent = ? AND tool = ?",
          String(node.name ?? "").slice(0, 200), traceId, name,
        );
      }
    } catch { /* telemetry must never break the call */ }
    return normalized;
  } catch (err) {
    return toolErrorResult(err instanceof Error ? err.message : "node tool call failed");
  }
}

/** Structured AppError codes stay visible; anything else is a plain message. */
function describeToolError(err: unknown): string {
  if (err instanceof AppError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return "tool error";
}

/** Normalize a node's tool.call result into MCP tool result shape. */
function normalizeNodeToolResult(res: unknown, node: NodeRecord): ToolResult {
  const publicResult = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(publicResult);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, key === "node_id" && item === node.id ? node.public_id : publicResult(item),
    ]));
  };

  if (!isPlainObject(res) || !("content" in res)) return toolTextResult(publicResult(res));
  const result = res as ToolResult;
  const structured = result.structuredContent;
  if (isPlainObject(structured)) result.structuredContent = publicResult(structured) as Record<string, unknown>;
  if (Array.isArray(result.content)) {
    result.content = result.content.map((block) => {
      if (block?.type !== "text" || typeof block.text !== "string" || !block.text.includes(node.id)) return block;
      try {
        const data: unknown = JSON.parse(block.text);
        return { ...block, text: JSON.stringify(publicResult(data)) };
      } catch {
        return block;
      }
    });
  }
  return result;
}

async function callNexusTool(name: CanonicalToolName, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  switch (name) {
    case TOOL.AGENTDOCK_CONTEXT:
      return toolTextResult(await fleetContext(ctx));
    default:
      throw new AppError("UNKNOWN_TOOL", `unknown NexusDock tool: ${name}`, 400);
  }
}

// ---- agentdock_context -----------------------------------------------------

async function fleetContext(ctx: ToolContext): Promise<Record<string, unknown>> {
  const nodes: Record<string, unknown>[] = await ctx.control.listNodes();
  const enabled = nodes.filter((node) => node.enabled !== 0 && node.enabled !== false);
  const defaultId = await defaultNodeId(ctx);
  const results = await Promise.all(enabled.map((node) => nodeContext(node, ctx, defaultId)));
  return { nodes: results, shared: await buildSharedContext(ctx), default_node: defaultId };
}

function deviceCapabilities(capabilities: unknown): string[] {
  const list = Array.isArray(capabilities) ? capabilities : [];
  const out: string[] = [];
  for (const raw of list) {
    const capability = typeof raw === "string" ? raw.trim() : "";
    if (!capability) continue;
    // Canonical tools are Nexus-owned surface, not node capability tokens.
    if (TOOL_PRESENTATIONS.some((p) => p.name === capability) || capability === TOOL.WORKSPACE_CONTEXT) continue;
    if (!out.includes(capability)) out.push(capability);
  }
  return out;
}

async function nodeContext(node: Record<string, unknown>, ctx: ToolContext, defaultId: string): Promise<Record<string, unknown>> {
  const nodeId = String(node.id ?? "");
  const entry: Record<string, unknown> = {
    node_id: node.public_id,
    name: node.name,
    online: node.online === 1 || node.online === true,
    version: node.version ?? "",
    os: node.os ?? "",
    arch: node.arch ?? "",
    capabilities: deviceCapabilities(node.capabilities),
  };
  if (defaultId && String(node.public_id) === defaultId) entry.is_default = true;
  const capabilities: string[] = Array.isArray(node.capabilities) ? node.capabilities : [];
  if (!capabilities.includes(TOOL.AGENTDOCK_CONTEXT)) {
    entry.error = "节点未提供 agentdock_context";
    return entry;
  }
  if (!entry.online) {
    entry.error = "node offline";
    return entry;
  }
  try {
    const stub = ctx.env.NODE.get(ctx.env.NODE.idFromName(nodeId));
    const remote = await stub.invoke(OP.CONTEXT_LOCAL, {});
    entry.context = localContext(remote);
  } catch (err) {
    entry.error = err instanceof Error ? err.message : "agentdock_context failed";
  }
  return entry;
}

/** Keep only the node-local half of a node's context result. */
function localContext(remote: unknown): Record<string, unknown> {
  const structured = isPlainObject(remote) && isPlainObject(remote.structuredContent)
    ? remote.structuredContent
    : null;
  if (!structured) throw new Error("agentdock_context missing structuredContent");
  const skills = Array.isArray(structured.skills) ? structured.skills : null;
  const dynamicMCP = Array.isArray(structured.dynamic_mcp) ? structured.dynamic_mcp : null;
  const rules = Array.isArray(structured.rules) ? structured.rules.map(String) : null;
  if (!skills || !dynamicMCP || !rules) {
    throw new Error("agentdock_context structuredContent does not match the current contract");
  }
  const warnings = Array.isArray(structured.warnings)
    ? (structured.warnings as Record<string, unknown>[])
    : [];
  return {
    skills,
    dynamic_mcp: dynamicMCP,
    rules,
    warnings,
  };
}

async function buildSharedContext(_ctx: ToolContext): Promise<Record<string, unknown>> {
  return {
    rules: [...SHARED_RULES],
    warnings: [] as Record<string, unknown>[],
  };
}

// ---- MCP App resources -----------------------------------------------------

async function listResources(id: string | number | null, ctx: ToolContext): Promise<JsonRpcResponse> {
  if (!ctx.appsEnabled) return ok(id, { resources: [] });

  const byUri = new Map<string, Record<string, unknown>>();
  for (const app of NEXUS_OWNED_APPS) {
    byUri.set(app.uri, {
      uri: app.uri,
      name: mcpAppResourceName(app.uri),
      title: app.title,
      description: app.description,
      mimeType: MCP_APP_MIMETYPE,
      _meta: resourceMeta(ctx.publicUrl),
    });
  }

  try {
    const groups: { nodeId: string; resources: Record<string, unknown>[] }[] = await ctx.control.listNodeUIResources();
    for (const group of groups) {
      for (const resource of group.resources) {
        const uri = typeof resource?.uri === "string" ? resource.uri : "";
        if (!uri || byUri.has(uri) || nexusOwnedApp(uri)) continue;
        const contract = uiResourceContract(uri);
        // Only relay resources whose published contract matches the URI profile.
        if (!contract || resource.contract !== contract || resource.mimeType !== MCP_APP_MIMETYPE) continue;
        byUri.set(uri, {
          uri,
          name: mcpAppResourceName(uri),
          title: typeof resource.title === "string" && resource.title ? resource.title : "AgentDock MCP App",
          description: "MCP App resource relayed from a compatible AgentDock node.",
          mimeType: MCP_APP_MIMETYPE,
          _meta: resourceMeta(ctx.publicUrl),
        });
      }
    }
  } catch { /* node directory unavailable: keep Nexus-owned resources */ }

  return ok(id, { resources: [...byUri.values()].sort((a, b) => String(a.uri).localeCompare(String(b.uri))) });
}

async function readResource(
  id: string | number | null,
  params: Record<string, unknown>,
  ctx: ToolContext,
): Promise<JsonRpcResponse> {
  const uri = typeof params.uri === "string" ? params.uri.trim() : "";
  if (!uri) return fail(id, RPC_ERRORS.INVALID_PARAMS, "resource uri required");
  if (!ctx.appsEnabled) return fail(id, RPC_ERRORS.RESOURCE_NOT_FOUND, `resource not found: ${uri}`);

  const owned = nexusOwnedApp(uri);
  if (owned) {
    return ok(id, {
      contents: [{
        uri: owned.uri, mimeType: MCP_APP_MIMETYPE,
        text: renderApp(owned.view, owned.title), _meta: resourceMeta(ctx.publicUrl),
      }],
    });
  }

  const contract = uiResourceContract(uri);
  if (!contract) return fail(id, RPC_ERRORS.RESOURCE_NOT_FOUND, `resource not found: ${uri}`);

  let groups: { nodeId: string; resources: Record<string, unknown>[] }[];
  try {
    groups = await ctx.control.listNodeUIResources();
  } catch (err) {
    return fail(id, RPC_ERRORS.INTERNAL, err instanceof Error ? err.message : "node directory unavailable");
  }

  let foundProvider = false;
  for (const group of groups) {
    const provides = group.resources.some((r) => r.uri === uri && r.contract === contract && r.mimeType === MCP_APP_MIMETYPE);
    if (!provides) continue;
    foundProvider = true;
    const node = await ctx.control.getNode(group.nodeId);
    if (!node || !(node.online === 1 || node.online === true)) continue;
    try {
      const stub = ctx.env.NODE.get(ctx.env.NODE.idFromName(group.nodeId));
      const remote = await stub.invoke(OP.RESOURCE_READ, { uri }) as { contents?: Record<string, unknown>[] };
      const contents = Array.isArray(remote?.contents) ? remote.contents : [];
      if (contents.length === 0) continue;
      const valid = contents.every((c) => c.uri === uri && c.mimeType === MCP_APP_MIMETYPE && typeof c.text === "string" && c.text);
      if (!valid) continue;
      return ok(id, {
        contents: contents.map((content) => ({ ...content, _meta: resourceMeta(ctx.publicUrl) })),
      });
    } catch { /* try the next provider */ }
  }

  return fail(id, RPC_ERRORS.RESOURCE_NOT_FOUND, foundProvider
    ? `MCP App resource ${uri} has no online compatible AgentDock provider`
    : `MCP App resource ${uri} has no AgentDock provider for contract ${contract}`);
}

