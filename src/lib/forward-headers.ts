/**
 * Request headers forwarded to an AgentDock node inside a `runtime.request`.
 *
 * This is a Nexus-side extension: `agentdock-protocol v0.9.0` sends
 * `{method, path, query, body}` only. Nodes that do not know the `headers`
 * field ignore it, so the addition stays backward compatible.
 *
 * Forwarding is allow-list first, never "copy everything": the original request
 * carries the admin session cookie, the MCP/device token and the CSRF token, and
 * none of those may reach a node.
 */

/** Headers the node needs to reproduce the request faithfully. */
const ALLOWED_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "accept",
  "accept-language",
  "user-agent",
  "traceparent",
  "tracestate",
  "x-request-id",
]);

/**
 * Credentials that must never leave Nexus. Checked before the `x-` prefix rule
 * so a custom header cannot smuggle a session token out.
 */
const BLOCKED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-csrf-token",
]);

/** True when the header may be forwarded: allow-listed or custom `x-*`, never blocked. */
export function isForwardableHeader(name: string): boolean {
  const header = name.toLowerCase();
  if (BLOCKED_HEADERS.has(header)) return false;
  return ALLOWED_HEADERS.has(header) || header.startsWith("x-");
}

/**
 * Build the `headers` payload for `runtime.request`.
 * Empty values are omitted.
 *
 * When a body is present it always travels as a JSON value inside the WS
 * envelope (`request.json()` is parsed before the RPC), so `content-type` is
 * pinned to `application/json`. Replaying the original header would lie to the
 * node whenever a client posted, say, `text/plain` with a JSON payload.
 */
export function buildForwardHeaders(source: Headers, options: { hasBody: boolean }): Record<string, string> {
  const forwarded: Record<string, string> = {};
  source.forEach((value, name) => {
    if (!isForwardableHeader(name)) return;
    const trimmed = value.trim();
    if (trimmed === "") return;
    forwarded[name.toLowerCase()] = trimmed;
  });
  if (options.hasBody) {
    forwarded["content-type"] = "application/json";
  }
  return forwarded;
}
