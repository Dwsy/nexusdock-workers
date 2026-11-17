import type { Env, ControlDO } from "../do/ControlDO";
import { AppError, json } from "../lib/errors";
import { newID } from "../lib/util";
import { requireSession } from "./auth";
import { handleMcpRpc } from "./mcp";

/**
 * MCP Streamable HTTP endpoint (stateless, JSON responses).
 * Auth: MCP Access Token (Bearer) or admin web session cookie.
 */
export async function handleMcpHttp(request: Request, env: Env, control: DurableObjectStub<ControlDO>, requestId: string): Promise<Response> {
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

  // ---- authenticate ----
  const authHeader = request.headers.get("Authorization") ?? "";
  let session: { userId: string; username: string } | undefined;
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (await control.verifyMcpToken(token)) {
      // Static MCP token authenticated; no user session.
    } else {
      // Try an OAuth access token.
      const oauth = await control.authenticateAccess(token);
      if (!oauth) {
        return json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "invalid token" },
        }, 401, { "WWW-Authenticate": `Bearer resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp", error="invalid_token"` });
      }
      // OAuth token authenticated; use the token's subject for tool context.
      session = { userId: oauth.userId, username: "oauth-user" };
    }
  } else {
    // Fall back to admin cookie session.
    try {
      const ar = await requireSession(request, control);
      session = { userId: ar.session.userId, username: ar.session.username };
    } catch {
      return json({ jsonrpc: "2.0", error: { code: -32001, message: "unauthorized" } }, 401, {
        "WWW-Authenticate": `Bearer resource_metadata="${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp"`,
      });
    }
  }

  // ---- parse body (single request or batch) ----
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, 400);
  }

  const traceparent = request.headers.get("traceparent") ?? "";
  (env as any).__traceparent = traceparent;

  const rpcId = requestId || newID("req");
  if (Array.isArray(body)) {
    const responses: unknown[] = [];
    for (const item of body) {
      const r = await handleMcpRpc(item, env as any, control as any, rpcId, session);
      if (r) responses.push(r);
    }
    return responses.length ? json(responses) : new Response(null, { status: 204 });
  }

  const response = await handleMcpRpc(body, env as any, control as any, rpcId, session);
  if (!response) return new Response(null, { status: 204 }); // notification accepted
  return json(response);
}
