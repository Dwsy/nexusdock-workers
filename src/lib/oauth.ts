/**
 * OAuth 2.0 wire helpers for the MCP authorization server.
 * Ported from `internal/httpx/oauth.go` + `internal/auth/oauth.go`:
 * parameter parsing, PKCE/resource validation and RFC 6749 redirect/error shapes.
 * Pure functions only — ControlDO owns the grants.
 */

export const OAUTH_FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

/** base64url-encoded SHA-256 PKCE value (43–128 chars from the unreserved set). */
const PKCE_VALUE = /^[A-Za-z0-9._~-]{43,128}$/;

export function validPkceValue(value: string): boolean {
  return PKCE_VALUE.test(value);
}

/** Invalid client/authorization parameters, surfaced as `error=invalid_request`. */
export class OAuthParamError extends Error {}

/**
 * RFC 8707 resource indicators: two URIs are equivalent when their canonical
 * form matches (lowercased scheme/host, default ports dropped, no userinfo or
 * fragment). Mirrors `auth.EquivalentResourceURI`.
 */
export function equivalentResourceUri(left: string, right: string): boolean {
  const a = canonicalResourceUri(left);
  const b = canonicalResourceUri(right);
  return a !== null && b !== null && a === b;
}

/**
 * Valid MCP resource endpoints on NexusDock: `/mcp`, `/mcp/manual`, or
 * `/mcp/manual/nodes/<single-node-segment>`.
 */
export function isAllowedMcpResource(requested: string, issuerOrigin: string): boolean {
  const canon = canonicalResourceUri(requested);
  const originCanon = canonicalResourceUri(issuerOrigin);
  if (!canon || !originCanon) return false;
  const base = originCanon.replace(/\/+$/, "");
  if (canon === `${base}/mcp` || canon === `${base}/mcp/manual`) return true;
  const prefix = `${base}/mcp/manual/nodes/`;
  if (canon.startsWith(prefix)) {
    const rest = canon.slice(prefix.length);
    return rest.length > 0 && !rest.includes("/") && !rest.includes("?");
  }
  return false;
}

export function canonicalizeMcpResource(raw: string): string | null {
  return canonicalResourceUri(raw);
}

function canonicalResourceUri(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch { return null; }
  if (!parsed.protocol || !parsed.hostname) return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.hash) return null;
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme !== "http" && scheme !== "https") return null;
  let hostname = parsed.hostname.toLowerCase();
  if (hostname.includes(":") && !hostname.startsWith("[")) hostname = `[${hostname}]`;
  let port = parsed.port;
  if ((scheme === "https" && port === "443") || (scheme === "http" && port === "80")) port = "";
  const authority = port ? `${hostname}:${port}` : hostname;
  return `${scheme}://${authority}${parsed.pathname}${parsed.search}`;
}

export interface AuthorizationParams {
  response_type: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  resource: string;
  scope: string;
  state: string;
}

const AUTHORIZE_PARAM_NAMES = [
  "response_type", "client_id", "redirect_uri", "code_challenge",
  "code_challenge_method", "resource", "scope", "state",
];

/** Reject duplicated parameters: RFC 6749 forbids ambiguous request values. */
export function rejectRepeatedParams(values: URLSearchParams, keys: readonly string[]): void {
  for (const key of keys) {
    if (values.getAll(key).length > 1) throw new OAuthParamError(`OAuth parameter must not be repeated: ${key}`);
  }
}

/**
 * Validate an authorization request. `state` is preserved verbatim: the client
 * uses it for CSRF protection and it must round-trip through the redirect.
 */
export function parseAuthorizationParams(
  values: URLSearchParams,
  defaultResource: string,
  issuerOrigin?: string,
): AuthorizationParams {
  rejectRepeatedParams(values, AUTHORIZE_PARAM_NAMES);
  const read = (key: string) => (values.get(key) ?? "").trim();
  const params: AuthorizationParams = {
    response_type: read("response_type"),
    client_id: read("client_id"),
    redirect_uri: read("redirect_uri"),
    code_challenge: read("code_challenge"),
    code_challenge_method: read("code_challenge_method"),
    resource: read("resource"),
    scope: read("scope"),
    // State is opaque: never trimmed, never re-encoded beyond the URL layer.
    state: values.get("state") ?? "",
  };
  if (params.response_type !== "code" || !params.client_id || !params.redirect_uri) {
    throw new OAuthParamError("invalid OAuth authorization request");
  }
  if (params.code_challenge_method !== "S256" || !validPkceValue(params.code_challenge)) {
    throw new OAuthParamError("PKCE S256 is required");
  }
  if (!params.resource) params.resource = defaultResource;
  const originCheck = issuerOrigin
    ? isAllowedMcpResource(params.resource, issuerOrigin)
    : equivalentResourceUri(params.resource, defaultResource);
  if (!originCheck) {
    throw new OAuthParamError("invalid OAuth resource");
  }
  params.resource = canonicalResourceUri(params.resource) ?? defaultResource;
  if (!params.scope) params.scope = "mcp";
  if (params.scope.split(/\s+/).filter(Boolean).join(" ") !== "mcp") {
    throw new OAuthParamError("unsupported OAuth scope");
  }
  return params;
}

/** Canonical hidden-field set for the consent form (empty values are omitted). */
export function authorizationValues(params: AuthorizationParams): URLSearchParams {
  const values = new URLSearchParams();
  values.set("response_type", params.response_type);
  values.set("client_id", params.client_id);
  values.set("redirect_uri", params.redirect_uri);
  values.set("code_challenge", params.code_challenge);
  values.set("code_challenge_method", params.code_challenge_method);
  values.set("resource", params.resource);
  values.set("scope", params.scope);
  if (params.state !== "") values.set("state", params.state);
  return values;
}

/**
 * Build the client redirect while keeping query parameters already present on
 * the registered redirect URI. Empty values are dropped, so a deny without a
 * state never emits `state=`.
 */
export function oauthRedirectUrl(redirectUri: string, result: { code?: string; error?: string; state?: string }): string {
  const url = new URL(redirectUri);
  if (result.code) url.searchParams.set("code", result.code);
  if (result.error) url.searchParams.set("error", result.error);
  if (result.state !== undefined && result.state !== "") url.searchParams.set("state", result.state);
  return url.toString();
}

/** RFC 6749 §5.2 error body: top-level `error` + `error_description`. */
export function oauthErrorResponse(status: number, error: string, description: string): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

/**
 * Read OAuth request parameters.
 * Form encoding is the RFC 6749 wire format; a flat JSON object is accepted too
 * so existing non-browser callers keep working. Returns null when the media type
 * is neither, letting the caller answer `invalid_request`.
 */
export async function readOAuthParams(request: Request): Promise<URLSearchParams | null> {
  const mediaType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType === OAUTH_FORM_CONTENT_TYPE) {
    return new URLSearchParams(await request.text());
  }
  if (mediaType === "application/json") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      throw new OAuthParamError("invalid JSON body");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new OAuthParamError("OAuth parameters must be a JSON object");
    }
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === "string") params.set(key, value);
      else if (typeof value === "number" || typeof value === "boolean") params.set(key, String(value));
    }
    return params;
  }
  return null;
}

/** HTML-escape one attribute value for the consent form. */
export function escapeAttribute(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] as string
  ));
}
