import { useCallback, useEffect, useState } from "react";
import { Archive, ArrowLeft, Plus, RefreshCw, Search } from "lucide-react";
import { apiRequest } from "../api/client";
import type { WorkflowTemplate } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function WorkflowPage() {
  const { t, formatTime } = useI18n();
  const [statusFilter, setStatusFilter] = useState<"active" | "retired">("active");
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<WorkflowTemplate | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Match tester
  const [goal, setGoal] = useState("");
  const [matching, setMatching] = useState(false);
  const [matchResults, setMatchResults] = useState<WorkflowTemplate[] | null>(null);

  // Publish modal
  const [showPublish, setShowPublish] = useState(false);
  const [publishJson, setPublishJson] = useState(
    JSON.stringify(
      {
        id: "sample-workflow",
        version: "1.0.0",
        title: "Sample Workflow",
        description: "Template description",
        steps: [{ id: "step_1", title: "Verify prerequisites" }],
        completion_conditions: ["All checks pass"],
      },
      null,
      2,
    ),
  );
  const [publishing, setPublishing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ templates?: WorkflowTemplate[] }>(
        `/v1/workflow-templates?status=${statusFilter}`,
      );
      setTemplates(res.templates ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    setSelected(null);
    void load();
  }, [load]);

  const handleMatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!goal.trim()) return;
    setMatching(true);
    setError(null);
    try {
      const res = await apiRequest<{ candidates?: WorkflowTemplate[] }>("/v1/workflow-templates/match", {
        method: "POST",
        body: { goal: goal.trim() },
      });
      setMatchResults(res.candidates ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setMatching(false);
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setPublishing(true);
    setError(null);
    setNotice(null);
    try {
      const payload = JSON.parse(publishJson) as Record<string, unknown>;
      await apiRequest("/v1/workflow-templates/publish", {
        method: "POST",
        body: payload,
      });
      setShowPublish(false);
      setNotice(t("workflow.published"));
      await load();
    } catch (err) {
      setError(err);
    } finally {
      setPublishing(false);
    }
  };

  const handleRetire = async (tpl: WorkflowTemplate) => {
    if (!window.confirm(t("workflow.retireConfirm", { id: tpl.id, version: tpl.version }))) return;
    setError(null);
    setNotice(null);
    try {
      await apiRequest(
        `/v1/workflow-templates/${encodeURIComponent(tpl.id)}/${encodeURIComponent(tpl.version)}/retire`,
        { method: "POST" },
      );
      setNotice(t("workflow.retired"));
      setSelected(null);
      await load();
    } catch (err) {
      setError(err);
    }
  };

  return (
    <div>
      <div className="nx-alert is-info" style={{ marginBottom: 14 }}>
        {t("workflow.vectorNote")}
      </div>

      {notice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{notice}</div>}
      {error != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={error} onRetry={() => void load()} /></div>}

      <div className="nx-card" style={{ marginBottom: 14 }}>
        <form onSubmit={(e) => void handleMatch(e)} className="nx-row">
          <input
            className="nx-input"
            style={{ flex: 1, minWidth: 220 }}
            placeholder={t("workflow.matchPlaceholder")}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
          />
          <button type="submit" className="nx-btn" disabled={matching}>
            <Search size={14} />
            {t("workflow.match")}
          </button>
          <button type="button" className="nx-btn is-primary" onClick={() => setShowPublish(true)}>
            <Plus size={14} />
            {t("workflow.publish")}
          </button>
        </form>
        {matchResults && (
          <div style={{ marginTop: 12 }}>
            {matchResults.length === 0 ? (
              <div className="nx-muted">{t("workflow.matchEmpty")}</div>
            ) : (
              <div className="nx-row">
                {matchResults.map((m) => (
                  <button
                    key={`${m.id}@${m.version}`}
                    type="button"
                    className="nx-btn is-sm"
                    onClick={() => setSelected(m)}
                  >
                    <span className="nx-mono">{m.id}@{m.version}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={`nx-split ${selected ? "has-selection" : ""}`}>
        <div className="nx-master">
          <div className="nx-master-head">
            <div className="nx-row-between">
              <div className="nx-row">
                <button
                  type="button"
                  className={`nx-btn is-sm ${statusFilter === "active" ? "is-primary" : ""}`}
                  onClick={() => setStatusFilter("active")}
                >
                  {t("workflow.status.active")}
                </button>
                <button
                  type="button"
                  className={`nx-btn is-sm ${statusFilter === "retired" ? "is-primary" : ""}`}
                  onClick={() => setStatusFilter("retired")}
                >
                  {t("workflow.status.retired")}
                </button>
              </div>
              <button type="button" className="nx-btn is-sm is-ghost" onClick={() => void load()}>
                <RefreshCw size={13} />
              </button>
            </div>
          </div>

          {loading ? (
            <LoadingState />
          ) : templates.length === 0 ? (
            <EmptyState title={t("workflow.empty")} />
          ) : (
            <ul className="nx-master-list">
              {templates.map((tpl) => {
                const key = `${tpl.id}@${tpl.version}`;
                const isSel = selected?.id === tpl.id && selected?.version === tpl.version;
                return (
                  <li key={key}>
                    <button
                      type="button"
                      className={`nx-list-row ${isSel ? "is-selected" : ""}`}
                      onClick={() => setSelected(tpl)}
                    >
                      <div className="nx-list-row-top">
                        <span className="nx-list-row-title">{tpl.title || tpl.id}</span>
                        <span className="nx-mono nx-muted" style={{ fontSize: 11 }}>{tpl.version}</span>
                      </div>
                      <div className="nx-list-row-sub nx-mono">{tpl.id}</div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="nx-detail">
          {!selected ? (
            <EmptyState title={t("common.selectItem")} />
          ) : (
            <div>
              <div className="nx-detail-head">
                <div>
                  <button
                    type="button"
                    className="nx-btn is-sm is-ghost nx-mobile-only"
                    style={{ marginBottom: 6 }}
                    onClick={() => setSelected(null)}
                  >
                    <ArrowLeft size={14} />
                    {t("common.back")}
                  </button>
                  <h2 className="nx-detail-title">{selected.title || selected.id}</h2>
                  <div className="nx-row" style={{ marginTop: 4 }}>
                    <span className="nx-mono nx-muted">{selected.id}@{selected.version}</span>
                    <StatusBadge status={selected.status || statusFilter} />
                  </div>
                </div>
                {statusFilter === "active" && (
                  <button type="button" className="nx-btn is-sm is-danger" onClick={() => void handleRetire(selected)}>
                    <Archive size={13} />
                    {t("workflow.retire")}
                  </button>
                )}
              </div>

              {selected.description && <p style={{ marginTop: 0 }}>{selected.description}</p>}

              {selected.updated_at && (
                <div className="nx-muted" style={{ marginBottom: 14 }}>{formatTime(selected.updated_at)}</div>
              )}

              {Array.isArray(selected.steps) && selected.steps.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <h3 style={{ margin: "0 0 8px", fontSize: 13.5 }}>{t("workflow.steps")}</h3>
                  <ol style={{ margin: 0, paddingLeft: 18 }}>
                    {selected.steps.map((s) => (
                      <li key={s.id} style={{ marginBottom: 4 }}>
                        <span className="nx-mono nx-muted" style={{ marginRight: 6 }}>{s.id}</span>
                        {s.title}
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {Array.isArray(selected.completion_conditions) && selected.completion_conditions.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <h3 style={{ margin: "0 0 8px", fontSize: 13.5 }}>{t("workflow.conditions")}</h3>
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {selected.completion_conditions.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
              )}

              <pre className="nx-pre">{JSON.stringify(selected, null, 2)}</pre>
            </div>
          )}
        </div>
      </div>

      {showPublish && (
        <div className="nx-modal-backdrop" onClick={() => setShowPublish(false)}>
          <div className="nx-modal" onClick={(e) => e.stopPropagation()}>
            <h2 style={{ margin: "0 0 12px", fontSize: 16 }}>{t("workflow.publishTitle")}</h2>
            <form onSubmit={(e) => void handlePublish(e)}>
              <div className="nx-field">
                <label className="nx-field-label">{t("workflow.publishJson")}</label>
                <textarea
                  className="nx-textarea nx-mono"
                  style={{ minHeight: 240 }}
                  value={publishJson}
                  onChange={(e) => setPublishJson(e.target.value)}
                />
              </div>
              <div className="nx-row" style={{ justifyContent: "flex-end" }}>
                <button type="button" className="nx-btn" onClick={() => setShowPublish(false)}>{t("common.cancel")}</button>
                <button type="submit" className="nx-btn is-primary" disabled={publishing}>
                  {publishing ? t("common.saving") : t("workflow.publish")}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
