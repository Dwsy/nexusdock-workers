import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { NodeRecord, RuntimePlugin } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function PluginsPage({ node }: { node: NodeRecord | null }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [plugins, setPlugins] = useState<RuntimePlugin[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<RuntimePlugin | null>(null);
  const [detail, setDetail] = useState<RuntimePlugin | null>(null);

  const load = useCallback(async () => {
    if (!node || !node.online) {
      setPlugins([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ plugins?: RuntimePlugin[]; items?: RuntimePlugin[] }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/plugins`,
      );
      setPlugins(res.plugins ?? res.items ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [node]);

  useEffect(() => {
    setSelected(null);
    setDetail(null);
    void load();
  }, [load]);

  const openPlugin = async (plugin: RuntimePlugin) => {
    setSelected(plugin);
    setDetail(plugin);
    if (!node) return;
    try {
      const res = await apiRequest<{ plugin?: RuntimePlugin } & RuntimePlugin>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/plugins/${encodeURIComponent(plugin.name)}`,
      );
      setDetail(res.plugin ?? res);
    } catch {
      // keep list summary
    }
  };

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter((p) => p.name.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q));
  }, [plugins, filter]);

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
              placeholder={t("plugins.searchPlaceholder")}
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
          <EmptyState title={t("plugins.empty")} />
        ) : (
          <ul className="nx-master-list">
            {filtered.map((plugin) => (
              <li key={plugin.name}>
                <button
                  type="button"
                  className={`nx-list-row ${selected?.name === plugin.name ? "is-selected" : ""}`}
                  onClick={() => void openPlugin(plugin)}
                >
                  <div className="nx-list-row-top">
                    <span className="nx-list-row-title">{plugin.name}</span>
                    <StatusBadge
                      status={plugin.enabled === false ? "disabled" : "enabled"}
                      label={plugin.enabled === false ? t("common.disabled") : t("common.enabled")}
                    />
                  </div>
                  <div className="nx-list-row-sub nx-mono">
                    {t("plugins.skillCount")}: {plugin.skill_count ?? plugin.skills?.length ?? 0} · {t("plugins.mcpCount")}: {plugin.mcp_count ?? plugin.mcp_servers?.length ?? 0}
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
              <StatusBadge
                status={detail.enabled === false ? "disabled" : "enabled"}
                label={detail.enabled === false ? t("common.disabled") : t("common.enabled")}
              />
            </div>

            <dl className="nx-kv" style={{ marginBottom: 14 }}>
              <div><dt>{t("plugins.version")}</dt><dd className="nx-mono">{detail.version || t("common.unknown")}</dd></div>
              <div><dt>{t("plugins.format")}</dt><dd className="nx-mono">{detail.source_format || t("common.unknown")}</dd></div>
              <div><dt>{t("plugins.skillCount")}</dt><dd className="nx-mono">{detail.skill_count ?? detail.skills?.length ?? 0}</dd></div>
              <div><dt>{t("plugins.mcpCount")}</dt><dd className="nx-mono">{detail.mcp_count ?? detail.mcp_servers?.length ?? 0}</dd></div>
            </dl>

            <pre className="nx-pre">{JSON.stringify(detail, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
