import type { Env, ControlDO } from "../do/ControlDO";
import { AppError, fromRpcError, json } from "../lib/errors";
import {
  OAUTH_FORM_CONTENT_TYPE,
  OAuthParamError,
  authorizationValues,
  escapeAttribute,
  oauthErrorResponse,
  oauthRedirectUrl,
  parseAuthorizationParams,
  readOAuthParams,
  rejectRepeatedParams,
  type AuthorizationParams,
} from "../lib/oauth";
import { cookieValue, requireSession, type AuthedRequest } from "./auth";
import { ICON_PATH } from "../lib/icons";

/**
 * OAuth 2.0 authorization server for MCP clients.
 * Ported from `internal/httpx/oauth.go`: public client + PKCE S256 + DCR +
 * refresh rotation, RFC 6749 error shapes and a form-encoded token endpoint.
 */

const TOKEN_PARAM_NAMES = [
  "grant_type", "client_id", "client_secret", "code",
  "redirect_uri", "code_verifier", "refresh_token", "resource",
];

/** Internal error code -> RFC 6749 §5.2 error code. */
const TOKEN_ERROR_CODES: Record<string, string> = {
  OAUTH_INVALID_TARGET: "invalid_target",
  OAUTH_INVALID_CLIENT: "invalid_client",
  OAUTH_UNSUPPORTED_GRANT: "unsupported_grant_type",
};

const AUTHORIZE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #f4f4f5;
  --surface: #fff;
  --surface-soft: #fafafa;
  --hover: #f0f0f2;
  --line: #d4d4d8;
  --text: #141417;
  --muted: #666670;
  --accent: #18181b;
  --accent-hover: #27272a;
  --accent-text: #fff;
  --focus: #1d4ed8;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0c0c0e;
    --surface: #141417;
    --surface-soft: #1a1a1f;
    --hover: #202026;
    --line: #3f3f46;
    --text: #f4f4f5;
    --muted: #9a9aa6;
    --accent: #f4f4f5;
    --accent-hover: #e4e4e7;
    --accent-text: #0c0c0e;
    --focus: #60a5fa;
  }
}

* { box-sizing: border-box; }

body {
  margin: 0;
  padding: clamp(24px, 10vh, 80px) 16px 24px;
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 system-ui, sans-serif;
}

main {
  max-width: 440px;
  margin-inline: auto;
  padding: 24px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
}

h1 {
  margin: 0 0 16px;
  font-size: 20px;
  line-height: 1.3;
  letter-spacing: -0.02em;
}

dl {
  margin: 0 0 20px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface-soft);
}

.detail { padding: 8px 12px; }
.detail + .detail { border-top: 1px solid var(--line); }
dt { color: var(--muted); font-size: 12px; }
dd { margin: 2px 0 0; overflow-wrap: anywhere; }
code { font: 12px/1.5 ui-monospace, monospace; }

