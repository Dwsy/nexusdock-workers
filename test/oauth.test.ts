import { it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext { return {} as ExecutionContext; }
async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}
function cookieFrom(res: Response): string {
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0];
}
async function b64urlSha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  let b = "";
  for (const x of new Uint8Array(d)) b += String.fromCharCode(x);
  return btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let adminCookie = "";
let csrf = "";

beforeAll(async () => {
  const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
  if (!(await status.json() as { initialized: boolean }).initialized) {
    await worker.fetch(new Request("http://127.0.0.1/v1/admin/init", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    }), env, ctx());
  }
  adminCookie = cookieFrom(await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  }));
  csrf = ((await (await call("/v1/auth/csrf", { headers: { Cookie: adminCookie } })).json()) as { csrf_token: string }).csrf_token;
});

async function registerClient(redirectUri: string, name = "Test Client"): Promise<string> {
  const res = await call("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [redirectUri] }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** RFC 6749 wire format: application/x-www-form-urlencoded. */
function formRequest(path: string, params: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(params).toString(),
  };
}

function adminHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { Origin: BASE, ...extra };
  headers.Cookie = adminCookie;
  return headers;
}

function consentForm(params: Record<string, string>, withCsrfHeader = true): RequestInit {
  return {
    method: "POST",
    headers: adminHeaders({
      "Content-Type": "application/x-www-form-urlencoded",
      ...(withCsrfHeader ? { "X-CSRF-Token": csrf } : {}),
    }),
    body: new URLSearchParams(params).toString(),
  };
}

it("discovery metadata advertises PKCE S256, DCR and resource indicators", async () => {
  const res = await call("/.well-known/oauth-authorization-server");
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.code_challenge_methods_supported).toContain("S256");
  expect(body.registration_endpoint).toContain("/register");
  expect(body.resource_indicators_supported).toBe(true);
});

it("full OAuth code flow over form-encoded requests preserves state", async () => {
  const redirectUri = "http://127.0.0.1/callback";
  const clientId = await registerClient(redirectUri);
  expect(clientId).toMatch(/^oauthc_/);

  const verifier = "verifier-" + Math.random().toString(36).slice(2) + "-abcdefghijklmnop";
  const challenge = await b64urlSha256(verifier);
  const resource = BASE + "/mcp";
  const state = "state-" + Math.random().toString(36).slice(2);

  // 1. Consent page carries every authorization parameter, including state.
  const authorizeQuery = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource, state,
  });
  const page = await call("/oauth/authorize?" + authorizeQuery.toString(), { headers: { Cookie: adminCookie } });
  expect(page.status).toBe(200);
  const html = await page.text();
  // same-origin keeps a real Origin on the form POST; no form-action allows the
  // cross-origin redirect to the registered callback.
  expect(page.headers.get("Referrer-Policy")).toBe("same-origin");
  expect(page.headers.get("Content-Security-Policy")).not.toContain("form-action");
  expect(html).toContain(`name="state" value="${state}"`);
  expect(html).toContain(`name="code_challenge_method" value="S256"`);
  expect(html).toContain(`name="response_type" value="code"`);

  // 2. Consent (form POST, CSRF submitted as a form field like a browser does)
  const authRes = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource, state,
    csrf_token: csrf, decision: "allow",
  }, false));
  expect(authRes.status).toBe(302);
  const location = new URL(authRes.headers.get("Location")!, BASE);
  expect(location.searchParams.get("state")).toBe(state);
  const code = location.searchParams.get("code")!;
  expect(code).toBeTruthy();

  // 3. Token exchange uses the RFC 6749 form encoding, not JSON.
  const tokenRes = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "authorization_code", code, client_id: clientId,
    redirect_uri: redirectUri, code_verifier: verifier, resource,
  }));
  expect(tokenRes.status).toBe(200);
  const tokens = await tokenRes.json() as { access_token: string; refresh_token: string; token_type: string };
  expect(tokens.access_token).toMatch(/^at_/);
  expect(tokens.refresh_token).toMatch(/^rt_/);
  expect(tokens.token_type).toBe("Bearer");
  expect(tokenRes.headers.get("Cache-Control")).toBe("no-store");

  // 4. Access token works on /mcp
  const mcpRes = await call("/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  expect(mcpRes.status).toBe(200);
  expect(((await mcpRes.json()) as any).result.serverInfo.name).toBe("nexusdock");

  // 5. Refresh rotation over form encoding
  const refreshRes = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId,
  }));
  expect(refreshRes.status).toBe(200);
  const rotated = await refreshRes.json() as { access_token: string; refresh_token: string };
  expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

  // 6. Replay detection: old refresh token now rejected + grant revoked
  const replayRes = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId,
  }));
  expect(replayRes.status).toBe(400);
  expect(((await replayRes.json()) as any).error).toBe("invalid_grant");
});

