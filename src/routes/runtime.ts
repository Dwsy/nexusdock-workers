import type { Env, ControlDO } from "../do/ControlDO";
import { AppError, json, fromRpcError } from "../lib/errors";
import { OP } from "../lib/constants";
import { buildForwardHeaders } from "../lib/forward-headers";
import { requireFullSession } from "./auth";

/**
 * Proxy an HTTP request to a connected AgentDock node via runtime.request.
 * Builds {method, path, query, headers, body} and sends it as a single WS RPC,
 * then maps RemoteError -> HTTP.
 *
 * `headers` is a Nexus-side extension over agentdock-protocol v0.9.0 (which
 * sends method/path/query/body only); nodes that ignore unknown fields keep
 * working unchanged.
 */
export async function proxyToNode(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  nodeId: string,
  remotePath: string,
  opts: { method?: string; body?: unknown; diagnostics?: boolean } = {},
): Promise<Response> {
  const node = await control.getNode(nodeId);
  if (!node) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);

  // AgentDock decodes query as Go url.Values, including single-value keys.
  const queryValues = new Map<string, string[]>();
  for (const [key, value] of new URL(request.url).searchParams) {
    const values = queryValues.get(key);
    if (values) values.push(value);
    else queryValues.set(key, [value]);
  }
  const method = opts.method ?? request.method;
  const statuses = queryValues.get("status");
  // The console sends status=all. AgentDock lists all tasks when status is omitted.
  if (method === "GET" && remotePath === "/internal/runtime/tasks" && statuses?.length === 1 && statuses[0] === "all") {
    queryValues.delete("status");
  }
  const query = Object.fromEntries(queryValues);

  const stub = env.NODE.get(env.NODE.idFromName(node.id));
  const traceparent = request.headers.get("traceparent") ?? undefined;
  const tracestate = request.headers.get("tracestate") ?? undefined;
  const body = opts.body ?? null;
  const headers = buildForwardHeaders(request.headers, { hasBody: body !== null });

  let result: unknown;
  try {
    result = await stub.invoke(OP.RUNTIME_REQUEST, {
      method,
      path: remotePath,
      query,
      headers,
      body,
    }, { traceparent, tracestate });
  } catch (e) {
    throw mapNodeError(e);
  }
  if (opts.diagnostics) {
    const diagnostics = normalizeDiagnosticsPayload(result, node.public_id);
    if (diagnostics.node_id === node.id) diagnostics.node_id = node.public_id;
    return json(diagnostics);
  }
  return json(result);
}

/** Map node RPC errors to HTTP codes like the Go version. */
function mapNodeError(err: unknown): AppError {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";

  // NodeRemoteError self-describes via name = "NodeRemoteError:{...}". Across
  // DO RPC, workerd folds it into message as "NodeRemoteError:{...}: <msg>".
  const marker = "NodeRemoteError:";
  const at = msg.indexOf(marker);
  if (at >= 0) {
    try {
      const rest = msg.slice(at + marker.length);
      const jsonStr = extractBalancedObject(rest);
      const r = JSON.parse(jsonStr) as { code?: string; message?: string; category?: string };
      const category = r.category ?? "";
      const status = category === "validation" ? 400 : category === "not_found" ? 404 : category === "conflict" ? 409 : 500;
      return new AppError("AGENTDOCK_RUNTIME_REQUEST_FAILED", r.message ?? r.code ?? "node request failed", status, { code: r.code, category });
    } catch { /* fall through */ }
  }
  if (name.startsWith(marker)) {
    try {
      const r = JSON.parse(name.slice(marker.length)) as { code?: string; message?: string; category?: string };
      const category = r.category ?? "";
      const status = category === "validation" ? 400 : category === "not_found" ? 404 : category === "conflict" ? 409 : 500;
      return new AppError("AGENTDOCK_RUNTIME_REQUEST_FAILED", r.message ?? r.code ?? "node request failed", status, { code: r.code, category });
    } catch { /* fall through */ }
  }
  // AppError thrown by NodeDO crosses RPC as NXErr:<json>; keep its own
  // status/code (503 offline, 504 timeout, 400 validation).
  const app = fromRpcError(err);
  if (app) return app;

  // Same-realm (unlikely across RPC) with a live `remote` object. workerd also
  // sets `remote: true` on every RPC error, so only an object is a payload.
  const remote = err && typeof err === "object" ? (err as { remote?: unknown }).remote : undefined;
  if (remote && typeof remote === "object") {
    const r = remote as { code?: string; message?: string; category?: string };
    const category = r.category ?? "";
    const status = category === "validation" ? 400 : category === "not_found" ? 404 : category === "conflict" ? 409 : 500;
    return new AppError("AGENTDOCK_RUNTIME_REQUEST_FAILED", r.message ?? r.code ?? "node request failed", status, { code: r.code, category });
  }
  if (err instanceof AppError) return err;
  if (msg.includes("AGENTDOCK_CONNECTION_UNAVAILABLE") || msg.includes("offline") || msg.includes("not ready") || msg.includes("disconnected")) {
    return new AppError("AGENTDOCK_CONNECTION_UNAVAILABLE", "node offline", 503);
  }
  if (msg.includes("timed out")) {
    return new AppError("AGENTDOCK_RUNTIME_UNREACHABLE", "node request timed out", 504);
  }
  return new AppError("AGENTDOCK_RUNTIME_UNREACHABLE", "node unreachable", 503);
}

