import { useEffect, useState } from "react";
import {
  Activity,
  BookOpen,
  Cpu,
  GitBranch,
  KeyRound,
  Languages,
  LayoutDashboard,
  ListTodo,
  LogOut,
  Menu,
  Moon,
  Package,
  Plug,
  Settings,
  Sparkles,
  Sun,
  Wrench,
  X,
} from "lucide-react";
import type { NodeRecord, SessionInfo } from "../api/types";
import { useI18n, type MessageKey } from "../i18n";

export type RouteKey =
  | "overview"
  | "recall"
  | "workflow"
  | "tasks"
  | "skills"
  | "plugins"
  | "mcp"
  | "diagnostics"
  | "evolution"
  | "tools"
  | "settings";

interface NavItem {
  key: RouteKey;
  labelKey: MessageKey;
  icon: React.ComponentType<{ size?: number }>;
}

const NAV_GROUPS: Array<{ groupKey: MessageKey; items: NavItem[] }> = [
  {
    groupKey: "nav.group.workspace",
    items: [
      { key: "overview", labelKey: "nav.overview", icon: LayoutDashboard },
      { key: "recall", labelKey: "nav.recall", icon: BookOpen },
      { key: "workflow", labelKey: "nav.workflow", icon: GitBranch },
    ],
  },
  {
    groupKey: "nav.group.runtime",
    items: [
      { key: "tasks", labelKey: "nav.tasks", icon: ListTodo },
      { key: "skills", labelKey: "nav.skills", icon: Wrench },
      { key: "plugins", labelKey: "nav.plugins", icon: Package },
      { key: "mcp", labelKey: "nav.mcp", icon: Plug },
      { key: "diagnostics", labelKey: "nav.diagnostics", icon: Activity },
    ],
  },
  {
    groupKey: "nav.group.system",
    items: [
      { key: "tools", labelKey: "nav.tools", icon: Plug },
      { key: "evolution", labelKey: "nav.evolution", icon: Sparkles },
      { key: "settings", labelKey: "nav.settings", icon: Settings },
    ],
  },
];

const RUNTIME_ROUTES = new Set<RouteKey>(["tasks", "skills", "plugins", "mcp", "diagnostics"]);

type ThemeMode = "system" | "light" | "dark";

function readInitialTheme(): ThemeMode {
  try {
    const v = localStorage.getItem("nexusdock.theme");
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // ignore
  }
  return "system";
}

export function Shell({
  route,
  onNavigate,
  session,
  nodes,
  selectedNodeId,
  onSelectNode,
  onLogout,
  onChangePassword,
  children,
}: {
  route: RouteKey;
  onNavigate: (next: RouteKey) => void;
  session: SessionInfo;
  nodes: NodeRecord[];
  selectedNodeId: string;
  onSelectNode: (id: string) => void;
  onLogout: () => void;
  onChangePassword: () => void;
  children: React.ReactNode;
}) {
  const { t, toggleLocale } = useI18n();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("nexusdock.theme", theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const cycleTheme = () => {
    setTheme((prev) => (prev === "system" ? "light" : prev === "light" ? "dark" : "system"));
  };

  const currentNav = NAV_GROUPS.flatMap((g) => g.items).find((i) => i.key === route);
  const pageTitle = currentNav ? t(currentNav.labelKey) : t("app.name");

  return (
    <div className="nx-shell">
      <div
        className={`nx-drawer-backdrop ${drawerOpen ? "is-open" : ""}`}
        onClick={() => setDrawerOpen(false)}
        aria-hidden="true"
      />
      <aside className={`nx-sidebar ${drawerOpen ? "is-open" : ""}`} aria-label="Primary navigation">
        <div className="nx-brand">
          <span className="nx-brand-mark" aria-hidden="true">N</span>
          <div>
            <div className="nx-brand-name">{t("app.name")}</div>
            <div className="nx-brand-edition">{t("app.edition")}</div>
          </div>
          <button
            type="button"
            className="nx-btn is-ghost is-icon nx-mobile-only"
            style={{ marginLeft: "auto" }}
            onClick={() => setDrawerOpen(false)}
            aria-label={t("common.close")}
          >
            <X size={16} />
          </button>
        </div>

        <nav>
          {NAV_GROUPS.map((group) => (
            <div key={group.groupKey} className="nx-nav-group">
              <div className="nx-nav-group-label">{t(group.groupKey)}</div>
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = route === item.key;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`nx-nav-item ${active ? "is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      onNavigate(item.key);
                      setDrawerOpen(false);
                    }}
                  >
                    <Icon size={15} />
                    <span>{t(item.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        <div className="nx-sidebar-footer">
          <div className="nx-muted" style={{ padding: "4px 10px", fontSize: 12 }}>
            {session.displayName || session.display_name || session.username}
          </div>
          <button type="button" className="nx-nav-item" onClick={() => { setDrawerOpen(false); onChangePassword(); }}>
            <KeyRound size={15} />
            <span>{t("nav.changePassword")}</span>
          </button>
          <button type="button" className="nx-nav-item" onClick={onLogout}>
            <LogOut size={15} />
            <span>{t("nav.logout")}</span>
          </button>
        </div>
      </aside>

      <div className="nx-main-col">
        <header className="nx-topbar">
          <div className="nx-topbar-left">
            <button
              type="button"
              className="nx-btn is-ghost is-icon nx-mobile-only"
              onClick={() => setDrawerOpen(true)}
              aria-label="Menu"
            >
              <Menu size={18} />
            </button>
            <h1 className="nx-page-title">{pageTitle}</h1>
          </div>

          <div className="nx-topbar-right">
            {(RUNTIME_ROUTES.has(route) || route === "overview") && nodes.length > 0 && (
              <div className="nx-node-picker">
                <Cpu size={14} aria-hidden="true" />
                <select
                  className="nx-select"
                  aria-label={t("common.selectNode")}
                  value={selectedNodeId}
                  onChange={(e) => onSelectNode(e.target.value)}
                >
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name || n.id} ({n.online ? t("common.online") : t("common.offline")})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <button
              type="button"
              className="nx-btn is-sm is-ghost"
              onClick={toggleLocale}
              title={t("common.lang.label")}
            >
              <Languages size={14} />
              <span>{t("common.lang.toggle")}</span>
            </button>

            <button
              type="button"
              className="nx-btn is-sm is-ghost"
              onClick={cycleTheme}
              title={t(`common.theme.${theme}` as MessageKey)}
              aria-label={t(`common.theme.${theme}` as MessageKey)}
            >
              {theme === "dark" ? <Moon size={14} /> : <Sun size={14} />}
            </button>
          </div>
        </header>

        <main className="nx-content">{children}</main>
      </div>
    </div>
  );
}
