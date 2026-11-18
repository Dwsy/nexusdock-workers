import type { Env, ControlDO } from "../do/ControlDO";
import { AppError } from "../lib/errors";
import { proxyToNode } from "./runtime";

/**
 * `GET /oauth/mcp/nodes/{nodeID}/callback` — Remote MCP OAuth browser callback.
 *
 * NexusDock never stores the PKCE verifier or tokens: the one-shot code/state is
 * forwarded verbatim to the target node, which performs the token exchange
 * locally. Ported from `internal/httpx/mcp_oauth_callback.go`.
 */
export async function handleMcpOAuthCallback(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  requestId: string,
): Promise<Response> {
  const url = new URL(request.url);
  const nodeId = url.pathname
    .slice("/oauth/mcp/nodes/".length)
    .replace(/\/callback$/, "")
    .trim();
  if (!nodeId || nodeId.includes("/") || url.search.length > 16 * 1024) {
    throw new AppError("INVALID_MCP_AUTH_CALLBACK", "OAuth 回调参数无效", 400);
  }

  const one = (name: string): { value: string; ok: boolean } => {
    const values = url.searchParams.getAll(name);
    if (values.length === 0) return { value: "", ok: true };
    if (values.length !== 1) return { value: "", ok: false };
    return { value: values[0].trim(), ok: true };
  };

  const state = one("state");
  if (!state.ok || state.value === "") {
    throw new AppError("INVALID_MCP_AUTH_CALLBACK", "OAuth 回调参数无效", 400);
  }
  const code = one("code");
  const issuer = one("iss");
  const oauthError = one("error");
  const description = one("error_description");
  const valid = code.ok && issuer.ok && oauthError.ok && description.ok
    && (code.value !== "") !== (oauthError.value !== "");
  if (!valid) throw new AppError("INVALID_MCP_AUTH_CALLBACK", "OAuth 回调参数无效", 400);

  await proxyToNode(request, env, control, nodeId, "/internal/runtime/mcp/oauth/callback", {
    method: "POST",
    body: {
      state: state.value,
      code: code.value,
      iss: issuer.value,
      error: oauthError.value,
      error_description: description.value,
    },
  });

  return new Response(
    "<!doctype html><meta charset=\"utf-8\"><title>NexusDock</title><p>授权信息已发送到 AgentDock，可以关闭此页面。</p>",
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Request-Id": requestId,
      },
    },
  );
}
