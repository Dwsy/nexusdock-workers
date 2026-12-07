import { it, expect, beforeAll } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/do/ControlDO";
import { CONTROL_SCHEMA, splitStatements } from "../src/lib/schema";
import { sha256Hex } from "../src/lib/util";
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

it("serves a responsive consent page with hash-authorized styles and escaped details", async () => {
  const redirectUri = `http://127.0.0.1/callback/${"a".repeat(300)}?first=1&second=2`;
  const clientId = await registerClient(redirectUri, "<Example & Co>");
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: await b64urlSha256("consent-style-fixture-verifier"),
    code_challenge_method: "S256",
  });
  const page = await call(`/oauth/authorize?${query}`, { headers: { Cookie: adminCookie } });
  expect(page.status).toBe(200);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  const html = await page.text();
  const styles = html.match(/<style>([\s\S]+?)<\/style>/)?.[1];
  expect(styles).toBeDefined();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(styles));
  const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  const policy = page.headers.get("Content-Security-Policy")?.split("; ");
  expect(policy?.find((directive) => directive.startsWith("style-src "))).toBe(`style-src 'sha256-${hash}'`);
  expect(policy).toContain("script-src 'none'");
  expect(html).toContain('name="viewport" content="width=device-width, initial-scale=1"');
  expect(html).toContain("&lt;Example &amp; Co&gt;");
  expect(html).toContain(`<code>${redirectUri.replace("&", "&amp;")}</code>`);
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

const grantPath = "/v1/settings/mcp/oauth-grants";
const managedRedirect = "http://127.0.0.1/cb-managed";
const managedVerifier = "managed-client-verifier-abcdefghijklmnopqrstuvwxyz";

async function managedCode(clientId: string, resource = BASE + "/mcp"): Promise<string> {
  const consent = consentForm({
    response_type: "code", client_id: clientId, redirect_uri: managedRedirect,
    code_challenge: await b64urlSha256(managedVerifier), code_challenge_method: "S256",
    resource, decision: "allow",
  });
  const headers = new Headers(consent.headers);
  headers.set("User-Agent", "ConsentBrowser/1.0");
  const response = await call("/oauth/authorize", { ...consent, headers });
  expect(response.status).toBe(302);
  const code = new URL(response.headers.get("Location")!, BASE).searchParams.get("code");
  expect(Boolean(code)).toBe(true);
  return code!;
}

function exchangeManagedCode(clientId: string, code: string, userAgent?: string): Promise<Response> {
  return call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "authorization_code", client_id: clientId, code,
    redirect_uri: managedRedirect, code_verifier: managedVerifier,
  }, userAgent ? { "User-Agent": userAgent } : {}));
}

type ManagedGrant = {
  id: string;
  label: string;
  client_name: string;
  user_agent: string;
  user_agent_source: string | null;
  last_seen_at: string | null;
  status: string;
};

async function managedGrants(name: string): Promise<ManagedGrant[]> {
  const response = await call(grantPath, { headers: adminHeaders() });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const { items } = await response.json() as { items: ManagedGrant[] };
  return items.filter((item) => item.client_name === name);
}

