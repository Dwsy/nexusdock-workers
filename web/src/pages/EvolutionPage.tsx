import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { EvolutionRecord } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function EvolutionPage() {
  const { t, formatTime } = useI18n();
  const [filter, setFilter] = useState("");
  const [records, setRecords] = useState<EvolutionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvolutionRecord | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ records?: EvolutionRecord[] }>("/v1/evolution/lifecycle");
      setRecords(res.records ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openRecord = async (rec: EvolutionRecord) => {
    setSelectedId(rec.evolution_id);
    setDetail(rec);
    setDetailLoading(true);
    try {
      const res = await apiRequest<{ record: EvolutionRecord }>(
        `/v1/evolution/lifecycle/${encodeURIComponent(rec.evolution_id)}`,
      );
      setDetail(res.record);
    } catch {
      // keep summary
    } finally {
      setDetailLoading(false);
    }
  };

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return records;
    return records.filter(
      (r) =>
        r.evolution_id.toLowerCase().includes(q) ||
        (r.title ?? "").toLowerCase().includes(q) ||
        (r.statement ?? "").toLowerCase().includes(q) ||
        r.project.toLowerCase().includes(q) ||
        r.type.toLowerCase().includes(q),
    );
  }, [records, filter]);

  return (
    <div>
      <p className="nx-muted" style={{ marginTop: 0, marginBottom: 12 }}>{t("evolution.subtitle")}</p>

      <div className={`nx-split ${selectedId ? "has-selection" : ""}`}>
        <div className="nx-master">
          <div className="nx-master-head">
            <div className="nx-row">
              <input
                className="nx-input"
                style={{ flex: 1 }}
                type="search"
                placeholder={t("evolution.searchPlaceholder")}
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
            <EmptyState title={t("evolution.empty")} />
          ) : (
            <ul className="nx-master-list">
              {filtered.map((rec) => (
                <li key={rec.evolution_id}>
                  <button
                    type="button"
                    className={`nx-list-row ${selectedId === rec.evolution_id ? "is-selected" : ""}`}
                    onClick={() => void openRecord(rec)}
                  >
                    <div className="nx-list-row-top">
                      <span className="nx-list-row-title">{rec.title || rec.statement || rec.evolution_id}</span>
                      <StatusBadge status={rec.status} />
                    </div>
                    <div className="nx-list-row-sub nx-mono">
                      {rec.type} · {rec.project} · +{rec.support_count}/-{rec.contradict_count}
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
                    onClick={() => { setSelectedId(null); setDetail(null); }}
                  >
                    <ArrowLeft size={14} />
                    {t("common.back")}
                  </button>
                  <h2 className="nx-detail-title">{detail.title || detail.evolution_id}</h2>
                  <div className="nx-mono nx-muted">{detail.evolution_id}</div>
                </div>
                <StatusBadge status={detail.status} />
              </div>

              {detail.statement && (
                <div style={{ marginBottom: 14 }}>
                  <div className="nx-field-label" style={{ marginBottom: 4 }}>{t("evolution.statement")}</div>
                  <div className="nx-alert">{detail.statement}</div>
                </div>
              )}

              <dl className="nx-kv" style={{ marginBottom: 14 }}>
                <div><dt>{t("evolution.type")}</dt><dd className="nx-mono">{detail.type}</dd></div>
                <div><dt>{t("evolution.scope")}</dt><dd className="nx-mono">{detail.scope}</dd></div>
                <div><dt>{t("evolution.project")}</dt><dd className="nx-mono">{detail.project}</dd></div>
                <div><dt>{t("evolution.revision")}</dt><dd className="nx-mono">r{detail.revision}</dd></div>
                <div><dt>{t("evolution.policy")}</dt><dd className="nx-mono">{detail.policy_version || t("common.unknown")}</dd></div>
                <div>
                  <dt>{t("evolution.support")} / {t("evolution.contradict")}</dt>
                  <dd className="nx-mono">+{detail.support_count} / -{detail.contradict_count}</dd>
                </div>
                <div><dt>{t("diagnostics.time")}</dt><dd>{formatTime(detail.updated_at)}</dd></div>
              </dl>

              {detail.tags && detail.tags.length > 0 && (
                <div className="nx-row" style={{ marginBottom: 14 }}>
                  {detail.tags.map((tag) => <StatusBadge key={tag} label={tag} />)}
                </div>
              )}

              {detail.evidence && detail.evidence.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <div className="nx-field-label" style={{ marginBottom: 6 }}>{t("evolution.evidence")}</div>
                  <div className="nx-table-wrap">
                    <table className="nx-table">
                      <thead>
                        <tr>
                          <th>Ref</th>
                          <th>Relation</th>
                          <th>{t("diagnostics.time")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.evidence.map((ev, i) => (
                          <tr key={`${ev.ref}-${i}`}>
                            <td className="nx-mono">{ev.ref}</td>
                            <td><StatusBadge status={ev.relation === "support" ? "verified" : "warning"} label={ev.relation} /></td>
                            <td className="nx-mono">{formatTime(ev.recorded_at)}</td>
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
    </div>
  );
}
