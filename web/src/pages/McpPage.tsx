import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, KeyRound, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { NodeRecord, RuntimeMcpServer } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function McpPage({ node }: { node: NodeRecord | null }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [servers, setServers] = useState<RuntimeMcpServer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<RuntimeMcpServer | null>(null);
  const [detail, setDetail] = useState<RuntimeMcpServer | null>(null);
  const [envKeys, setEnvKeys] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const load = useCallback(async () => {
    if (!node || !node.online) {
      setServers([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ servers?: RuntimeMcpServer[]; items?: RuntimeMcpServer[] }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/mcp`,
      );
      setServers(res.servers ?? res.items ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [node]);

  useEffect(() => {
    setSelected(null);
    setDetail(null);
    setEnvKeys([]);
    void load();
  }, [load]);

  const openServer = async (srv: RuntimeMcpServer) => {
    setSelected(srv);
    setDetail(srv);
    setEnvKeys([]);
    setNotice(null);
    setActionError(null);
    if (!node) return;
    const base = `/v1/runtime/nodes/${encodeURIComponent(node.id)}/mcp/${encodeURIComponent(srv.name)}`;
    const [dRes, eRes] = await Promise.allSettled([
      apiRequest<{ server?: RuntimeMcpServer } & RuntimeMcpServer>(base),
      apiRequest<{ keys?: string[]; env?: Record<string, unknown> }>(`${base}/environment`),
    ]);
    if (dRes.status === "fulfilled") {
      setDetail(dRes.value.server ?? dRes.value);
    }
    if (eRes.status === "fulfilled") {
      const keys = Array.isArray(eRes.value.keys)
        ? eRes.value.keys
        : eRes.value.env
          ? Object.keys(eRes.value.env)
          : [];
      setEnvKeys(keys);
    }
  };

  const handleAuthorize = async () => {
    if (!node || !detail) return;
    setActionError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ authorize_url?: string; url?: string }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/mcp/${encodeURIComponent(detail.name)}/authorize`,
        { method: "POST", body: {} },
      );
      const authUrl = res.authorize_url || res.url;
      if (authUrl) window.open(authUrl, "_blank", "noopener,noreferrer");
      setNotice(t("mcp.authTriggered"));
    } catch (err) {
      setActionError(err);
    }
  };

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.plugin_name ?? "").toLowerCase().includes(q) ||
        (s.source_type ?? "").toLowerCase().includes(q),
    );
  }, [servers, filter]);

  if (!node) return <EmptyState title={t("common.noNodes")} />;
  if (!node.online) return <div className="nx-alert is-warning">{t("common.nodeOfflineHint")}</div>;

  return (
    <div className={`nx-split ${selected ? "has-selection" : ""}`}>
      <div className="nx-master">
        <div className="nx-master-head">
          <div className="nx-row">
            <input
              className="nx-input"
              style={{ flex: 1 }}
              type="search"
              placeholder={t("mcp.searchPlaceholder")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button type="button" className="nx-btn is-sm is-icon" onClick={() => void load()} aria-label={t("common.refresh")}>
              <RefreshCw size={13} />
            </button>
          </div>
        </div>

        {loading ? (
          <LoadingState />
        ) : error != null ? (
          <div style={{ padding: 12 }}><ErrorBanner error={error} onRetry={() => void load()} /></div>
        ) : filtered.length === 0 ? (
          <EmptyState title={t("mcp.empty")} />
        ) : (
          <ul className="nx-master-list">
            {filtered.map((srv) => (
              <li key={srv.name}>
                <button
                  type="button"
                  className={`nx-list-row ${selected?.name === srv.name ? "is-selected" : ""}`}
                  onClick={() => void openServer(srv)}
                >
                  <div className="nx-list-row-top">
                    <span className="nx-list-row-title">{srv.name}</span>
                    <StatusBadge
                      status={srv.enabled === false ? "disabled" : srv.status || "enabled"}
                      label={srv.enabled === false ? t("common.disabled") : (srv.status || t("common.enabled"))}
                    />
                  </div>
                  <div className="nx-list-row-sub nx-mono">
                    {srv.transport || "mcp"}
                    {srv.plugin_name ? ` · plugin:${srv.plugin_name}` : ""}
                    {srv.source_type ? ` · ${srv.source_type}` : ""}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="nx-detail">
        {!detail ? (
          <EmptyState title={t("common.selectItem")} />
        ) : (
          <div>
            <div className="nx-detail-head">
              <div>
                <button
                  type="button"
                  className="nx-btn is-sm is-ghost nx-mobile-only"
                  style={{ marginBottom: 6 }}
                  onClick={() => { setSelected(null); setDetail(null); }}
                >
                  <ArrowLeft size={14} />
                  {t("common.back")}
                </button>
                <h2 className="nx-detail-title">{detail.name}</h2>
                {detail.description && <p className="nx-muted" style={{ margin: "4px 0 0" }}>{detail.description}</p>}
              </div>
              {detail.transport === "streamable_http" && (
                <button type="button" className="nx-btn is-sm is-primary" onClick={() => void handleAuthorize()}>
                  <KeyRound size={13} />
                  {t("mcp.authorize")}
                </button>
              )}
            </div>

            {notice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{notice}</div>}
            {actionError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={actionError} /></div>}

            <dl className="nx-kv" style={{ marginBottom: 14 }}>
              <div><dt>{t("mcp.transport")}</dt><dd className="nx-mono">{detail.transport || t("common.unknown")}</dd></div>
              <div><dt>{t("mcp.endpoint")}</dt><dd className="nx-mono">{detail.url || detail.command || t("common.unknown")}</dd></div>
              <div><dt>{t("mcp.source")}</dt><dd className="nx-mono">{detail.source_type || t("common.unknown")}</dd></div>
              <div><dt>{t("mcp.plugin")}</dt><dd className="nx-mono">{detail.plugin_name || t("common.unknown")}</dd></div>
              <div><dt>{t("mcp.tools")}</dt><dd className="nx-mono">{detail.tool_count ?? t("common.unknown")}</dd></div>
            </dl>

            <div style={{ marginBottom: 14 }}>
              <div className="nx-field-label" style={{ marginBottom: 6 }}>{t("mcp.envTitle")}</div>
              {envKeys.length === 0 ? (
                <div className="nx-muted">{t("mcp.envEmpty")}</div>
              ) : (
                <div className="nx-row">
                  {envKeys.map((k) => <StatusBadge key={k} label={k} />)}
                </div>
              )}
            </div>

            <div className="nx-field-label" style={{ marginBottom: 6 }}>{t("mcp.rawConfig")}</div>
            <pre className="nx-pre">{JSON.stringify(detail, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
