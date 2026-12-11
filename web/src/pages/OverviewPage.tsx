import { useCallback, useEffect, useMemo, useState } from "react";
import { Copy, Download, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { DiagnosticReport, NodeRecord, OpsReport, SystemStatus, TraceReport, UsageReport } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

/**
 * Shape of the payload returned by AgentDock's runtime overview endpoint.
 * It is owned by AgentDock, not by this Worker, so every field is parsed
 * defensively: the object form (`{count: n}` / `{active, completed, ...}`)
 * is the current contract, the array form is kept as a fallback.
 */
interface NodeOverviewPayload {
  generated_at?: string;
  source?: string;
  tasks?: unknown;
  skills?: unknown;
  plugins?: unknown;
  mcp?: unknown;
  mcp_servers?: unknown;
  counts?: { tasks?: number; skills?: number; plugins?: number; mcp?: number };
}

interface RuntimeSnapshot {
  tasksActive?: number;
  tasksActive24h?: number;
  tasksBlocked?: number;
  tasksCompleted?: number;
  tasksTotal?: number;
  skills?: number;
  plugins?: number;
  mcp?: number;
  source?: string;
  generatedAt?: string;
}

interface ContentStats {
  nodes?: number;
}

interface SectionFailure {
  section: string;
  code: string;
}

interface OverviewData {
  status: SystemStatus | null;
  ops: OpsReport | null;
  usage: UsageReport | null;
  traces: TraceReport | null;
  content: ContentStats;
  failures: SectionFailure[];
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Count of a field that may be `{count: n}`, `{total: n}`, an array or a number. */
function pickCount(v: unknown): number | undefined {
  const direct = num(v);
  if (direct !== undefined) return direct;
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return num(o.count) ?? num(o.total);
  }
  return undefined;
}

function parseRuntime(payload: NodeOverviewPayload | null): RuntimeSnapshot | null {
  if (!payload) return null;
  const tasksRaw = payload.tasks;
  const tasksObj =
    tasksRaw && typeof tasksRaw === "object" && !Array.isArray(tasksRaw)
      ? (tasksRaw as Record<string, unknown>)
      : null;
  return {
    tasksActive: num(tasksObj?.active),
    tasksActive24h: num(tasksObj?.active_recent_24h),
    tasksBlocked: num(tasksObj?.blocked),
    tasksCompleted: num(tasksObj?.completed),
    tasksTotal: tasksObj ? undefined : pickCount(tasksRaw),
    skills: payload.counts?.skills ?? pickCount(payload.skills),
    plugins: payload.counts?.plugins ?? pickCount(payload.plugins),
    mcp: payload.counts?.mcp ?? pickCount(payload.mcp) ?? pickCount(payload.mcp_servers),
    source: payload.source,
    generatedAt: payload.generated_at,
  };
}

/** Group nodes by reported version (missing/empty version counts as one bucket). */
function groupNodeVersions(list: NodeRecord[]): { version: string; total: number; online: number }[] {
  const byVersion = new Map<string, { version: string; total: number; online: number }>();
  for (const n of list) {
    const version = typeof n.version === "string" && n.version.trim() ? n.version.trim() : "—";
    const bucket = byVersion.get(version) ?? { version, total: 0, online: 0 };
    bucket.total += 1;
    if (n.online) bucket.online += 1;
    byVersion.set(version, bucket);
  }
  // Stable order: most nodes first, then version string.
  return [...byVersion.values()].sort(
    (a, b) => b.total - a.total || a.version.localeCompare(b.version),
  );
}

function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
  }
  if (err instanceof Error && err.message) return err.message.slice(0, 80);
  return "ERROR";
}

