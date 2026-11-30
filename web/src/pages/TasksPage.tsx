import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { NodeRecord, RuntimeTask } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function TasksPage({ node }: { node: NodeRecord | null }) {
  const { t, formatTime } = useI18n();
  const [status, setStatus] = useState<"all" | "active" | "blocked" | "completed">("all");
  const [filter, setFilter] = useState("");
  const [tasks, setTasks] = useState<RuntimeTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<RuntimeTask | null>(null);
  const [detail, setDetail] = useState<RuntimeTask | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    if (!node || !node.online) {
      setTasks([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ tasks?: RuntimeTask[]; items?: RuntimeTask[] }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/tasks?status=${status}&limit=100`,
      );
      setTasks(res.tasks ?? res.items ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [node, status]);

  useEffect(() => {
    setSelected(null);
    setDetail(null);
    void load();
  }, [load]);

  const openTask = async (task: RuntimeTask) => {
    setSelected(task);
    setDetail(task);
    if (!node) return;
    setDetailLoading(true);
    try {
      const key = task.file_name || task.id;
      const res = await apiRequest<{ task?: RuntimeTask } & RuntimeTask>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/tasks/${encodeURIComponent(key)}`,
      );
      setDetail(res.task ?? res);
    } catch {
      // keep summary detail
    } finally {
      setDetailLoading(false);
    }
  };

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (item) =>
        (item.title ?? "").toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        (item.project ?? "").toLowerCase().includes(q),
    );
  }, [tasks, filter]);

  if (!node) return <EmptyState title={t("common.noNodes")} />;
  if (!node.online) return <div className="nx-alert is-warning">{t("common.nodeOfflineHint")}</div>;

  return (
    <div className={`nx-split ${selected ? "has-selection" : ""}`}>
      <div className="nx-master">
        <div className="nx-master-head">
          <div className="nx-row">
            <select
              className="nx-select"
              style={{ flex: 1 }}
              value={status}
              onChange={(e) => setStatus(e.target.value as typeof status)}
            >
              <option value="all">{t("tasks.status.all")}</option>
              <option value="active">{t("tasks.status.active")}</option>
              <option value="blocked">{t("tasks.status.blocked")}</option>
              <option value="completed">{t("tasks.status.completed")}</option>
            </select>
            <button type="button" className="nx-btn is-sm is-icon" onClick={() => void load()} aria-label={t("common.refresh")}>
              <RefreshCw size={13} />
            </button>
          </div>
          <input
            className="nx-input"
            type="search"
            placeholder={t("tasks.searchPlaceholder")}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        {loading ? (
          <LoadingState />
        ) : error != null ? (
          <div style={{ padding: 12 }}><ErrorBanner error={error} onRetry={() => void load()} /></div>
        ) : filtered.length === 0 ? (
          <EmptyState title={t("tasks.empty")} />
        ) : (
          <ul className="nx-master-list">
            {filtered.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  className={`nx-list-row ${selected?.id === task.id ? "is-selected" : ""}`}
                  onClick={() => void openTask(task)}
                >
                  <div className="nx-list-row-top">
                    <span className="nx-list-row-title">{task.title || task.id}</span>
                    <StatusBadge status={task.status} />
                  </div>
                  <div className="nx-list-row-sub nx-mono">
                    {task.id}{task.step_count ? ` · ${task.completed_step_count ?? 0}/${task.step_count}` : ""}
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
        ) : detailLoading ? (
          <LoadingState />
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
                <h2 className="nx-detail-title">{detail.title || detail.id}</h2>
                <div className="nx-mono nx-muted">{detail.id}</div>
              </div>
              <StatusBadge status={detail.status} />
            </div>

            <dl className="nx-kv" style={{ marginBottom: 14 }}>
              <div><dt>{t("tasks.phase")}</dt><dd className="nx-mono">{detail.phase || t("common.unknown")}</dd></div>
              <div><dt>{t("tasks.project")}</dt><dd className="nx-mono">{detail.project || t("common.unknown")}</dd></div>
              <div>
                <dt>{t("tasks.progress")}</dt>
                <dd className="nx-mono">
                  {detail.step_count != null ? `${detail.completed_step_count ?? 0} / ${detail.step_count}` : t("common.unknown")}
                </dd>
              </div>
              <div><dt>{t("diagnostics.time")}</dt><dd>{formatTime(detail.updated_at || detail.created_at)}</dd></div>
            </dl>

            {detail.goal && (
              <div style={{ marginBottom: 14 }}>
                <div className="nx-field-label" style={{ marginBottom: 4 }}>{t("tasks.goal")}</div>
                <p style={{ margin: 0 }}>{detail.goal}</p>
              </div>
            )}

            {detail.summary && (
              <div style={{ marginBottom: 14 }}>
                <div className="nx-field-label" style={{ marginBottom: 4 }}>{t("tasks.summary")}</div>
                <div className="nx-alert">{detail.summary}</div>
              </div>
            )}

            {Array.isArray(detail.steps) && detail.steps.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div className="nx-field-label" style={{ marginBottom: 6 }}>{t("tasks.steps")}</div>
                <div className="nx-table-wrap">
                  <table className="nx-table">
                    <tbody>
                      {detail.steps.map((s) => (
                        <tr key={s.id}>
                          <td className="nx-mono" style={{ width: 140 }}>{s.id}</td>
                          <td>{s.title}</td>
                          <td style={{ textAlign: "right" }}><StatusBadge status={s.status} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <pre className="nx-pre">{JSON.stringify(detail, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