form {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

button {
  min-width: 72px;
  min-height: 40px;
  padding: 6px 14px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: var(--surface);
  color: inherit;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

button:hover { background: var(--hover); }
button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.primary { border-color: transparent; background: var(--accent); color: var(--accent-text); }
.primary:hover { background: var(--accent-hover); }

@media (max-width: 440px) {
  main { padding: 16px; }
  button { flex: 1; min-height: 44px; }
}
`;

export async function handleOAuthRoute(
  request: Request,
  env: Env,
  control: DurableObjectStub<ControlDO>,
  path: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (path === "/.well-known/oauth-authorization-server" && method === "GET") {
    const origin = url.origin;
    return json({
      issuer: origin,
      authorization_endpoint: origin + "/oauth/authorize",
      token_endpoint: origin + "/oauth/token",
      registration_endpoint: origin + "/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["mcp"],
      // RFC 8707 resource indicators: the token endpoint validates `resource`.
      resource_indicators_supported: true,
      // Some clients read the server logo from the AS metadata (RFC 8414 §2).
      logo_uri: origin + ICON_PATH,
    });
  }
  if (path === "/.well-known/oauth-protected-resource/mcp" && method === "GET") {
    return json({
      resource: url.origin + "/mcp",
      authorization_servers: [url.origin],
      bearer_methods_supported: ["header"],
      logo_uri: url.origin + ICON_PATH,
    });
  }
  if ((path === "/.well-known/oauth-protected-resource/mcp/manual" || /^\/\.well-known\/oauth-protected-resource\/mcp\/manual\/nodes\/[^/]+$/.test(path)) && method === "GET") {
    return json({
      resource: url.origin + path.replace("/.well-known/oauth-protected-resource", ""),
      authorization_servers: [url.origin],
      bearer_methods_supported: ["header"],
      logo_uri: url.origin + ICON_PATH,
    });
  }

  if (path === "/register" && method === "POST") {
    const body = await readJsonObject(request);
    const result = await control.oauthRegister({
      client_name: body.client_name as string | undefined,
      redirect_uris: (body.redirect_uris as string[]) ?? [],
    }) as unknown as Record<string, unknown>;
    control.setOAuthIssuer(url.origin);
    return json({ ...result, client_id_issued_at: Math.floor(Date.now() / 1000) });
  }

  if (path === "/oauth/authorize") {
    if (method === "GET") return authorizeGet(request, url, control);
    if (method === "POST") return authorizePost(request, url, control);
    return null;
  }

  if (path === "/oauth/token" && method === "POST") return tokenExchange(request, url, control);

  return null;
}

/** Consent page. Must be logged in; unauthenticated browsers go to /login. */
async function authorizeGet(
  request: Request,
  url: URL,
  control: DurableObjectStub<ControlDO>,
): Promise<Response> {
  const params = authorizeParamsOrError(url.searchParams, url);
  if (params instanceof Response) return params;
  const client = await verifiedClient(control, params);
  if (client instanceof Response) return client;

  const ar = await consentSession(request, control, params);
  if (ar instanceof Response) return ar;

  const csrf = await control.csrfToken(cookieValue(request, "nexus_session"));
  const hidden = [...authorizationValues(params).entries()]
    .map(([name, value]) => `<input type="hidden" name="${escapeAttribute(name)}" value="${escapeAttribute(value)}">`)
    .join("\n      ");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize</title>
  <style>${AUTHORIZE_STYLES}</style>
</head>
<body>
  <main>
    <h1>Authorize MCP client</h1>
    <dl>
      <div class="detail"><dt>Client</dt><dd>${escapeAttribute(client.name || params.client_id)}</dd></div>
      <div class="detail"><dt>Redirect</dt><dd><code>${escapeAttribute(params.redirect_uri)}</code></dd></div>
    </dl>
    <form method="post" action="/oauth/authorize">
      ${hidden}
      <input type="hidden" name="csrf_token" value="${escapeAttribute(csrf)}">
      <button class="primary" type="submit" name="decision" value="allow">Allow</button>
      <button type="submit" name="decision" value="deny">Deny</button>
    </form>
  </main>
</body>
</html>`;

  return new Response(html, { status: 200, headers: await authorizePageHeaders() });
}

async function authorizePost(
  request: Request,
  url: URL,
  control: DurableObjectStub<ControlDO>,
): Promise<Response> {
  // The consent form is a same-origin browser POST; a missing or foreign Origin
  // is rejected before reading any parameter.
  if (request.headers.get("Origin") !== url.origin) {
    return oauthErrorResponse(403, "access_denied", "origin rejected");
  }
  const mediaType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
  if (mediaType !== OAUTH_FORM_CONTENT_TYPE) {
    return oauthErrorResponse(400, "invalid_request", "authorization form must be urlencoded");
  }

  let params: AuthorizationParams;
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
    params = parseAuthorizationParams(form, url.origin + "/mcp", url.origin);
  } catch (err) {
    return paramErrorResponse(err);
  }
  // The redirect_uri must be registered for this client before any redirect
  // (including deny) can point at it — otherwise denial becomes an open redirect.
  const clientOrError = await verifiedClient(control, params);
  if (clientOrError instanceof Response) return clientOrError;

  const ar = await consentSession(request, control, params);
  if (ar instanceof Response) return ar;

  // Browsers submit the CSRF token as a form field; API callers may send the
  // header instead. Both are accepted, the value is verified either way.
  const presented = request.headers.get("X-CSRF-Token") ?? form.get("csrf_token") ?? "";
  if (!(await control.verifyCsrf(ar.sessionToken, presented))) {
    return oauthErrorResponse(403, "access_denied", "csrf rejected");
  }

  const decision = (form.get("decision") ?? "").trim();
  if (decision === "deny") {
    // RFC 6749 §4.1.2.1: denial is an error redirect, not a page.
    return redirectTo(oauthRedirectUrl(params.redirect_uri, { error: "access_denied", state: params.state }));
  }
  if (decision !== "allow") {
    return redirectTo(oauthRedirectUrl(params.redirect_uri, { error: "invalid_request", state: params.state }));
  }

  try {
    const result = await control.oauthAuthorize({
      client_id: params.client_id,
      redirect_uri: params.redirect_uri,
      code_challenge: params.code_challenge,
      resource: params.resource,
      userId: ar.session.userId,
    });
    return redirectTo(oauthRedirectUrl(result.redirect_uri, { code: result.code, state: params.state }));
  } catch {
    // A failed grant issuance must still return to the client with `state`.
    return redirectTo(oauthRedirectUrl(params.redirect_uri, { error: "server_error", state: params.state }));
  }
}

