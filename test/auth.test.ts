import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../src/index";
import { SCHEMA_VERSION } from "../src/lib/constants";

const BASE = "https://example.com";
const USER = "admin";
const PASS = "a-very-strong-password-2026";

function ctx(): ExecutionContext {
  return {} as ExecutionContext;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(BASE + path, init), env, ctx());
}

function cookieFrom(res: Response): string {
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  return setCookie.split(";")[0];
}

describe("P1 authentication", () => {
  beforeAll(async () => {
    // Init is local-only: use a loopback-looking host with no forwarded headers.
    const status = await worker.fetch(new Request("http://127.0.0.1/v1/auth/status"), env, ctx());
    const { initialized } = (await status.json()) as { initialized: boolean };
    if (!initialized) {
      const res = await worker.fetch(
        new Request("http://127.0.0.1/v1/admin/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username: USER, password: PASS, display_name: "Admin" }),
        }),
        env,
        ctx(),
      );
      expect(res.status).toBe(200);
    }
  });

  it("auth/status reports initialized", async () => {
    const res = await call("/v1/auth/status");
    expect(res.status).toBe(200);
    expect((await res.json()) as { initialized: boolean }).toEqual({ initialized: true });
  });

  it("login requires HTTPS (non-loopback HTTP rejected)", async () => {
    const res = await worker.fetch(
      new Request("http://example.com/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: USER, password: PASS }),
      }),
      env,
      ctx(),
    );
    expect(res.status).toBe(403);
  });

  it("rejects wrong password (unknown account, avoids throttling admin)", async () => {
    const res = await call("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "nonexistent_user", password: "wrong-password-xxxx" }),
    });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("INVALID_CREDENTIALS");
  });

  it("logs in with correct credentials and sets a session cookie", async () => {
    const res = await call("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; session: { username: string; csrf_token: string } };
    expect(body.ok).toBe(true);
    expect(body.session.username).toBe(USER);
    expect(body.session.csrf_token).toBeTruthy();
    expect(res.headers.get("Set-Cookie")).toContain("nexus_session=");
    expect(res.headers.get("Set-Cookie")).toContain("HttpOnly");
  });

  it("session + csrf round-trip works", async () => {
    const login = await call("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    });
    const cookie = cookieFrom(login);

    const csrfRes = await call("/v1/auth/csrf", { headers: { Cookie: cookie } });
    expect(csrfRes.status).toBe(200);
    const { csrf_token } = (await csrfRes.json()) as { csrf_token: string };
    expect(csrf_token).toBeTruthy();

    const sessionRes = await call("/v1/auth/session", { headers: { Cookie: cookie } });
    expect(sessionRes.status).toBe(200);
    const session = (await sessionRes.json()) as { session: { csrf_token: string } };
    expect(session.session.csrf_token).toBe(csrf_token);

    // No cookie -> 401
    const noCookie = await call("/v1/auth/session");
    expect(noCookie.status).toBe(401);
  });

  it("logout requires valid CSRF and invalidates the session", async () => {
    const login = await call("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    });
    const cookie = cookieFrom(login);
    const { csrf_token } = (await (await call("/v1/auth/csrf", { headers: { Cookie: cookie } })).json()) as { csrf_token: string };

    // Missing CSRF -> 403
    const bad = await call("/v1/auth/logout", { method: "POST", headers: { Cookie: cookie } });
    expect(bad.status).toBe(403);

    const ok = await call("/v1/auth/logout", {
      method: "POST",
      headers: { Cookie: cookie, "X-CSRF-Token": csrf_token, Origin: BASE },
    });
    expect(ok.status).toBe(200);

    const after = await call("/v1/auth/session", { headers: { Cookie: cookie } });
    expect(after.status).toBe(401);
  });

  it("system/status accessible with a valid full session", async () => {
    const login = await call("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: USER, password: PASS }),
    });
    const cookie = cookieFrom(login);
    const res = await call("/v1/system/status", { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; schema_version: number; database: string };
    expect(body.schema_version).toBe(SCHEMA_VERSION);
    expect(body.database).toBe("ok");
  });
});