/** Extract the first balanced {...} object from a string (handles nested colons/braces). */
function extractBalancedObject(s: string): string {
  const start = s.indexOf("{");
  if (start < 0) return s;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return s;
}

/**
 * The bundled Web UI reads diagnostics as `{ items: [...] }`, but AgentDock
 * nodes return `{ recent_calls: [...] }`. Normalize the successful response so
 * both shapes are present; leave error responses (4xx/5xx) untouched.
 */
export function normalizeDiagnosticsPayload(raw: unknown, nodeId: string): Record<string, unknown> {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const items = Array.isArray(obj.items)
    ? obj.items
    : Array.isArray(obj.recent_calls) ? obj.recent_calls : [];
  return {
    ...obj,
    items,
    node_id: typeof obj.node_id === "string" && obj.node_id ? obj.node_id : nodeId,
    count: typeof obj.count === "number" ? obj.count : items.length,
  };
}

/**
 * Route table for the runtime proxy endpoints. Returns a Response if the path
 * matched a runtime route, otherwise null so the main router can continue.
 */
export async function handleRuntimeRoute(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  path: string,
): Promise<Response | null> {
  await requireFullSession(request, control);
  const m = /^\/v1\/runtime\/nodes\/([^/]+)\/(.+)$/.exec(path);
  if (!m) return null;
  const nodeId = decodeURIComponent(m[1]);
  const sub = m[2];
  const method = request.method.toUpperCase();

  // Diagnostics + overview have dedicated remote paths.
  if (sub === "diagnostics" && method === "GET") {
    return proxyToNode(request, env, control, nodeId, "/internal/runtime/diagnostics", { diagnostics: true });
  }
  if (sub === "overview" && method === "GET") {
    return proxyToNode(request, env, control, nodeId, "/internal/runtime/overview");
  }
  if (sub === "evolve" && method === "POST") {
    const body = await request.json().catch(() => ({}));
    return proxyToNode(request, env, control, nodeId, "/internal/runtime/evolve", { method: "POST", body });
  }

  // Generic passthrough: tasks, skills, plugins, mcp, etc.
  // /v1/runtime/nodes/{id}/tasks/{file} -> /internal/runtime/tasks/{file}
  const remotePath = "/internal/runtime/" + sub;
  if (method === "GET" || method === "DELETE") {
    return proxyToNode(request, env, control, nodeId, remotePath, { method });
  }
  if (method === "POST") {
    const body = await request.json().catch(() => ({}));
    return proxyToNode(request, env, control, nodeId, remotePath, { method, body });
  }
  throw new AppError("NOT_FOUND", "runtime route not found", 404);
}
