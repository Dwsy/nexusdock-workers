/**
 * Request headers forwarded to an AgentDock node inside a `runtime.request`.
 *
 * This is a Nexus-side extension: `agentdock-protocol v0.9.0` sends
 * `{method, path, query, body}` only. Nodes that do not know the `headers`
 * field ignore it, so the addition stays backward compatible.
 *
 * Since D23 (2026-12-07) the whole client header set is forwarded verbatim.
 * The field describes "the headers the original client sent" — it is
 * attribution metadata on the node, not the header set of a locally re-issued
 * HTTP request — so the client's own values are the correct ones to forward,
 * including `host` and `content-length`.
 *
 * Credentials are the single exception: the original request carries the
 * admin session cookie, the MCP/device token and the CSRF token. Handing
 * those to a node would let it call Nexus back as the user, so they are
 * dropped before anything else is looked at.
 */

/**
 * Credentials that must never leave Nexus. Checked before anything else, so
 * a custom `x-` header cannot smuggle a session token out.
 */
const BLOCKED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-csrf-token",
]);

/** True when the header may be forwarded: anything that is not a credential. */
export function isForwardableHeader(name: string): boolean {
  return !BLOCKED_HEADERS.has(name.toLowerCase());
}

/**
 * Build the `headers` payload for `runtime.request`.
 *
 * Keys are lowercased and empty values are omitted. Everything the client
 * sent survives, except the credential headers above.
 */
export function buildForwardHeaders(source: Headers): Record<string, string> {
  const forwarded: Record<string, string> = {};
  source.forEach((value, name) => {
    if (!isForwardableHeader(name)) return;
    const trimmed = value.trim();
    if (trimmed === "") return;
    forwarded[name.toLowerCase()] = trimmed;
  });
  return forwarded;
}