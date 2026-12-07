import type { Env, ControlDO, SessionView } from "../do/ControlDO";
import { AppError } from "../lib/errors";
import { constantTimeEqual } from "../lib/util";

export const SESSION_COOKIE = "nexus_session";

/** Verified request context produced by the auth guards. */
export interface AuthedRequest {
  session: SessionView;
  sessionToken: string;
}

export function cookieValue(request: Request, name: string): string {
  const raw = request.headers.get("Cookie") ?? "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return "";
}

export function isLoopback(request: Request): boolean {
  const url = new URL(request.url);
  const host = url.hostname;
  const loop = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  const hasForwarded =
    request.headers.has("X-Forwarded-Proto") ||
    request.headers.has("X-Forwarded-Host") ||
    request.headers.has("Forwarded");
  return loop && !hasForwarded;
}

export function isSecureContext(request: Request): boolean {
  return new URL(request.url).protocol === "https:" || isLoopback(request);
}

/** Require a valid admin web session. */
export async function requireSession(request: Request, control: DurableObjectStub<ControlDO>): Promise<AuthedRequest> {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) throw new AppError("UNAUTHORIZED", "not logged in", 401);
  const session = await control.getSession(token);
  if (!session) throw new AppError("UNAUTHORIZED", "session invalid or expired", 401);
  return { session, sessionToken: token };
}

/** Require a valid admin session that has completed the forced password change. */
export async function requireFullSession(request: Request, control: DurableObjectStub<ControlDO>): Promise<AuthedRequest> {
  const ar = await requireSession(request, control);
  if (ar.session.mustChangePassword) {
    throw new AppError("PASSWORD_CHANGE_REQUIRED", "password change required", 403);
  }
  return ar;
}

/** For unsafe methods: verify same-origin + CSRF header. */
export async function requireCsrf(request: Request, control: DurableObjectStub<ControlDO>, ar: AuthedRequest): Promise<void> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

  const origin = request.headers.get("Origin");
  if (origin) {
    const expected = new URL(request.url).origin;
    if (origin !== expected) throw new AppError("CSRF_FAILED", "origin mismatch", 403);
  }
  const presented = request.headers.get("X-CSRF-Token") ?? "";
  if (!presented) throw new AppError("CSRF_FAILED", "invalid csrf token", 403);
  const valid = ar.session.csrfToken
    ? constantTimeEqual(ar.session.csrfToken, presented)
    : await control.verifyCsrf(ar.sessionToken, presented);
  if (!valid) throw new AppError("CSRF_FAILED", "invalid csrf token", 403);
}

/**
 * `SameSite=Lax` rather than `Strict`: the OAuth consent flow is reached by a
 * top-level navigation from a third-party consent screen, and under `Strict`
 * the browser drops the session cookie on that navigation, so `/oauth/authorize`
 * bounces to /login in a loop instead of showing the consent form. Lax still
 * keeps the cookie off cross-site subrequests and form POSTs.
 */
export function sessionCookieHeader(token: string, remember: boolean, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) attrs.push("Secure");
  if (remember) {
    const maxAge = 30 * 24 * 3600;
    attrs.push(`Max-Age=${maxAge}`);
  }
  return attrs.join("; ");
}

export function clearCookieHeader(secure: boolean): string {
  const attrs = [`${SESSION_COOKIE}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}