export function OverviewPage({
  nodes,
  selectedNodeId,
}: {
  nodes: NodeRecord[];
  selectedNodeId: string;
}) {
  const { t, formatTime, locale } = useI18n();
  const [data, setData] = useState<OverviewData | null>(null);
  const [runtime, setRuntime] = useState<RuntimeSnapshot | null>(null);
  const [runtimeError, setRuntimeError] = useState<unknown>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [diagBusy, setDiagBusy] = useState<"download" | "copy" | null>(null);
  const [diagError, setDiagError] = useState<unknown>(null);
  const [diagNotice, setDiagNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [status, ops, usage, traces] = await Promise.allSettled([
        apiRequest<SystemStatus>("/v1/system/status"),
        apiRequest<OpsReport>("/v1/system/ops"),
        apiRequest<UsageReport>("/v1/system/usage"),
        apiRequest<TraceReport>("/v1/system/traces?limit=50"),
      ]);
      if (status.status === "rejected") throw status.reason;

      // A failed section must never be rendered as a silent "0" — collect it.
      const failures: SectionFailure[] = [];
      const section = (key: string, res: PromiseSettledResult<unknown>) => {
        if (res.status === "rejected") failures.push({ section: key, code: errorCode(res.reason) });
      };
      section(t("overview.sectionOps"), ops);
      section(t("overview.sectionUsage"), usage);
      section(t("overview.sectionTraces"), traces);

      setData({
        status: status.value,
        ops: ops.status === "fulfilled" ? ops.value : null,
        usage: usage.status === "fulfilled" ? usage.value : null,
        traces: traces.status === "fulfilled" ? traces.value : null,
        content: {},
        failures,
      });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedNode = nodes.find((n) => n.id === selectedNodeId);

  const loadRuntime = useCallback(async () => {
    if (!selectedNodeId || !selectedNode?.online) {
      setRuntime(null);
      setRuntimeError(null);
      return;
    }
    setRuntimeLoading(true);
    setRuntimeError(null);
    try {
      const res = await apiRequest<NodeOverviewPayload>(
        `/v1/runtime/nodes/${encodeURIComponent(selectedNodeId)}/overview`,
      );
      setRuntime(parseRuntime(res));
    } catch (err) {
      setRuntime(null);
      setRuntimeError(err);
    } finally {
      setRuntimeLoading(false);
    }
  }, [selectedNodeId, selectedNode?.online]);

  useEffect(() => {
    void loadRuntime();
  }, [loadRuntime]);

  // B4: version skew across the fleet is a warning, never a blocker (D26).
  const versionGroups = useMemo(() => groupNodeVersions(nodes), [nodes]);
  const versionWarning =
    versionGroups.length >= 2
      ? versionGroups.map((g) => `${g.version} ×${g.total} (${t("overview.versionOnline", { n: g.online })})`).join(" · ")
      : null;

  const onlineCount = nodes.filter((n) => !!n.online).length;
  const windowHours = data?.ops?.error_window_hours ?? 24;
  const errorSummary = data?.ops?.error_summary;
  const recentErrors = data?.ops?.recent_errors ?? [];
  const traces = data?.traces?.items ?? [];


  const quota = useMemo(() => {
    const usage = data?.usage;
    const limit = usage?.limits?.rows_written_per_day ?? 100_000;
    const estimated = data?.ops?.today_estimated_writes?.estimated ?? 0;
    const perNode = usage?.per_node_daily?.total ?? 0;
    return {
      limit,
      estimated,
      perNode,
      capacity: usage?.per_node_daily?.maxNodesWithinFreeQuota ?? 0,
      nodeCount: usage?.node_count ?? nodes.length,
      pct: limit > 0 ? Math.min(100, (estimated / limit) * 100) : 0,
    };
  }, [data, nodes.length]);

  const ageText = useCallback(
    (iso?: string | null): string => {
      if (!iso) return t("common.unknown");
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) return iso;
      const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
      if (mins < 60) return t("overview.agoMinutes", { n: mins });
      const hours = Math.round(mins / 60);
      if (hours < 24) return t("overview.agoHours", { n: hours });
      return t("overview.agoDays", { n: Math.round(hours / 24) });
    },
    [t],
  );

  /** C2: "下载诊断包" — fetch the redacted bundle and download it as JSON. */
  const downloadDiagnostic = useCallback(async () => {
    setDiagBusy("download");
    setDiagError(null);
    setDiagNotice(null);
    try {
      const report = await apiRequest<DiagnosticReport>("/v1/system/diagnostic?limit=20");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
      const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement("a");
        a.href = url;
        a.download = `nexus-diagnostic-${stamp}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      setDiagNotice(t("overview.diagnosticDownloaded"));
    } catch (err) {
      setDiagError(err);
    } finally {
      setDiagBusy(null);
    }
  }, [t]);

  /** C2: "复制诊断摘要" — a short plain-text digest for pasting into a report. */
  const copyDiagnosticSummary = useCallback(async () => {
    setDiagBusy("copy");
    setDiagError(null);
    setDiagNotice(null);
    try {
      const report = await apiRequest<DiagnosticReport>("/v1/system/diagnostic?limit=20");
      const dist = groupNodeVersions(nodes)
        .map((g) => `${g.version}×${g.total}`)
        .join(", ");
      const lines = [
        t("overview.diagnosticSummaryTitle"),
        t("overview.diagnosticSummaryLine", {
          version: report.system.version ?? "—",
          schema: report.system.schema_version ?? "—",
          nodes: report.nodes.length,
          online: report.nodes.filter((n) => n.online).length,
          errors: report.ops.error_summary?.count ?? 0,
          traces: report.traces.items.length,
        }),
        t("overview.diagnosticSummaryVersions", { dist: dist || "—" }),
      ];
      await navigator.clipboard.writeText(lines.join("\n"));
      setDiagNotice(t("overview.diagnosticCopied"));
    } catch (err) {
      setDiagError(err);
    } finally {
      setDiagBusy(null);
    }
  }, [nodes, t]);

  if (loading && !data) return <LoadingState />;
  if (error && !data) return <ErrorBanner error={error} onRetry={() => void load()} />;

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
        <div className="nx-row">
          <button
            type="button"
            className="nx-btn is-sm"
            onClick={() => void downloadDiagnostic()}
            disabled={diagBusy !== null}
          >
            <Download size={13} />
            {diagBusy === "download" ? t("overview.diagnosticLoading") : t("overview.diagnosticDownload")}
          </button>
          <button
            type="button"
            className="nx-btn is-sm"
            onClick={() => void copyDiagnosticSummary()}
            disabled={diagBusy !== null}
          >
            <Copy size={13} />
            {diagBusy === "copy" ? t("overview.diagnosticLoading") : t("overview.diagnosticCopy")}
          </button>
          <button
            type="button"
            className="nx-btn is-sm"
            onClick={() => {
              void load();
              void loadRuntime();
            }}
            disabled={loading}
          >
            <RefreshCw size={13} />
            {t("common.refresh")}
          </button>
        </div>
      </div>

      {diagError != null && (
        <div style={{ marginBottom: 14 }}>
          <ErrorBanner error={diagError} />
        </div>
      )}
      {diagNotice && (
        <div className="nx-alert is-success" role="status" style={{ marginBottom: 14 }}>
          {diagNotice}
        </div>
      )}

      {error != null && (
        <div style={{ marginBottom: 14 }}>
          <ErrorBanner error={error} onRetry={() => void load()} />
        </div>
      )}

      {versionWarning && (
        <div className="nx-alert is-warning" role="status" style={{ marginBottom: 14 }}>
          <strong>{t("overview.versionSkewTitle")}</strong>
          <span className="nx-mono">{versionWarning}</span>
        </div>
      )}

      {data && data.failures.length > 0 && (
        <div className="nx-alert is-warning" role="status" style={{ marginBottom: 14 }}>
          <strong>{t("overview.loadFailedTitle", { count: data.failures.length })}</strong>
          <span className="nx-mono">
            {data.failures.map((f) => `${f.section} → ${f.code}`).join("  ·  ")}
          </span>
        </div>
      )}

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">{t("overview.nodesTitle")}</h2>
          <span className="nx-muted">{t("overview.nodesSub", { online: onlineCount, total: nodes.length })}</span>
        </div>
        {nodes.length === 0 ? (
          <EmptyState title={t("common.noNodes")} />
        ) : (
          <div className="nx-table-wrap">
            <table className="nx-table">
              <thead>
                <tr>
                  <th scope="col">{t("overview.nodeName")}</th>
                  <th scope="col">{t("overview.nodePlatform")}</th>
                  <th scope="col">{t("overview.nodeVersion")}</th>
                  <th scope="col">{t("diagnostics.status")}</th>
                  <th scope="col">{t("overview.nodeLastSeen")}</th>
                </tr>
              </thead>
              <tbody>
                {nodes.map((n) => (
                  <tr key={n.id}>
                    <td>
                      {n.name || n.id}
                      {n.id === selectedNodeId && <span className="nx-muted"> · {t("overview.selected")}</span>}
                    </td>
                    <td className="nx-mono nx-muted">
                      {n.os ?? "—"}/{n.arch ?? "—"}
                    </td>
                    <td className="nx-mono">
                      {typeof n.version === "string" && n.version.trim() ? n.version : "—"}
                    </td>
                    <td>
                      <StatusBadge
                        status={n.online ? "online" : "offline"}
                        label={n.online ? t("common.online") : t("common.offline")}
                      />
                    </td>
                    <td className="nx-muted">
                      {formatTime(n.last_heartbeat_at)}
                      {n.last_heartbeat_at && (
                        <span className="nx-muted"> · {ageText(n.last_heartbeat_at)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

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
          ) : runtimeError != null ? (
            <ErrorBanner error={runtimeError} onRetry={() => void loadRuntime()} />
          ) : runtimeLoading && !runtime ? (
            <LoadingState />
          ) : runtime ? (
            <>
              <div className="nx-stat-grid" style={{ marginBottom: 8 }}>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimeTasksActive")}</div>
                  <div className="nx-stat-value">{runtime.tasksActive ?? "—"}</div>
                  <div className="nx-stat-sub">{t("overview.runtimeTasksActive24h", { n: runtime.tasksActive24h ?? "—" })}</div>
                </div>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimeTasksCompleted")}</div>
                  <div className="nx-stat-value">{runtime.tasksCompleted ?? "—"}</div>
                </div>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimeTasksBlocked")}</div>
                  <div className="nx-stat-value">{runtime.tasksBlocked ?? "—"}</div>
                </div>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimeSkills")}</div>
                  <div className="nx-stat-value">{runtime.skills ?? "—"}</div>
                </div>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimePlugins")}</div>
                  <div className="nx-stat-value">{runtime.plugins ?? "—"}</div>
                </div>
                <div className="nx-stat">
                  <div className="nx-stat-label">{t("overview.runtimeMcp")}</div>
                  <div className="nx-stat-value">{runtime.mcp ?? "—"}</div>
                </div>
              </div>
              <div className="nx-muted nx-mono">
                {t("overview.runtimeDataFrom", {
                  source: runtime.source ?? "—",
                  time: runtime.generatedAt ? formatTime(runtime.generatedAt) : "—",
                })}
              </div>
            </>
          ) : (
            <p className="nx-muted" style={{ margin: 0 }}>{t("common.empty")}</p>
          )}
        </section>
      )}


      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">{t("overview.quotaTitle")}</h2>
          <StatusBadge
            status={data?.usage?.economy?.enabled ? "enabled" : "disabled"}
            label={data?.usage?.economy?.enabled ? t("common.enabled") : t("common.disabled")}
          />
        </div>
        <dl className="nx-kv">
          <div>
            <dt>{t("overview.estimatedWrites")}</dt>
            <dd className="nx-mono">
              {quota.estimated.toLocaleString(locale)} / {quota.limit.toLocaleString(locale)}
            </dd>
          </div>
          <div>
            <dt>{t("overview.perNodeDaily")}</dt>
            <dd className="nx-mono">{quota.perNode.toLocaleString(locale)}</dd>
          </div>
          <div>
            <dt>{t("overview.quotaCapacity")}</dt>
            <dd className="nx-mono">
              {quota.capacity ? t("overview.quotaCapacityValue", { nodes: quota.capacity, current: quota.nodeCount }) : "—"}
            </dd>
          </div>
          <div>
            <dt>{t("overview.protocolInfo")}</dt>
            <dd className="nx-mono">
              schema v{data?.status?.schema_version ?? "—"} · db {data?.status?.database ?? "—"}
            </dd>
          </div>
        </dl>
        <div className="nx-meter" role="img" aria-label={t("overview.quotaUsedPct", { pct: quota.pct.toFixed(2) })}>
          <div className="nx-meter-fill" style={{ width: `${quota.pct}%` }} />
        </div>
        <div className="nx-muted" style={{ marginTop: 6 }}>
          {t("overview.quotaNote")}
        </div>
      </section>

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title" id="overview-errors-title">
            {t("overview.errorsTitle", { hours: windowHours })}
          </h2>
          <StatusBadge
            status={recentErrors.length === 0 ? "healthy" : "error"}
            label={recentErrors.length === 0 ? t("overview.errorsNone") : t("overview.errorsCount", { n: recentErrors.length })}
          />
        </div>
        {recentErrors.length === 0 ? (
          <>
            <EmptyState title={t("overview.noErrors", { hours: windowHours })} />
            {errorSummary?.last_error_at && (
              <div className="nx-muted nx-mono" style={{ marginTop: 8 }}>
                {t("overview.lastError", {
                  time: formatTime(errorSummary.last_error_at),
                  ago: ageText(errorSummary.last_error_at),
                  code: errorSummary.last_error_code ?? "—",
                  path: errorSummary.last_error_path ?? "—",
                })}
              </div>
            )}
          </>
        ) : (
          <div className="nx-table-wrap">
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
                    <td className="nx-error-time" role="cell">
                      <time dateTime={err.at}>{formatTime(err.at)}</time>
                    </td>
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
          </div>
        )}
      </section>

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title" id="overview-traces-title">
            {t("overview.tracesTitle")}
          </h2>
          <StatusBadge
            status={traces.some((tr) => tr.status === "error") ? "error" : "healthy"}
            label={t("overview.tracesCount", { n: traces.length })}
          />
        </div>
        {data?.traces == null ? (
          <p className="nx-muted" style={{ margin: 0 }}>{t("overview.tracesUnavailable")}</p>
        ) : traces.length === 0 ? (
          <EmptyState title={t("overview.tracesEmpty")} />
        ) : (
          <div className="nx-table-wrap">
            <table className="nx-table" role="table" aria-labelledby="overview-traces-title">
              <thead role="rowgroup">
                <tr role="row">
                  <th scope="col" role="columnheader">{t("overview.traceTime")}</th>
                  <th scope="col" role="columnheader">{t("overview.traceTool")}</th>
                  <th scope="col" role="columnheader">{t("overview.traceNode")}</th>
                  <th scope="col" role="columnheader">{t("overview.traceId")}</th>
                  <th scope="col" role="columnheader">{t("overview.traceStatus")}</th>
                  <th scope="col" role="columnheader" className="nx-num">{t("overview.traceDuration")}</th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {traces.map((tr, idx) => (
                  <tr key={`${tr.at}-${tr.trace_id}-${idx}`} role="row">
                    <td role="cell">
                      <time dateTime={tr.at}>{formatTime(tr.at)}</time>
                    </td>
                    <td className="nx-mono" role="cell">
                      {tr.tool}
                      {tr.client && <div className="nx-muted">{tr.client}</div>}
                      {tr.message && <div className="nx-muted">{tr.message}</div>}
                    </td>
                    <td role="cell">
                      {tr.node_name || tr.node_id || "—"}
                      {tr.node_name && tr.node_id && (
                        <div className="nx-muted nx-mono">{tr.node_id}</div>
                      )}
                    </td>
                    <td className="nx-mono" role="cell">{tr.trace_id || "—"}</td>
                    <td role="cell">
                      <StatusBadge
                        status={tr.status}
                        label={tr.status === "success" ? t("overview.traceSuccess") : t("overview.traceError")}
                      />
                    </td>
                    <td className="nx-num nx-mono" role="cell">
                      {tr.duration_ms != null ? `${tr.duration_ms}ms` : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data?.traces?.note && (
          <div className="nx-muted" style={{ marginTop: 8 }}>{data.traces.note}</div>
        )}
      </section>
    </div>
  );
}