it("keeps accepting JSON token requests for non-browser clients", async () => {
  const redirectUri = "http://127.0.0.1/cb-json";
  const clientId = await registerClient(redirectUri, "JSON Client");
  const verifier = "json-verifier-abcdefghijklmnopqrstuvwxyz";
  const challenge = await b64urlSha256(verifier);
  const state = "json-state";

  const authRes = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    state, csrf_token: csrf, decision: "allow",
  }, false));
  const code = new URL(authRes.headers.get("Location")!, BASE).searchParams.get("code")!;

  const tokenRes = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code", code, client_id: clientId,
      redirect_uri: redirectUri, code_verifier: verifier, resource: BASE + "/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  expect(((await tokenRes.json()) as any).access_token).toMatch(/^at_/);
});

it("rejects DCR with no valid redirect_uri", async () => {
  const res = await call("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
  });
  expect(res.status).toBe(400);
});

it("rejects token exchange with wrong PKCE verifier", async () => {
  const redirectUri = "http://127.0.0.1/cb2";
  const clientId = await registerClient(redirectUri, "PKCE Client");
  const challenge = await b64urlSha256("correct-verifier-abcdefghijklmnopqrstuvwxyz");
  const authRes = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    csrf_token: csrf, decision: "allow",
  }, false));
  const code = new URL(authRes.headers.get("Location")!, BASE).searchParams.get("code")!;
  const tokenRes = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "authorization_code", code, client_id: clientId,
    redirect_uri: redirectUri, code_verifier: "wrong-verifier-abcdefghijklmnop",
  }));
  expect(tokenRes.status).toBe(400);
  expect(((await tokenRes.json()) as any).error).toBe("invalid_grant");
});

it("enforces response_type=code and PKCE S256 on GET and POST authorize", async () => {
  const redirectUri = "http://127.0.0.1/cb3";
  const clientId = await registerClient(redirectUri, "Validation Client");
  const challenge = await b64urlSha256("validation-verifier-abcdefghijklmnopq");
  const base = {
    client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, resource: BASE + "/mcp",
  };

  // Implicit flow is not supported.
  const badType = await call("/oauth/authorize?" + new URLSearchParams({
    ...base, response_type: "token", code_challenge_method: "S256",
  }).toString(), { headers: { Cookie: adminCookie } });
  expect(badType.status).toBe(400);
  expect(((await badType.json()) as any).error).toBe("invalid_request");

  // Plain PKCE is not supported.
  const badMethod = await call("/oauth/authorize?" + new URLSearchParams({
    ...base, response_type: "code", code_challenge_method: "plain",
  }).toString(), { headers: { Cookie: adminCookie } });
  expect(badMethod.status).toBe(400);
  expect(((await badMethod.json()) as any).error).toBe("invalid_request");

  // Missing code_challenge_method is rejected too.
  const missingMethod = await call("/oauth/authorize?" + new URLSearchParams({
    ...base, response_type: "code",
  }).toString(), { headers: { Cookie: adminCookie } });
  expect(missingMethod.status).toBe(400);

  // Resource must be this MCP endpoint.
  const badResource = await call("/oauth/authorize?" + new URLSearchParams({
    ...base, response_type: "code", code_challenge_method: "S256", resource: "https://evil.example/mcp",
  }).toString(), { headers: { Cookie: adminCookie } });
  expect(badResource.status).toBe(400);

  // Same checks on the POST path.
  const postBadType = await call("/oauth/authorize", consentForm({
    ...base, response_type: "token", code_challenge_method: "S256", csrf_token: csrf, decision: "allow",
  }, false));
  expect(postBadType.status).toBe(400);
  expect(((await postBadType.json()) as any).error).toBe("invalid_request");

  const postBadMethod = await call("/oauth/authorize", consentForm({
    ...base, response_type: "code", code_challenge_method: "plain", csrf_token: csrf, decision: "allow",
  }, false));
  expect(postBadMethod.status).toBe(400);
});

it("deny returns a standards-compliant access_denied redirect with state", async () => {
  const redirectUri = "http://127.0.0.1/cb-deny";
  const clientId = await registerClient(redirectUri, "Deny Client");
  const challenge = await b64urlSha256("deny-verifier-abcdefghijklmnopqrstuv");
  const state = "deny-state-1";

  const res = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    state, csrf_token: csrf, decision: "deny",
  }, false));
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("Location")!, BASE);
  expect(location.origin + location.pathname).toBe(redirectUri);
  expect(location.searchParams.get("error")).toBe("access_denied");
  expect(location.searchParams.get("state")).toBe(state);
  expect(location.searchParams.get("code")).toBeNull();
});