async function tokenExchange(
  request: Request,
  url: URL,
  control: DurableObjectStub<ControlDO>,
): Promise<Response> {
  let params: URLSearchParams | null;
  try {
    params = await readOAuthParams(request);
    if (!params) {
      return oauthErrorResponse(400, "invalid_request", "token request must be urlencoded or JSON");
    }
    rejectRepeatedParams(params, TOKEN_PARAM_NAMES);
  } catch (err) {
    return oauthErrorResponse(400, "invalid_request", err instanceof Error ? err.message : "invalid token request");
  }

  // Public clients (token_endpoint_auth_method=none) must not authenticate.
  if (usesClientSecret(request, params)) {
    return oauthErrorResponse(401, "invalid_client", "public clients must not use a client secret");
  }

  try {
    const result = await control.oauthToken({
      grant_type: (params.get("grant_type") ?? "").trim(),
      code: params.get("code") ?? undefined,
      refresh_token: params.get("refresh_token") ?? undefined,
      client_id: (params.get("client_id") ?? "").trim(),
      redirect_uri: params.get("redirect_uri") ?? undefined,
      code_verifier: params.get("code_verifier") ?? undefined,
      resource: params.get("resource") ?? undefined,
      userAgent: request.headers.get("User-Agent") ?? undefined,
    });
    const out = result as unknown as Record<string, unknown>;
    return json({ ...out, scope: out.scope ?? "mcp" }, 200, { "Cache-Control": "no-store" });
  } catch (err) {
    return tokenErrorResponse(err);
  }
}

/** Map an internal OAuth failure onto the RFC 6749 §5.2 error body. */
function tokenErrorResponse(err: unknown): Response {
  const app = fromRpcError(err) ?? (err instanceof AppError ? err : null);
  if (!app) return oauthErrorResponse(500, "server_error", "OAuth token request failed");
  const code = TOKEN_ERROR_CODES[app.code] ?? "invalid_grant";
  return oauthErrorResponse(code === "server_error" ? 500 : 400, code, app.publicMessage);
}

/** Reject a client_secret or HTTP Basic authentication on a public client. */
function usesClientSecret(request: Request, params: URLSearchParams): boolean {
  const authorization = (request.headers.get("Authorization") ?? "").trim().toLowerCase();
  return authorization.startsWith("basic ") || (params.get("client_secret") ?? "") !== "";
}

/** Resolve the registered client for this request, or the 400 response. */
async function verifiedClient(
  control: DurableObjectStub<ControlDO>,
  params: AuthorizationParams,
): Promise<{ name: string } | Response> {
  const client = await control.oauthClient(params.client_id, params.redirect_uri);
  if (!client) return oauthErrorResponse(400, "invalid_request", "invalid client_id or redirect_uri");
  return client;
}

function authorizeParamsOrError(values: URLSearchParams, url: URL): AuthorizationParams | Response {
  try {
    return parseAuthorizationParams(values, url.origin + "/mcp", url.origin);
  } catch (err) {
    return paramErrorResponse(err);
  }
}

function paramErrorResponse(err: unknown): Response {
  const message = err instanceof OAuthParamError || err instanceof Error ? err.message : "invalid request";
  return oauthErrorResponse(400, "invalid_request", message);
}

/**
 * Resolve the consenting browser's session, or the redirect that gets it one.
 *
 * A session that still owes a password change goes to /change-password first —
 * and carries the consent URL along, or every client would come back to a
 * password prompt with no way to finish the grant. Mirrors `oauthAuthorize` in
 * the Go edition's `internal/httpx/oauth.go`.
 */
async function consentSession(
  request: Request,
  control: DurableObjectStub<ControlDO>,
  params: AuthorizationParams,
): Promise<AuthedRequest | Response> {
  let ar: AuthedRequest;
  try {
    ar = await requireSession(request, control);
  } catch {
    return loginRedirect(params);
  }
  if (ar.session.mustChangePassword) {
    return redirectTo("/change-password?return_to=" + encodeURIComponent(consentPath(params)));
  }
  return ar;
}

function consentPath(params: AuthorizationParams): string {
  return "/oauth/authorize?" + authorizationValues(params).toString();
}

function loginRedirect(params: AuthorizationParams): Response {
  return redirectTo("/login?return_to=" + encodeURIComponent(consentPath(params)));
}

function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
}

async function authorizePageHeaders(): Promise<Record<string, string>> {
  // CSP hashes the exact bytes between the style tags and uses standard Base64.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(AUTHORIZE_STYLES));
  const styleHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    Vary: "Accept-Language",
    // Same-origin keeps a real Origin on the form POST (no-referrer makes
    // Chromium send `Origin: null`) while never leaking Referer cross-origin.
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'none'; style-src 'sha256-${styleHash}'`,
  };
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    throw new AppError("INVALID_JSON", "invalid JSON body", 400);
  }
}
