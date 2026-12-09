import type { Env, ControlDO } from "../do/ControlDO";
import { AppError, json } from "../lib/errors";
import { newID } from "../lib/util";
import { buildForwardHeaders } from "../lib/forward-headers";
import { cookieValue, SESSION_COOKIE } from "./auth";
import { handleManualMcpRpc, handleMcpRpc } from "./mcp";

export interface McpHttpOptions {
  manual?: boolean;
  pinnedNodeId?: string;
}

/**
 * MCP Streamable HTTP endpoint (stateless, JSON responses).
 * Auth: MCP Access Token (Bearer) or admin web session cookie.
 */
export async function handleMcpHttp(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  requestId: string,
  opts: McpHttpOptions = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "GET") {
    // Stateless server has no event stream; return 405 per MCP spec guidance.
    return json({ jsonrpc: "2.0", error: { code: -32000, message: "SSE not supported in stateless mode" } }, 405);
  }
  if (method === "DELETE") {
    // Stateless: no session to terminate.
    return new Response(null, { status: 204 });
  }
  if (method !== "POST") {
    throw new AppError("METHOD_NOT_ALLOWED", "method not allowed", 405);
  }

  // ---- authenticate + fetch mcp_apps_enabled + tool policy in one DO RPC ----
  const authHeader = request.headers.get("Authorization") ?? "";
  const hasBearer = authHeader.startsWith("Bearer ");
  const bearerToken = hasBearer ? authHeader.slice(7).trim() : undefined;
  const sessionToken = hasBearer ? undefined : (cookieValue(request, SESSION_COOKIE) || undefined);
  const auth = await control.authenticateMcpRequest({
    bearerToken,
    sessionToken,
    userAgent: hasBearer ? request.headers.get("User-Agent") ?? undefined : undefined,
  });
  if (!auth.authorized) {
    const url = new URL(request.url);
    const metaSuffix = opts.manual
      ? (opts.pinnedNodeId ? `/mcp/manual/nodes/${encodeURIComponent(opts.pinnedNodeId)}` : "/mcp/manual")
      : "/mcp";
    const resourceMeta = `${url.origin}/.well-known/oauth-protected-resource${metaSuffix}`;
    if (hasBearer) {
      return json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "invalid token" },
      }, 401, { "WWW-Authenticate": `Bearer resource_metadata="${resourceMeta}", error="invalid_token"` });
    }
    return json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" } }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${resourceMeta}"`,
    });
  }
  const session = auth.session;

  // ---- parse body (single request or batch) ----
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  }

  const reqMeta = {
    appsEnabled: auth.appsEnabled,
    toolProfiles: auth.toolProfiles,
    defaultNodeId: auth.defaultNodeId,
    traceparent: request.headers.get("traceparent") || undefined,
    tracestate: request.headers.get("tracestate") || undefined,
    forwardHeaders: buildForwardHeaders(request.headers),
  };

  const rpcId = requestId || newID("req");
  // Citations and MCP App resource metadata need an absolute public origin.
  const publicUrl = (env as { PUBLIC_URL?: string }).PUBLIC_URL || new URL(request.url).origin;
  const dispatchItem = (item: unknown) => (opts.manual
    ? handleManualMcpRpc(item, env as any, control as any, rpcId, session, publicUrl, reqMeta, opts.pinnedNodeId)
    : handleMcpRpc(item, env as any, control as any, rpcId, session, publicUrl, reqMeta));
  if (Array.isArray(body)) {
    const responses: unknown[] = [];
    for (const item of body) {
      const r = await dispatchItem(item);
      if (r) responses.push(r);
    }
    return responses.length ? json(responses) : new Response(null, { status: 204 });
  }

  const response = await dispatchItem(body);
  if (!response) return new Response(null, { status: 204 }); // notification accepted
  return json(response);
}
