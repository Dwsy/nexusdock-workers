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

it("discovery metadata advertises PKCE S256 + DCR", async () => {
  const res = await call("/.well-known/oauth-authorization-server");
  expect(res.status).toBe(200);
  const body = await res.json() as any;
  expect(body.code_challenge_methods_supported).toContain("S256");
  expect(body.registration_endpoint).toContain("/register");
});

it("full OAuth code flow: register -> authorize -> token -> MCP", async () => {
  // 1. DCR
  const regRes = await call("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test Client", redirect_uris: ["http://127.0.0.1/callback"] }),
  });
  expect(regRes.status).toBe(200);
  const client = await regRes.json() as { client_id: string };
  expect(client.client_id).toMatch(/^oauthc_/);

  // 2. PKCE challenge
  const verifier = "verifier-" + Math.random().toString(36).slice(2) + "-abcdefghijklmnop";
  const challenge = await b64urlSha256(verifier);
  const resource = BASE + "/mcp";

  // 3. Authorize (form POST with admin session + CSRF)
  const form = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1/callback",
    code_challenge: challenge,
    resource,
    csrf_token: csrf,
    decision: "allow",
  });
  const authRes = await call("/oauth/authorize", {
    method: "POST",
    headers: { Cookie: adminCookie, "X-CSRF-Token": csrf, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  expect(authRes.status).toBe(302);
  const location = authRes.headers.get("Location")!;
  const code = new URL(location, BASE).searchParams.get("code")!;
  expect(code).toBeTruthy();

  // 4. Token exchange
  const tokenRes = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code", code, client_id: client.client_id,
      redirect_uri: "http://127.0.0.1/callback", code_verifier: verifier, resource,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = await tokenRes.json() as { access_token: string; refresh_token: string; token_type: string };
  expect(tokens.access_token).toMatch(/^at_/);
  expect(tokens.refresh_token).toMatch(/^rt_/);

  // 5. Use access token on /mcp
  const mcpRes = await call("/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  expect(mcpRes.status).toBe(200);
  expect(((await mcpRes.json()) as any).result.serverInfo.name).toBe("nexusdock");

  // 6. Refresh rotation
  const refreshRes = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
  });
  expect(refreshRes.status).toBe(200);
  const rotated = await refreshRes.json() as { access_token: string; refresh_token: string };
  expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

  // 7. Replay detection: old refresh token now rejected + grant revoked
  const replayRes = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id }),
  });
  expect(replayRes.status).toBe(400);
});

it("rejects DCR with no valid redirect_uri", async () => {
  const res = await call("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["javascript:alert(1)"] }),
  });
  expect(res.status).toBe(400);
});

it("rejects token exchange with wrong PKCE verifier", async () => {
  const regRes = await call("/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://127.0.0.1/cb2"] }),
  });
  const { client_id } = await regRes.json() as { client_id: string };
  const challenge = await b64urlSha256("correct-verifier-abcdefghijklmnopqrstuvwxyz");
  const form = new URLSearchParams({
    client_id, redirect_uri: "http://127.0.0.1/cb2", code_challenge: challenge,
    resource: BASE + "/mcp", csrf_token: csrf, decision: "allow",
  });
  const authRes = await call("/oauth/authorize", {
    method: "POST", headers: { Cookie: adminCookie, "X-CSRF-Token": csrf, Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const code = new URL(authRes.headers.get("Location")!, BASE).searchParams.get("code")!;
  const tokenRes = await call("/oauth/token", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ grant_type: "authorization_code", code, client_id, redirect_uri: "http://127.0.0.1/cb2", code_verifier: "wrong-verifier-abcdefghijklmnop" }),
  });
  expect(tokenRes.status).toBe(400);
});