function mcpInitialize(accessToken: string, userAgent?: string, path = "/mcp"): Promise<Response> {
  return call(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json",
      ...(userAgent ? { "User-Agent": userAgent } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
}

it("tracks each grant separately and lets only its owner label and revoke it", async () => {
  const name = "Management test Mac client";
  const clientId = await registerClient(managedRedirect, name);
  const tokenAgent = "ExampleDesktop/1.0 (Macintosh)";
  const first = await exchangeManagedCode(clientId, await managedCode(clientId), tokenAgent);
  expect(first.status).toBe(200);
  const tokens = await first.json() as { access_token: string; refresh_token: string };
  const [grant] = await managedGrants(name);
  const second = await exchangeManagedCode(clientId, await managedCode(clientId), tokenAgent);
  expect(second.status).toBe(200);
  const other = await second.json() as { access_token: string };
  expect(await managedGrants(name)).toHaveLength(2);
  expect(grant).toMatchObject({ label: "", status: "active", user_agent: tokenAgent, user_agent_source: "token", last_seen_at: null });
  expect(Object.keys(grant).sort()).toEqual([
    "client_name", "created_at", "id", "label", "last_seen_at", "refresh_expires_at", "resource",
    "revoked_at", "status", "user_agent", "user_agent_source",
  ]);

  const path = `${grantPath}/${grant.id}`;
  const labelHeaders = adminHeaders({ "Content-Type": "application/json", "X-CSRF-Token": csrf });
  const setLabel = (label: unknown, headers = labelHeaders) => call(path, {
    method: "PATCH", headers, body: JSON.stringify({ label }),
  });
  expect((await call(grantPath, { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
  expect((await setLabel("Mac", adminHeaders({ "Content-Type": "application/json" }))).status).toBe(403);
  expect((await setLabel("Mac", { ...labelHeaders, Origin: "https://other.example" })).status).toBe(403);
  expect((await setLabel(42)).status).toBe(400);
  expect((await setLabel("x".repeat(81))).status).toBe(400);
  expect((await setLabel("  我的 Mac  ")).status).toBe(200);

  const { CONTROL, CONTROL_DO_NAME } = env as unknown as Env;
  const control = CONTROL.get(CONTROL.idFromName(CONTROL_DO_NAME || "global"));
  expect(await control.listOAuthGrants("unrelated_user")).toEqual([]);
  await expect(control.setOAuthGrantLabel("unrelated_user", grant.id, "another label")).rejects.toThrow("OAuth grant not found");
  await expect(control.revokeOAuthGrant("unrelated_user", grant.id)).rejects.toThrow("OAuth grant not found");

  const agent = "DesktopMcp/2.1 (Darwin)".padEnd(540, "x");
  expect((await mcpInitialize(tokens.access_token, agent)).status).toBe(200);
  const observed = (await managedGrants(name)).find((item) => item.id === grant.id)!;
  expect(observed).toMatchObject({ label: "我的 Mac", user_agent: agent.slice(0, 512), user_agent_source: "mcp" });
  expect(observed.last_seen_at).toBeTruthy();
  expect((await mcpInitialize(tokens.access_token, "AnotherAgent/1.0")).status).toBe(200);
  expect((await managedGrants(name)).find((item) => item.id === grant.id)).toEqual(observed);

  const refresh = (refreshToken: string) => call("/oauth/token", formRequest("/oauth/token", {
    grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId,
  }, { "User-Agent": "TokenProxy/2.0" }));
  const rotated = await refresh(tokens.refresh_token);
  expect(rotated.status).toBe(200);
  const newTokens = await rotated.json() as typeof tokens;
  expect((await managedGrants(name)).find((item) => item.id === grant.id)).toMatchObject({
    label: "我的 Mac", user_agent: agent.slice(0, 512), user_agent_source: "mcp",
  });
  expect((await setLabel("   ")).status).toBe(200);
  expect((await call(path, { method: "DELETE", headers: adminHeaders() })).status).toBe(403);
  const revoke = () => call(path, { method: "DELETE", headers: adminHeaders({ "X-CSRF-Token": csrf }) });
  expect((await revoke()).status).toBe(200);
  expect((await revoke()).status).toBe(200);
  expect((await mcpInitialize(newTokens.access_token)).status).toBe(401);
  expect((await refresh(newTokens.refresh_token)).status).toBe(400);
  expect((await mcpInitialize(other.access_token)).status).toBe(200);
  expect((await managedGrants(name)).find((item) => item.id === grant.id)).toMatchObject({ label: "", status: "revoked" });
});

it("lists grants without a reported UA and backfills them from authenticated MCP use", async () => {
  const name = "Management test without User-Agent";
  const clientId = await registerClient(managedRedirect, name);
  const response = await exchangeManagedCode(clientId, await managedCode(clientId, BASE + "/mcp/manual"));
  expect(response.status).toBe(200);
  const tokens = await response.json() as { access_token: string };
  const [grant] = await managedGrants(name);
  expect(grant).toMatchObject({ user_agent: "", user_agent_source: null, last_seen_at: null });
  expect((await mcpInitialize("invalid-access-token", "Untrusted/1.0", "/mcp/manual")).status).toBe(401);
  expect((await mcpInitialize(tokens.access_token, undefined, "/mcp/manual")).status).toBe(200);
  expect((await managedGrants(name))[0]).toMatchObject({ user_agent: "", user_agent_source: null });
  expect((await mcpInitialize(tokens.access_token, "ManualClient/1.0 (macOS)", "/mcp/manual")).status).toBe(200);
  expect((await managedGrants(name))[0]).toMatchObject({ user_agent: "ManualClient/1.0 (macOS)", user_agent_source: "mcp" });
});

it("does not list a phantom grant after concurrent code exchanges", async () => {
  const name = "Management test concurrent exchange";
  const clientId = await registerClient(managedRedirect, name);
  const code = await managedCode(clientId);
  const attempts = await Promise.all([
    exchangeManagedCode(clientId, code, "First/1.0"),
    exchangeManagedCode(clientId, code, "Second/1.0"),
  ]);
  expect(attempts.map((response) => response.status).sort()).toEqual([200, 400]);
  const items = await managedGrants(name);
  expect(items).toHaveLength(1);
  expect(items[0].user_agent).toBe(attempts[0].status === 200 ? "First/1.0" : "Second/1.0");
});

it("upgrades a v3 store without invalidating its existing OAuth grant", async () => {
  const { CONTROL } = env as unknown as Env;
  const legacy = CONTROL.get(CONTROL.newUniqueId());
  const access = "legacy-test-access";
  const accessHash = await sha256Hex(access);
  const refreshHash = await sha256Hex("legacy-test-refresh");
  const created = new Date().toISOString();
  const expiry = new Date(Date.now() + 600_000).toISOString();
  const resource = BASE + "/mcp";
  await runInDurableObject(legacy, (_instance, state) => {
    const sql = state.storage.sql;
    for (const statement of splitStatements(CONTROL_SCHEMA)) {
      if (!statement.includes("oauth_grant_metadata")) sql.exec(statement);
    }
    sql.exec("INSERT INTO app_meta(key, value) VALUES('schema_version', '3')");
    sql.exec("INSERT INTO users(id, username, created_at, updated_at) VALUES('owner', 'owner', ?, ?)", created, created);
    sql.exec(
      `INSERT INTO oauth_clients(id, client_name, redirect_uris_json, grant_types_json, response_types_json, created_at, last_used_at)
       VALUES('client','Old client','[]','[]','[]',?,?)`,
      created, created,
    );
    sql.exec(
      `INSERT INTO oauth_grants(id, client_id, user_id, resource, access_token_hash, refresh_token_hash,
       access_expires_at, refresh_expires_at, created_at, updated_at) VALUES('grant','client','owner',?,?,?,?,?,?,?)`,
      resource, accessHash, refreshHash, expiry, expiry, created, created,
    );
  });

  expect(await legacy.listOAuthGrants("owner")).toMatchObject([{ id: "grant", label: "", user_agent: "", status: "active" }]);
  expect(await legacy.authenticateAccess(access, "LegacyClient/3.0 (macOS)")).toEqual({ userId: "owner", resource });
  expect(await legacy.listOAuthGrants("owner")).toMatchObject([{ id: "grant", user_agent: "LegacyClient/3.0 (macOS)", user_agent_source: "mcp" }]);
});

// A consent flow starts in the client's browser, not ours: /oauth/authorize is
// reached by a top-level navigation from a third-party consent screen. If the
// session cookie is SameSite=Strict the browser withholds it, and the flow can
// never get past /login.
it("session cookie survives a cross-site top-level navigation to the consent page", async () => {
  const login = await call("/v1/auth/login", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  expect(login.headers.get("Set-Cookie")).toContain("SameSite=Lax");
  expect(login.headers.get("Set-Cookie")).not.toContain("SameSite=Strict");
});

it("sends an unauthenticated consent request to login with the full authorization URL", async () => {
  const redirectUri = "http://127.0.0.1/callback";
  const clientId = await registerClient(redirectUri);
  const query = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri,
    code_challenge: await b64urlSha256("unauthenticated-consent-verifier-0001"),
    code_challenge_method: "S256", state: "state-keep-me",
  });
  const res = await call(`/oauth/authorize?${query}`);
  expect(res.status).toBe(302);
  const location = res.headers.get("Location")!;
  expect(location.startsWith("/login?return_to=")).toBe(true);

  // The return target has to round-trip the whole authorization request,
  // including state and the PKCE challenge, or the grant cannot be completed.
  const returnTo = new URLSearchParams(location.split("?")[1]).get("return_to")!;
  const parsed = new URL(returnTo, BASE);
  expect(parsed.pathname).toBe("/oauth/authorize");
  expect(parsed.searchParams.get("state")).toBe("state-keep-me");
  expect(parsed.searchParams.get("client_id")).toBe(clientId);
  expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
});
