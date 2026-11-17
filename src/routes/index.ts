import { json, errorBody, AppError } from "../lib/errors";
import { newID } from "../lib/util";
import type { Env, ControlDO } from "../do/ControlDO";
import {
  cookieValue,
  requireSession,
  requireFullSession,
  requireCsrf,
  isSecureContext,
  isLoopback,
  sessionCookieHeader,
  clearCookieHeader,
} from "./auth";

export async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const requestId = request.headers.get("X-Request-Id") || newID("req");

  try {
    // ---- Liveness: never touches dependencies --------------------------------
    if ((path === "/health" || path === "/healthz") && method === "GET") {
      return withHeaders(json({ ok: true, service: "nexusdock" }), requestId);
    }

    const control = env.CONTROL.get(env.CONTROL.idFromName((env as any).CONTROL_DO_NAME || "global"));

    if (path === "/ready" && method === "GET") {
      return withHeaders(json(await control.ready()), requestId);
    }
    if (path === "/v1/system/status" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json(await control.systemStatus()), requestId);
    }
    if (path === "/v1/system/usage" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json(await control.usageReport()), requestId);
    }
    if (path === "/v1/system/ops" && method === "GET") {
      await requireFullSession(request, control);
      const ops = await control.opsReport() as Record<string, unknown>;
      return withHeaders(json({ ok: true, ...ops }), requestId);
    }

    // ---- P4: MCP Streamable HTTP + discovery --------------------------------
    if (path === "/mcp") {
      const { handleMcpHttp } = await import("./mcp-http");
      return withHeaders(await handleMcpHttp(request, env, control, requestId), requestId);
    }
    if (path === "/.well-known/oauth-authorization-server" && method === "GET") {
      const origin = url.origin;
      return withHeaders(json({
        issuer: origin,
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        registration_endpoint: origin + "/register",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["mcp"],
      }), requestId);
    }
    if (path === "/.well-known/oauth-protected-resource/mcp" && method === "GET") {
      return withHeaders(json({
        resource: url.origin + "/mcp",
        authorization_servers: [url.origin],
        bearer_methods_supported: ["header"],
      }), requestId);
    }

    // ---- P4b: OAuth 2.0 for MCP ---------------------------------------------
    if (path === "/register" && method === "POST") {
      const body = await readJson(request);
      const result = await control.oauthRegister({ client_name: body.client_name as string | undefined, redirect_uris: (body.redirect_uris as string[]) ?? [] }) as unknown as Record<string, unknown>;
      control.setOAuthIssuer(url.origin);
      return withHeaders(json({ ...result, client_id_issued_at: Math.floor(Date.now() / 1000) }), requestId);
    }

    if (path === "/oauth/authorize" && method === "GET") {
      // Must be logged in as admin to approve.
      await requireFullSession(request, control);
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const challenge = url.searchParams.get("code_challenge") ?? "";
      const resource = url.searchParams.get("resource") ?? url.origin + "/mcp";
      const csrf = await control.csrfToken(cookieValue(request, "nexus_session"));
      const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Authorize</title></head><body>
        <h2>Authorize MCP client</h2><p>Client: ${esc(clientId)}</p>
        <form method="post" action="/oauth/authorize">
          <input type="hidden" name="client_id" value="${esc(clientId)}">
          <input type="hidden" name="redirect_uri" value="${esc(redirectUri)}">
          <input type="hidden" name="code_challenge" value="${esc(challenge)}">
          <input type="hidden" name="resource" value="${esc(resource)}">
          <input type="hidden" name="csrf_token" value="${esc(csrf)}">
          <button type="submit" name="decision" value="allow">Allow</button>
          <button type="submit" name="decision" value="deny">Deny</button>
        </form></body></html>`;
      return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "X-Request-Id": requestId, "Cache-Control": "no-store" } });
    }

    if (path === "/oauth/authorize" && method === "POST") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      const form = new URLSearchParams(await request.text());
      if (form.get("decision") !== "allow") throw new AppError("ACCESS_DENIED", "authorization denied", 403);
      const result = await control.oauthAuthorize({
        client_id: form.get("client_id") ?? "",
        redirect_uri: form.get("redirect_uri") ?? "",
        code_challenge: form.get("code_challenge") ?? "",
        resource: form.get("resource") ?? "",
        userId: ar.session.userId,
      });
      const sep = result.redirect_uri.includes("?") ? "&" : "?";
      return new Response(null, { status: 302, headers: { Location: `${result.redirect_uri}${sep}code=${encodeURIComponent(result.code)}&state=${encodeURIComponent(form.get("state") ?? "")}`, "X-Request-Id": requestId } });
    }

    if (path === "/oauth/token" && method === "POST") {
      const body = await readJson(request);
      const result = await control.oauthToken({
        grant_type: String(body.grant_type ?? ""),
        code: body.code as string | undefined,
        refresh_token: body.refresh_token as string | undefined,
        client_id: String(body.client_id ?? ""),
        redirect_uri: body.redirect_uri as string | undefined,
        code_verifier: body.code_verifier as string | undefined,
        resource: body.resource as string | undefined,
      });
      const out = result as unknown as Record<string, unknown>;
      return withHeaders(json({ ...out, scope: out.scope ?? "mcp" }), requestId, "no-store");
    }

    // ---- P1: Authentication --------------------------------------------------
    if (path === "/v1/auth/status" && method === "GET") {
      return withHeaders(json(await control.authStatus()), requestId);
    }

    if (path === "/v1/auth/login" && method === "POST") {
      if (!isSecureContext(request)) {
        throw new AppError("HTTPS_REQUIRED", "login requires HTTPS", 403);
      }
      const body = await readJson(request);
      const result = await control.login(
        String(body.username ?? ""),
        String(body.password ?? ""),
        {
          rememberMe: !!body.remember_me,
          ipPrefix: clientIpPrefix(request),
          userAgent: request.headers.get("User-Agent") ?? "",
          ipKey: clientIpKey(request),
        },
      );
      const secure = new URL(request.url).protocol === "https:";
      const session = { ...result.session, csrf_token: await control.csrfToken(result.token) };
      delete (session as { csrfSalt?: string }).csrfSalt;
      const res = json({ ok: true, session });
      res.headers.set("Set-Cookie", sessionCookieHeader(result.token, !!body.remember_me, secure));
      control.audit("auth.login", "user", result.session.userId, "session", result.session.id, "success");
      return withHeaders(res, requestId);
    }

    if (path === "/v1/auth/session" && method === "GET") {
      const ar = await requireSession(request, control);
      const session = { ...ar.session, csrf_token: await control.csrfToken(ar.sessionToken) };
      delete (session as { csrfSalt?: string }).csrfSalt;
      return withHeaders(json({ ok: true, session }), requestId);
    }

    if (path === "/v1/auth/csrf" && method === "GET") {
      const ar = await requireSession(request, control);
      return withHeaders(json({ ok: true, csrf_token: await control.csrfToken(ar.sessionToken) }), requestId);
    }

    if (path === "/v1/auth/logout" && method === "POST") {
      const ar = await requireSession(request, control);
      await requireCsrf(request, control, ar);
      await control.logout(ar.sessionToken);
      const res = json({ ok: true });
      res.headers.set("Set-Cookie", clearCookieHeader(new URL(request.url).protocol === "https:"));
      return withHeaders(res, requestId);
    }

    if (path === "/v1/auth/credential" && method === "POST") {
      const ar = await requireSession(request, control);
      await requireCsrf(request, control, ar);
      const body = await readJson(request);
      await control.changePassword(ar.sessionToken, String(body.current ?? ""), String(body.next ?? ""));
      control.audit("auth.credential.change", "user", ar.session.userId, "credential", ar.session.userId, "success");
      const res = json({ ok: true });
      res.headers.set("Set-Cookie", clearCookieHeader(new URL(request.url).protocol === "https:"));
      return withHeaders(res, requestId);
    }

    if (path === "/v1/auth/sessions" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json({ ok: true, items: await control.listSessions() }), requestId);
    }

    if (path === "/v1/auth/sessions/logout-others" && method === "POST") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      await control.logoutOthers(ar.sessionToken);
      return withHeaders(json({ ok: true }), requestId);
    }

    if (path.startsWith("/v1/auth/sessions/") && method === "DELETE") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      const sessionId = decodeURIComponent(path.slice("/v1/auth/sessions/".length));
      await control.revokeSession(sessionId, ar.sessionToken);
      return withHeaders(json({ ok: true }), requestId);
    }

    // Admin bootstrap: loopback (dev) OR one-time bootstrap secret (deployed).
    if (path === "/v1/admin/init" && method === "POST") {
      const bootstrap = env.NEXUS_ADMIN_BOOTSTRAP;
      const auth = request.headers.get("Authorization") ?? "";
      const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const local = isLoopback(request);
      if (!local && !(bootstrap && presented && presented === bootstrap)) {
        throw new AppError("NOT_FOUND", "not found", 404);
      }
      const body = await readJson(request);
      const result = await control.adminInit(
        String(body.username ?? ""),
        String(body.password ?? ""),
        String(body.display_name ?? ""),
      );
      return withHeaders(json({ ok: true, user_id: result.userId }), requestId);
    }

    // Admin: MCP access page (client address + token + chat-card toggle).
    if (path === "/v1/settings/mcp" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json(await control.mcpSettings()), requestId);
    }
    if (path === "/v1/settings/mcp" && method === "PUT") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      const body = await readJson(request);
      return withHeaders(json(await control.updateMcpSettings(!!body.mcp_apps_enabled)), requestId);
    }

    // Admin: MCP access token management.
    if (path === "/v1/settings/mcp-token" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json({ ok: true, token: await control.mcpToken() }), requestId);
    }
    if (path === "/v1/settings/mcp-token/reset" && method === "POST") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      const token = await control.resetMcpToken();
      control.audit("mcp.token.reset", "user", ar.session.userId, "mcp_token", "", "success");
      return withHeaders(json({ ok: true, token }), requestId);
    }

    // ---- P2: Node pairing / connection / registry ---------------------------

    // Public: pair a node with a one-time code -> device token.
    // agentdock-protocol v0.9.0: PairPath must answer 201 Created; real nodes
    // treat every other status as pairing failure.
    if (path === "/v1/nodes/pair" && method === "POST") {
      const body = await readJson(request);
      const result = await control.pair(
        String(body.code ?? ""),
        String(body.device_id ?? ""),
        String(body.name ?? ""),
      );
      return withHeaders(json({ ok: true, ...result }, 201), requestId);
    }

    // Public: node WebSocket upgrade, authenticated by device token.
    if (path === "/v1/nodes/connect" && method === "GET") {
      if (request.headers.get("Upgrade") !== "websocket") {
        throw new AppError("VALIDATION", "expected websocket upgrade", 400);
      }
      const auth = request.headers.get("Authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const identity = token ? await control.authenticateDeviceToken(token) : null;
      if (!identity || !identity.enabled) {
        throw new AppError("UNAUTHORIZED", "invalid or disabled device token", 401);
      }
      const stub = env.NODE.get(env.NODE.idFromName(identity.nodeId));
      const forwarded = new Request(request.url, {
        headers: new Headers(request.headers),
      });
      forwarded.headers.set("X-Node-Id", identity.nodeId);
      return await stub.fetch(forwarded);
    }

    // Admin: create a pairing code. The shipped UI reads `pairing.{code,expires_at}`.
    if (path === "/v1/runtime/nodes/pairing-codes" && method === "POST") {
      await requireFullSession(request, control);
      const pairing = await control.createPairingCode();
      control.audit("agentdock.pairing.create", "user", "", "pairing_code", "", "success");
      return withHeaders(json({ ok: true, pairing }), requestId);
    }

    // Admin: list / get / update / delete nodes.
    if (path === "/v1/runtime/nodes" && method === "GET") {
      await requireFullSession(request, control);
      return withHeaders(json({ ok: true, nodes: await control.listNodes() }), requestId);
    }

    const nodeMatch = /^\/v1\/runtime\/nodes\/([^/]+)$/.exec(path);
    if (nodeMatch) {
      await requireFullSession(request, control);
      const nodeId = decodeURIComponent(nodeMatch[1]);
      if (method === "GET") {
        const node = await control.getNode(nodeId);
        if (!node) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);
        return withHeaders(json({ ok: true, node }), requestId);
      }
      if (method === "PATCH") {
        await requireCsrf(request, control, await requireSession(request, control));
        const body = await readJson(request);
        const node = await control.updateNode(nodeId, { name: body.name as string | undefined, enabled: body.enabled as boolean | undefined });
        return withHeaders(json({ ok: true, node }), requestId);
      }
      if (method === "DELETE") {
        await requireCsrf(request, control, await requireSession(request, control));
        await control.deleteNode(nodeId);
        return withHeaders(json({ ok: true }), requestId);
      }
    }

    // P6: Artifact signed URLs + public download.
    if (path === "/v1/artifacts/sign" && method === "POST") {
      const { handleArtifactSign } = await import("./artifacts");
      return withHeaders(await handleArtifactSign(request, control, env.PUBLIC_URL || url.origin), requestId);
    }
    const artifactMatch = /^\/artifacts\/public\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
    if (artifactMatch && (method === "GET" || method === "HEAD")) {
      const { handleArtifactDownload } = await import("./artifacts");
      return withHeaders(await handleArtifactDownload(request, env, control,
        decodeURIComponent(artifactMatch[1]), decodeURIComponent(artifactMatch[2]), decodeURIComponent(artifactMatch[3])), requestId);
    }

    // P5: shared data plane — Recall / Workflow / private notes / lifecycle.
    // P8: AI settings + embedding status.
    if (path === "/v1/settings/ai" || path === "/v1/embeddings/status" || path === "/v1/embeddings/search") {
      const { handleAiRoute } = await import("./ai");
      const handled = await handleAiRoute(request, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    if (path.startsWith("/v1/recall") || path.startsWith("/v1/workflow-templates") ||
        path.startsWith("/v1/private-notes") || path.startsWith("/internal/recall/")) {
      const { handleRecallRoute } = await import("./recall-http");
      const handled = await handleRecallRoute(request, env, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    // Admin: runtime proxy -> node (tasks/skills/mcp/overview/diagnostics/evolve).
    if (path.startsWith("/v1/runtime/nodes/")) {
      const { handleRuntimeRoute } = await import("./runtime");
      const proxied = await handleRuntimeRoute(request, env, control, path);
      if (proxied) return withHeaders(proxied, requestId);
    }

    // ---- Phase stub probes ---------------------------------------------------
    if (path === "/__probe/node" && method === "GET") {
      const stub = env.NODE.get(env.NODE.newUniqueId());
      return withHeaders(json(await stub.ping()), requestId);
    }
    if (path === "/__probe/recall" && method === "GET") {
      const stub = env.RECALL.get(env.RECALL.idFromName("global"));
      return withHeaders(json(await stub.ping()), requestId);
    }
    if (path === "/__probe/control" && method === "GET") {
      return withHeaders(json(await control.health()), requestId);
    }

    if (path.startsWith("/v1/") || path.startsWith("/internal/") || path.startsWith("/api/")) {
      throw new AppError("NOT_FOUND", "endpoint not found", 404);
    }

    // ---- P7: Static Web UI (SPA) --------------------------------------------
    if (env.ASSETS) {
      // Static assets: public, immutable cache (hashed filenames).
      if (path.startsWith("/ui/assets/") || path === "/favicon.ico") {
        const asset = await env.ASSETS.fetch(new Request(request.url, { headers: request.headers }));
        if (asset.status !== 404) {
          const h = new Headers(asset.headers);
          if (path.startsWith("/ui/assets/")) h.set("Cache-Control", "public, max-age=31536000, immutable");
          return withHeaders(new Response(asset.body, { status: asset.status, headers: h }), requestId);
        }
      }
      // SPA fallback: serve index.html for /, /login, /ui/*, and client routes.
      if (method === "GET" && (path === "/" || path === "/login" || path === "/change-password" || path.startsWith("/ui/") || !path.includes("."))) {
        const index = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url).toString()));
        if (index.status === 200) {
          const h = new Headers(index.headers);
          h.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
          return withHeaders(new Response(index.body, { status: 200, headers: h }), requestId);
        }
      }
    }

    throw new AppError("NOT_FOUND", "not found", 404);
  } catch (err) {
    const { status, body } = errorBody(err, requestId);
    if (status >= 500) {
      // Best-effort ops breadcrumb. Never let telemetry failure mask the real error.
      try {
        const stub = env.CONTROL.get(env.CONTROL.idFromName((env as any).CONTROL_DO_NAME || "global"));
        const e = (body as { error?: { code?: string; message?: string } }).error ?? {};
        ctx.waitUntil(stub.recordError({
          requestId, method, path,
          code: e.code ?? "INTERNAL",
          status,
          message: e.message ?? "",
        }).catch(() => {}));
      } catch { /* binding unavailable */ }
    }
    return withHeaders(json(body, status), requestId);
  }
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    return body && typeof body === "object" ? body : {};
  } catch {
    throw new AppError("INVALID_JSON", "invalid JSON body", 400);
  }
}

function clientIpPrefix(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ?? "";
  if (!ip) return "";
  if (ip.includes(":")) return ip.split(":").slice(0, 4).join(":") + "::/64";
  const parts = ip.split(".");
  return parts.slice(0, 3).join(".") + ".0/24";
}

function clientIpKey(request: Request): string | undefined {
  const ip = request.headers.get("CF-Connecting-IP") ?? request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  return ip || undefined;
}

function withHeaders(res: Response, requestId: string, cacheControl?: string): Response {
  const h = new Headers(res.headers);
  h.set("X-Request-Id", requestId);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("X-Frame-Options", "DENY");
  if (!h.has("Content-Security-Policy")) {
    h.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  }
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (cacheControl) h.set("Cache-Control", cacheControl);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}
