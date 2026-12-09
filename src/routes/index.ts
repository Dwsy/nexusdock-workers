import { json, errorBody, AppError } from "../lib/errors";
import { newID } from "../lib/util";
import { nexusIdentityHeaders } from "../lib/protocol";
import type { Env, ControlDO, NodeRecord } from "../do/ControlDO";
import {
  requireSession,
  requireFullSession,
  requireCsrf,
  isSecureContext,
  isLoopback,
  sessionCookieHeader,
  clearCookieHeader,
} from "./auth";
import { handleMcpHttp } from "./mcp-http";
import { handleMcpOAuthCallback } from "./oauth-callback";
import { handleOAuthRoute } from "./oauth";
import { handleArtifactSign, handleArtifactDownload } from "./artifacts";
import { handleAiRoute } from "./ai";
import { handleEvolutionRoute } from "./evolution";
import { handleRecallRoute } from "./recall-http";
import { handleRuntimeRoute } from "./runtime";
import { handleToolsRoute, TOOLS_PATH } from "./tools";
import { handleNodeSettingsRoute, NODE_SETTINGS_PATH } from "./node-settings";
import { ICON_ASSET_PATHS } from "../lib/icons";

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
      return withHeaders(await handleMcpHttp(request, env, control, requestId), requestId);
    }
    if (path === "/mcp/manual" || path === "/mcp/manual/") {
      return withHeaders(await handleMcpHttp(request, env, control, requestId, { manual: true }), requestId);
    }
    const manualNodeMatch = /^\/mcp\/manual\/nodes\/([^/]+)\/?$/.exec(path);
    if (manualNodeMatch) {
      const pinnedNodeId = decodeURIComponent(manualNodeMatch[1]);
      return withHeaders(await handleMcpHttp(request, env, control, requestId, { manual: true, pinnedNodeId }), requestId);
    }
    // Remote MCP OAuth browser callback: forward the one-shot code/state to the node.
    if (path.startsWith("/oauth/mcp/nodes/") && path.endsWith("/callback") && method === "GET") {
      return withHeaders(await handleMcpOAuthCallback(request, env, control, requestId), requestId);
    }
    // ---- P4 OAuth 2.0 for MCP: discovery, DCR, authorize, token --------------
    if (path.startsWith("/.well-known/") || path === "/register"
      || path === "/oauth/authorize" || path === "/oauth/token") {
      const handled = await handleOAuthRoute(request, env, control, path);
      if (handled) return withHeaders(handled, requestId);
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
      const res = json({ ok: true, session: result.session });
      res.headers.set("Set-Cookie", sessionCookieHeader(result.token, !!body.remember_me, secure));
      control.audit("auth.login", "user", result.session.userId, "session", result.session.id, "success");
      return withHeaders(res, requestId);
    }

    if (path === "/v1/auth/session" && method === "GET") {
      const ar = await requireSession(request, control);
      const { csrfSalt: _salt, csrfToken, ...rest } = ar.session;
      return withHeaders(json({ ok: true, session: { ...rest, csrf_token: csrfToken } }), requestId);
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

    // Admin 密码重置：与 admin/init 同样的 bootstrap 鉴权（loopback 或一次性 secret）。
    if (path === "/v1/admin/reset-password" && method === "POST") {
      const bootstrap = env.NEXUS_ADMIN_BOOTSTRAP;
      const auth = request.headers.get("Authorization") ?? "";
      const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const local = isLoopback(request);
      if (!local && !(bootstrap && presented && presented === bootstrap)) {
        throw new AppError("NOT_FOUND", "not found", 404);
      }
      const body = await readJson(request);
      const result = await control.resetAdminPassword(
        String(body.username ?? ""),
        String(body.password ?? ""),
      );
      control.audit("auth.admin.reset_password", "system", "", "user", result.userId, "success");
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

    // Admin: MCP tool policy — which tools the /mcp endpoint exposes.
    if (path === TOOLS_PATH) {
      const handled = await handleToolsRoute(request, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    // Admin: default node — where node tools go when the client omits node_id.
    if (path === NODE_SETTINGS_PATH) {
      const handled = await handleNodeSettingsRoute(request, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    if (path === "/v1/settings/mcp/oauth-grants" && method === "GET") {
      const ar = await requireFullSession(request, control);
      const items = await control.listOAuthGrants(ar.session.userId);
      return withHeaders(json({ ok: true, items }), requestId, "no-store");
    }
    const oauthGrantMatch = /^\/v1\/settings\/mcp\/oauth-grants\/([^/]+)$/.exec(path);
    if (oauthGrantMatch && (method === "PATCH" || method === "DELETE")) {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      const grantId = oauthGrantMatch[1];
      if (method === "PATCH") {
        const body = await readJson(request);
        await control.setOAuthGrantLabel(ar.session.userId, grantId, body.label);
      } else {
        await control.revokeOAuthGrant(ar.session.userId, grantId);
      }
      return withHeaders(json({ ok: true }), requestId, "no-store");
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
      const { public_id, ...node } = result.node;
      return withHeaders(json({ ok: true, ...result, node: { ...node, id: public_id } }, 201), requestId);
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
      return withHeaders(json({ ok: true, nodes: (await control.listNodes()).map(publicNode) }), requestId);
    }

    const nodeMatch = /^\/v1\/runtime\/nodes\/([^/]+)$/.exec(path);
    if (nodeMatch) {
      const ar = await requireFullSession(request, control);
      const nodeId = decodeURIComponent(nodeMatch[1]);
      if (method === "GET") {
        const node = await control.getNode(nodeId);
        if (!node) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);
        return withHeaders(json({ ok: true, node: publicNode(node) }), requestId);
      }
      if (method === "PATCH") {
        await requireCsrf(request, control, ar);
        const body = await readJson(request);
        const node = await control.updateNode(nodeId, { name: body.name as string | undefined, enabled: body.enabled as boolean | undefined });
        return withHeaders(json({ ok: true, node: publicNode(node) }), requestId);
      }
      if (method === "DELETE") {
        await requireCsrf(request, control, ar);
        await control.deleteNode(nodeId);
        return withHeaders(json({ ok: true }), requestId);
      }
    }

    // P6: Artifact signed URLs + public download.
    if (path === "/v1/artifacts/sign" && method === "POST") {
      return withHeaders(await handleArtifactSign(request, control, env.PUBLIC_URL || url.origin), requestId);
    }
    const artifactMatch = /^\/artifacts\/public\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
    if (artifactMatch && (method === "GET" || method === "HEAD")) {
      return withHeaders(await handleArtifactDownload(request, env, control,
        decodeURIComponent(artifactMatch[1]), decodeURIComponent(artifactMatch[2]), decodeURIComponent(artifactMatch[3])), requestId);
    }

    // P5: shared data plane — Recall / Workflow / private notes / lifecycle.
    // P8: AI settings + embedding status.
    if (path === "/v1/settings/ai" || path === "/v1/settings/ai/test/embedding" || path === "/v1/settings/ai/test/stage3"
      || path === "/v1/embeddings/status" || path === "/v1/embeddings/search" || path === "/v1/embeddings/reindex") {
      const handled = await handleAiRoute(request, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    // Admin: evolution lifecycle browser (read-only record list/detail).
    if (path.startsWith("/v1/evolution/lifecycle")) {
      const handled = await handleEvolutionRoute(request, env, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    if (path.startsWith("/v1/recall") || path.startsWith("/v1/workflow-templates") ||
        path.startsWith("/v1/private-notes") || path.startsWith("/internal/recall/")) {
      const handled = await handleRecallRoute(request, env, control, path);
      if (handled) return withHeaders(handled, requestId);
    }

    // Admin: runtime proxy -> node (tasks/skills/mcp/overview/diagnostics/evolve).
    if (path.startsWith("/v1/runtime/nodes/")) {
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
      // Only fingerprinted assets use immutable caching.
      const bundledAsset = path.startsWith("/ui/assets/");
      const uiFile = path.startsWith("/ui/") && path.includes(".");
      // 图标：客户端（MCP `serverInfo.icons`、favicon 抓取）会直接请求这些路径。
      const iconAsset = ICON_ASSET_PATHS.includes(path);
      if (bundledAsset || uiFile || iconAsset) {
        const asset = await env.ASSETS.fetch(new Request(request.url, { headers: request.headers }));
        if (asset.status !== 404) {
          const h = new Headers(asset.headers);
          if (bundledAsset) h.set("Cache-Control", "public, max-age=31536000, immutable");
          else if (uiFile) h.set("Cache-Control", "no-cache");
          else if (iconAsset) {
            h.set("Cache-Control", "public, max-age=86400");
            // 图标是给第三方宿主页用的（MCP 客户端跨源取 MCP 服务器头像），
            // 必须允许跨源加载与跨源读取，否则 CORP/CORS 会再挡一道。
            h.set("Cross-Origin-Resource-Policy", "cross-origin");
            h.set("Access-Control-Allow-Origin", "*");
          }
          return withHeaders(new Response(asset.body, { status: asset.status, headers: h }), requestId);
        }
      }
      // SPA fallback: serve index.html for /, /login, /ui/*, and client routes.
      // HEAD 也要应答（爬虫、链接预览会先 HEAD 探活），但不带 body。
      if ((method === "GET" || method === "HEAD") && (path === "/" || path === "/login" || path === "/change-password" || path.startsWith("/ui/") || !path.includes("."))) {
        const index = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url).toString()));
        if (index.status === 200) {
          const h = new Headers(index.headers);
          h.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
          const body = method === "HEAD" ? null : index.body;
          return withHeaders(new Response(body, { status: 200, headers: h }), requestId);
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

function applySecurityHeaders(h: Headers, requestId: string, cacheControl?: string): void {
  h.set("X-Request-Id", requestId);
  h.set("X-Content-Type-Options", "nosniff");
  // Explicit route policies (e.g. the OAuth consent form) must survive.
  if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "no-referrer");
  h.set("X-Frame-Options", "DENY");
  if (!h.has("Content-Security-Policy")) {
    h.set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
  }
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  // 图标类资源会显式改成 cross-origin（见静态资源分支），别覆盖掉。
  if (!h.has("Cross-Origin-Resource-Policy")) h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  for (const [k, v] of Object.entries(nexusIdentityHeaders())) {
    h.set(k, v);
  }
  if (cacheControl) h.set("Cache-Control", cacheControl);
}

function withHeaders(res: Response, requestId: string, cacheControl?: string): Response {
  try {
    applySecurityHeaders(res.headers, requestId, cacheControl);
    return res;
  } catch {
    const h = new Headers(res.headers);
    applySecurityHeaders(h, requestId, cacheControl);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
}

function publicNode({ public_id, ...node }: NodeRecord): Record<string, unknown> {
  return { ...node, id: public_id };
}