it("never redirects to an unregistered redirect_uri", async () => {
  const clientId = await registerClient("http://127.0.0.1/cb-registered", "Redirect Client");
  const challenge = await b64urlSha256("redirect-verifier-abcdefghijklmnop");

  // GET: the consent page is not rendered for an unregistered redirect_uri.
  const page = await call("/oauth/authorize?" + new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb",
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
  }).toString(), { headers: { Cookie: adminCookie } });
  expect(page.status).toBe(400);

  // POST deny: no access_denied redirect to a URI this client never registered.
  const deny = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb",
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    state: "s", csrf_token: csrf, decision: "deny",
  }, false));
  expect(deny.status).toBe(400);
  expect(deny.headers.get("Location")).toBeNull();

  // Unknown client is rejected the same way.
  const unknown = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: "oauthc_missing", redirect_uri: "http://127.0.0.1/cb-registered",
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    state: "s", csrf_token: csrf, decision: "deny",
  }, false));
  expect(unknown.status).toBe(400);
});

it("validates resource indicators on the token endpoint", async () => {
  const redirectUri = "http://127.0.0.1/cb-target";
  const clientId = await registerClient(redirectUri, "Target Client");
  const verifier = "target-verifier-abcdefghijklmnopqrstuv";
  const challenge = await b64urlSha256(verifier);

  const authRes = await call("/oauth/authorize", consentForm({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    csrf_token: csrf, decision: "allow",
  }, false));
  const code = new URL(authRes.headers.get("Location")!, BASE).searchParams.get("code")!;

  // A different resource must not receive a token for our MCP endpoint.
  const wrongTarget = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "authorization_code", code, client_id: clientId,
    redirect_uri: redirectUri, code_verifier: verifier, resource: "https://other.example/mcp",
  }));
  expect(wrongTarget.status).toBe(400);
  const wrongBody = await wrongTarget.json() as any;
  expect(wrongBody.error).toBe("invalid_target");
  expect(typeof wrongBody.error_description).toBe("string");

  // The equivalent URI (default port elided) still works.
  const okTarget = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "authorization_code", code, client_id: clientId,
    redirect_uri: redirectUri, code_verifier: verifier, resource: "https://example.com:443/mcp",
  }));
  expect(okTarget.status).toBe(200);
});

it("rejects unusable token request encodings and public-client secrets", async () => {
  const clientId = await registerClient("http://127.0.0.1/cb-enc", "Encoding Client");

  const wrongType = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "text/plain" },
    body: "grant_type=authorization_code&client_id=" + clientId,
  });
  expect(wrongType.status).toBe(400);
  expect(((await wrongType.json()) as any).error).toBe("invalid_request");

  const repeated = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=refresh_token&client_id=${clientId}&refresh_token=a&refresh_token=b`,
  });
  expect(repeated.status).toBe(400);
  expect(((await repeated.json()) as any).error).toBe("invalid_request");

  const withSecret = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "refresh_token", client_id: clientId, refresh_token: "rt_x", client_secret: "shh",
  }));
  expect(withSecret.status).toBe(401);
  expect(((await withSecret.json()) as any).error).toBe("invalid_client");

  const unknownGrant = await call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "client_credentials", client_id: clientId,
  }));
  expect(unknownGrant.status).toBe(400);
  expect(((await unknownGrant.json()) as any).error).toBe("unsupported_grant_type");
});

it("consent page requires a session and a CSRF token", async () => {
  const redirectUri = "http://127.0.0.1/cb-auth";
  const clientId = await registerClient(redirectUri, "Session Client");
  const challenge = await b64urlSha256("session-verifier-abcdefghijklmnopqrs");
  const params = {
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: challenge, code_challenge_method: "S256", resource: BASE + "/mcp",
    state: "s1", decision: "allow",
  };

  // No session -> login redirect that preserves the request.
  const anonymous = await call("/oauth/authorize?" + new URLSearchParams(params).toString());
  expect(anonymous.status).toBe(302);
  const login = new URL(anonymous.headers.get("Location")!, BASE);
  expect(login.pathname).toBe("/login");
  expect(login.searchParams.get("return_to")).toContain("state=s1");

  // Missing CSRF -> 403 instead of issuing a code.
  const noCsrf = await call("/oauth/authorize", consentForm({ ...params, csrf_token: "" }, false));
  expect(noCsrf.status).toBe(403);

  // Foreign Origin -> 403 before any parameter handling.
  const foreign = await call("/oauth/authorize", {
    method: "POST",
    headers: adminHeaders({
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://evil.example",
      "X-CSRF-Token": csrf,
    }),
    body: new URLSearchParams({ ...params, csrf_token: csrf }).toString(),
  });
  expect(foreign.status).toBe(403);
});
