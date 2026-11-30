import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { NodeRecord, OpsReport, SystemStatus, UsageReport } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

interface OverviewData {
  status: SystemStatus | null;
  ops: OpsReport | null;
  usage: UsageReport | null;
  recallCount: number;
  cardCount: number;
  workflowCount: number;
  evolutionCount: number;
}

interface NodeOverview {
  tasks?: unknown[];
  skills?: unknown[];
  plugins?: unknown[];
  mcp_servers?: unknown[];
  mcp?: unknown[];
  counts?: { tasks?: number; skills?: number; plugins?: number; mcp?: number };
  [key: string]: unknown;
}

export function OverviewPage({
  nodes,
  selectedNodeId,
}: {
  nodes: NodeRecord[];
  selectedNodeId: string;
}) {
  const { t, formatTime } = useI18n();
  const [data, setData] = useState<OverviewData | null>(null);
  const [nodeOverview, setNodeOverview] = useState<NodeOverview | null>(null);
  const [nodeError, setNodeError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [status, ops, usage, recall, cards, wf, evo] = await Promise.allSettled([
        apiRequest<SystemStatus>("/v1/system/status"),
        apiRequest<OpsReport>("/v1/system/ops"),
        apiRequest<UsageReport>("/v1/system/usage"),
        apiRequest<{ entries?: unknown[] }>("/v1/recall?max_entries=200"),
        apiRequest<{ cards?: unknown[] }>("/v1/recall/cards"),
        apiRequest<{ templates?: unknown[] }>("/v1/workflow-templates?status=active"),
        apiRequest<{ count?: number; records?: unknown[] }>("/v1/evolution/lifecycle"),
      ]);
      if (status.status === "rejected") throw status.reason;
      setData({
        status: status.value,
        ops: ops.status === "fulfilled" ? ops.value : null,
        usage: usage.status === "fulfilled" ? usage.value : null,
        recallCount: recall.status === "fulfilled" ? (recall.value.entries?.length ?? 0) : 0,
        cardCount: cards.status === "fulfilled" ? (cards.value.cards?.length ?? 0) : 0,
        workflowCount: wf.status === "fulfilled" ? (wf.value.templates?.length ?? 0) : 0,
        evolutionCount: evo.status === "fulfilled" ? (evo.value.count ?? evo.value.records?.length ?? 0) : 0,
      });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!selectedNodeId) {
      setNodeOverview(null);
      setNodeError(null);
      return;
    }
    const node = nodes.find((n) => n.id === selectedNodeId);
    if (!node || !node.online) {
      setNodeOverview(null);
      setNodeError(null);
      return;
    }
    let active = true;
    setNodeError(null);
    apiRequest<NodeOverview>(`/v1/runtime/nodes/${encodeURIComponent(selectedNodeId)}/overview`)
      .then((res) => {
        if (active) setNodeOverview(res);
      })
      .catch((err) => {
        if (active) {
          setNodeOverview(null);
          setNodeError(err);
        }
      });
    return () => { active = false; };
  }, [nodes, selectedNodeId]);

  if (loading && !data) return <LoadingState />;
  if (error && !data) return <ErrorBanner error={error} onRetry={() => void load()} />;

  const onlineCount = nodes.filter((n) => !!n.online).length;
  const selectedNode = nodes.find((n) => n.id === selectedNodeId);
  const recentErrors = data?.ops?.recent_errors ?? [];

  const runtimeCounts = nodeOverview
    ? {
        tasks: nodeOverview.counts?.tasks ?? (Array.isArray(nodeOverview.tasks) ? nodeOverview.tasks.length : 0),
        skills: nodeOverview.counts?.skills ?? (Array.isArray(nodeOverview.skills) ? nodeOverview.skills.length : 0),
        plugins: nodeOverview.counts?.plugins ?? (Array.isArray(nodeOverview.plugins) ? nodeOverview.plugins.length : 0),
        mcp: nodeOverview.counts?.mcp ?? (Array.isArray(nodeOverview.mcp_servers) ? nodeOverview.mcp_servers.length : Array.isArray(nodeOverview.mcp) ? nodeOverview.mcp.length : 0),
      }
    : null;

  return (
    <div>
      <div className="nx-row-between" style={{ marginBottom: 14 }}>
        <div className="nx-row">
          <StatusBadge
            status={data?.status?.ok ? "healthy" : "error"}
            label={data?.status?.ok ? t("overview.healthy") : t("overview.degraded")}
          />
          {data?.status?.version && (
            <span className="nx-mono nx-muted">
              {data.status.edition ?? "workers"} · v{data.status.version} · proto {data.status.protocol_version ?? "2"} / {data.status.contract_version ?? "0.9.0"}
            </span>
          )}
        </div>
        <button type="button" className="nx-btn is-sm" onClick={() => void load()} disabled={loading}>
          <RefreshCw size={13} />
          {t("common.refresh")}
        </button>
      </div>

      {error != null && (
        <div style={{ marginBottom: 14 }}>
          <ErrorBanner error={error} onRetry={() => void load()} />
        </div>
      )}

      <div className="nx-stat-grid">
        <div className="nx-stat">
          <div className="nx-stat-label">{t("overview.nodes")}</div>
          <div className="nx-stat-value">{onlineCount} / {nodes.length}</div>
          <div className="nx-stat-sub">{t("overview.nodesSub", { online: onlineCount, total: nodes.length })}</div>
        </div>
        <div className="nx-stat">
          <div className="nx-stat-label">{t("overview.recallDocs")}</div>
          <div className="nx-stat-value">{data?.recallCount ?? 0}</div>
          <div className="nx-stat-sub">{t("overview.recallCards", { cards: data?.cardCount ?? 0 })}</div>
        </div>
        <div className="nx-stat">
          <div className="nx-stat-label">{t("overview.workflows")}</div>
          <div className="nx-stat-value">{data?.workflowCount ?? 0}</div>
          <div className="nx-stat-sub">{t("overview.workflowsSub")}</div>
        </div>
        <div className="nx-stat">
          <div className="nx-stat-label">{t("overview.evolution")}</div>
          <div className="nx-stat-value">{data?.evolutionCount ?? 0}</div>
          <div className="nx-stat-sub">{t("overview.evolutionSub")}</div>
        </div>
      </div>

      {selectedNode && (
        <section className="nx-card">
          <div className="nx-card-head">
            <h2 className="nx-card-title nx-runtime-summary-title">
              {t("overview.runtimeSummary")} · {selectedNode.name || selectedNode.id}
            </h2>
            <StatusBadge
              status={selectedNode.online ? "online" : "offline"}
              label={selectedNode.online ? t("common.online") : t("common.offline")}
            />
          </div>
          {!selectedNode.online ? (
            <p className="nx-muted" style={{ margin: 0 }}>{t("common.nodeOfflineHint")}</p>
          ) : nodeError != null ? (
            <ErrorBanner error={nodeError} />
          ) : runtimeCounts ? (
            <div className="nx-stat-grid" style={{ marginBottom: 0 }}>
              <div className="nx-stat">
                <div className="nx-stat-label">{t("overview.runtimeTasks")}</div>
                <div className="nx-stat-value">{runtimeCounts.tasks}</div>
              </div>
              <div className="nx-stat">
                <div className="nx-stat-label">{t("overview.runtimeSkills")}</div>
                <div className="nx-stat-value">{runtimeCounts.skills}</div>
              </div>
              <div className="nx-stat">
                <div className="nx-stat-label">{t("overview.runtimePlugins")}</div>
                <div className="nx-stat-value">{runtimeCounts.plugins}</div>
              </div>
              <div className="nx-stat">
                <div className="nx-stat-label">{t("overview.runtimeMcp")}</div>
                <div className="nx-stat-value">{runtimeCounts.mcp}</div>
              </div>
            </div>
          ) : (
            <LoadingState />
          )}
        </section>
      )}

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">{t("overview.opsTitle")}</h2>
        </div>
        <dl className="nx-kv">
          <div>
            <dt>{t("overview.economyMode")}</dt>
            <dd>
              <StatusBadge
                status={data?.usage?.economy?.enabled ? "enabled" : "disabled"}
                label={data?.usage?.economy?.enabled ? t("common.enabled") : t("common.disabled")}
              />
            </dd>
          </div>
          <div>
            <dt>{t("overview.estimatedWrites")}</dt>
            <dd className="nx-mono">{data?.ops?.today_estimated_writes?.estimated ?? t("common.unknown")}</dd>
          </div>
          <div>
            <dt>{t("overview.perNodeDaily")}</dt>
            <dd className="nx-mono">{data?.usage?.per_node_daily?.total ?? t("common.unknown")}</dd>
          </div>
          <div>
            <dt>{t("overview.protocolInfo")}</dt>
            <dd className="nx-mono">
              schema v{data?.status?.schema_version ?? "—"} · db {data?.status?.database ?? "—"}
            </dd>
          </div>
        </dl>
      </section>

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title" id="overview-errors-title">{t("overview.recentErrors")}</h2>
        </div>
        {recentErrors.length === 0 ? (
          <EmptyState title={t("overview.noErrors")} />
        ) : (
          <table className="nx-table nx-error-table" role="table" aria-labelledby="overview-errors-title">
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">{t("diagnostics.time")}</th>
                <th scope="col" role="columnheader">{t("overview.request")}</th>
                <th scope="col" role="columnheader">{t("diagnostics.status")}</th>
                <th scope="col" role="columnheader">{t("common.requestId")}</th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {recentErrors.map((err, idx) => (
                <tr key={err.id ?? `${err.request_id}-${idx}`} role="row">
                  <td className="nx-error-time" role="cell"><time dateTime={err.at}>{formatTime(err.at)}</time></td>
                  <td className="nx-error-request nx-mono" role="cell"><strong>{err.method}</strong> {err.path}</td>
                  <td className="nx-error-status" role="cell">
                    <StatusBadge status="error" label={`${err.status} ${err.code}`} />
                    {err.message && <div className="nx-muted">{err.message}</div>}
                  </td>
                  <td className="nx-error-id nx-mono" role="cell">
                    <span className="nx-muted nx-error-id-label">{t("common.requestId")}</span>
                    {err.request_id}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
