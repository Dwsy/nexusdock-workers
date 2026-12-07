import { useCallback, useEffect, useState } from "react";
import { apiRequest, setCsrfToken, setUnauthorizedHandler } from "./api/client";
import type { NodeRecord, SessionInfo } from "./api/types";
import { currentReturnTo, DEFAULT_RETURN_TO } from "./auth-return";
import { Shell, type RouteKey } from "./components/Shell";
import { LoadingState } from "./components/StateViews";
import { ChangePasswordPage } from "./pages/ChangePasswordPage";
import { DiagnosticsPage } from "./pages/DiagnosticsPage";
import { EvolutionPage } from "./pages/EvolutionPage";
import { LoginPage } from "./pages/LoginPage";
import { McpPage } from "./pages/McpPage";
import { OverviewPage } from "./pages/OverviewPage";
import { PluginsPage } from "./pages/PluginsPage";
import { RecallPage } from "./pages/RecallPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SkillsPage } from "./pages/SkillsPage";
import { TasksPage } from "./pages/TasksPage";
import { ToolsPage } from "./pages/ToolsPage";
import { WorkflowPage } from "./pages/WorkflowPage";

const VALID_ROUTES = new Set<RouteKey>([
  "overview",
  "recall",
  "workflow",
  "tasks",
  "skills",
  "plugins",
  "mcp",
  "diagnostics",
  "evolution",
  "tools",
  "settings",
]);

function parseRoute(pathname: string): RouteKey | "login" | "change-password" {
  const seg = pathname.replace(/^\/+|\/+$/g, "").split("/")[0] || "overview";
  if (seg === "login") return "login";
  if (seg === "change-password") return "change-password";
  if (VALID_ROUTES.has(seg as RouteKey)) return seg as RouteKey;
  return "overview";
}

export function App() {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [booting, setBooting] = useState(true);
  const [pathState, setPathState] = useState(() => parseRoute(window.location.pathname));
  const [nodes, setNodes] = useState<NodeRecord[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");

  const navigate = useCallback((next: RouteKey | "login" | "change-password") => {
    const targetPath = next === "overview" ? "/" : `/${next}`;
    if (window.location.pathname !== targetPath) {
      window.history.pushState(null, "", targetPath);
    }
    setPathState(next);
  }, []);

  useEffect(() => {
    const onPop = () => setPathState(parseRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setSession(null);
      navigate("login");
    });
    return () => setUnauthorizedHandler(null);
  }, [navigate]);

  const loadNodes = useCallback(async () => {
    try {
      const res = await apiRequest<{ nodes?: NodeRecord[] }>("/v1/runtime/nodes");
      const list = res.nodes ?? [];
      setNodes(list);
      setSelectedNodeId((prev) => {
        if (prev && list.some((n) => n.id === prev)) return prev;
        const firstOnline = list.find((n) => !!n.online);
        return firstOnline?.id ?? list[0]?.id ?? "";
      });
    } catch {
      // handled by caller or unauthorized handler
    }
  }, []);

  useEffect(() => {
    let active = true;
    apiRequest<{ ok: boolean; session: SessionInfo }>("/v1/auth/session", {
      skipUnauthorizedRedirect: true,
    })
      .then((res) => {
        if (!active) return;
        const csrf = res.session?.csrf_token || res.session?.csrfToken || null;
        setCsrfToken(csrf);
        setSession(res.session);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
      })
      .finally(() => {
        if (active) setBooting(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (session && !(session.mustChangePassword || session.must_change_password)) {
      void loadNodes();
    }
  }, [session, loadNodes]);

  // The worker lands every consent flow on /login?return_to=…, even when the
  // browser is already signed in. Without this the SPA would just render the
  // console at /login and the grant would never be offered.
  useEffect(() => {
    if (booting || !session || session.mustChangePassword || session.must_change_password) return;
    if (pathState !== "login") return;
    const pending = currentReturnTo();
    if (pending !== DEFAULT_RETURN_TO) window.location.replace(pending);
  }, [booting, session, pathState]);

  const handleLogout = async () => {
    try {
      await apiRequest("/v1/auth/logout", { method: "POST" });
    } catch {
      // clear local session regardless
    } finally {
      setCsrfToken(null);
      setSession(null);
      setNodes([]);
      navigate("login");
    }
  };

  if (booting) {
    return (
      <div className="nx-auth-wrap">
        <LoadingState />
      </div>
    );
  }

  if (!session) {
    const returnTo = currentReturnTo();
    return (
      <LoginPage
        onLoggedIn={(nextSession) => {
          setSession(nextSession);
          if (nextSession.mustChangePassword || nextSession.must_change_password) {
            // Keep the pending destination on the URL so the forced password
            // change can hand the browser back to it.
            if (returnTo !== DEFAULT_RETURN_TO) {
              window.location.assign(`/change-password?return_to=${encodeURIComponent(returnTo)}`);
              return;
            }
            navigate("change-password");
            return;
          }
          // `return_to` is a full same-origin path (an OAuth consent URL, for
          // one) that the client router cannot represent — hand it back to the
          // browser instead of collapsing it into a route key.
          if (returnTo !== DEFAULT_RETURN_TO) {
            window.location.assign(returnTo);
            return;
          }
          navigate("overview");
        }}
      />
    );
  }

  const mustChange = !!(session.mustChangePassword || session.must_change_password);
  if (mustChange || pathState === "change-password") {
    return (
      <ChangePasswordPage
        forced={mustChange}
        onCancel={mustChange ? undefined : () => navigate("settings")}
        onSuccess={(returnTo) => {
          setSession(null);
          // Finish the flow the session was interrupted for instead of
          // dropping the browser on a bare login screen.
          if (returnTo !== DEFAULT_RETURN_TO) {
            window.location.assign(returnTo);
            return;
          }
          navigate("login");
        }}
      />
    );
  }

  const activeRoute: RouteKey = VALID_ROUTES.has(pathState as RouteKey)
    ? (pathState as RouteKey)
    : "overview";
  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? null;

  return (
    <Shell
      route={activeRoute}
      onNavigate={(next) => navigate(next)}
      session={session}
      nodes={nodes}
      selectedNodeId={selectedNodeId}
      onSelectNode={setSelectedNodeId}
      onLogout={() => void handleLogout()}
      onChangePassword={() => navigate("change-password")}
    >
      {activeRoute === "overview" && <OverviewPage nodes={nodes} selectedNodeId={selectedNodeId} />}
      {activeRoute === "recall" && <RecallPage />}
      {activeRoute === "workflow" && <WorkflowPage />}
      {activeRoute === "tasks" && <TasksPage node={selectedNode} />}
      {activeRoute === "skills" && <SkillsPage node={selectedNode} />}
      {activeRoute === "plugins" && <PluginsPage node={selectedNode} />}
      {activeRoute === "mcp" && <McpPage node={selectedNode} />}
      {activeRoute === "diagnostics" && <DiagnosticsPage node={selectedNode} />}
      {activeRoute === "evolution" && <EvolutionPage />}
      {activeRoute === "tools" && <ToolsPage />}
      {activeRoute === "settings" && (
        <SettingsPage
          session={session}
          nodes={nodes}
          onNodesChanged={loadNodes}
          onChangePassword={() => navigate("change-password")}
        />
      )}
    </Shell>
  );
}
