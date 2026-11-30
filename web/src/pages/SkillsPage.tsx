import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, FileText, RefreshCw } from "lucide-react";
import { apiRequest, encodePathSegments } from "../api/client";
import type { NodeRecord, RuntimeSkill } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

export function SkillsPage({ node }: { node: NodeRecord | null }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [skills, setSkills] = useState<RuntimeSkill[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [selected, setSelected] = useState<RuntimeSkill | null>(null);
  const [detail, setDetail] = useState<RuntimeSkill | null>(null);
  const [filePath, setFilePath] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [fileLoading, setFileLoading] = useState(false);

  const load = useCallback(async () => {
    if (!node || !node.online) {
      setSkills([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ items?: RuntimeSkill[]; skills?: RuntimeSkill[] }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/skills`,
      );
      setSkills(res.items ?? res.skills ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [node]);

  useEffect(() => {
    setSelected(null);
    setDetail(null);
    setFilePath(null);
    setFileContent(null);
    void load();
  }, [load]);

  const openSkill = async (skill: RuntimeSkill) => {
    setSelected(skill);
    setDetail(skill);
    setFilePath(null);
    setFileContent(null);
    if (!node) return;
    const source = skill.source || skill.source_type || "managed";
    const id = skill.id || skill.name;
    try {
      const res = await apiRequest<{ skill?: RuntimeSkill } & RuntimeSkill>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/skills/${encodeURIComponent(source)}/${encodeURIComponent(id)}`,
      );
      setDetail(res.skill ?? res);
    } catch {
      // keep list item detail
    }
  };

  const openSkillFile = async (f: string) => {
    if (!node || !detail) return;
    const source = detail.source || detail.source_type || "managed";
    const id = detail.id || detail.name;
    setFilePath(f);
    setFileLoading(true);
    try {
      const res = await apiRequest<{ content?: string; text?: string }>(
        `/v1/runtime/nodes/${encodeURIComponent(node.id)}/skills/${encodeURIComponent(source)}/${encodeURIComponent(id)}/files/${encodePathSegments(f)}`,
      );
      setFileContent(res.content ?? res.text ?? JSON.stringify(res, null, 2));
    } catch (err) {
      setFileContent(err instanceof Error ? err.message : String(err));
    } finally {
      setFileLoading(false);
    }
  };

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.source_type ?? "").toLowerCase().includes(q) ||
        (s.plugin_name ?? "").toLowerCase().includes(q) ||
        (s.description ?? "").toLowerCase().includes(q),
    );
  }, [skills, filter]);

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
              placeholder={t("skills.searchPlaceholder")}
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
          <EmptyState title={t("skills.empty")} />
        ) : (
          <ul className="nx-master-list">
            {filtered.map((skill) => {
              const key = `${skill.source_type || skill.source || ""}:${skill.id || skill.name}`;
              const isSel = selected?.name === skill.name && selected?.source_type === skill.source_type;
              return (
                <li key={key}>
                  <button
                    type="button"
                    className={`nx-list-row ${isSel ? "is-selected" : ""}`}
                    onClick={() => void openSkill(skill)}
                  >
                    <div className="nx-list-row-top">
                      <span className="nx-list-row-title">{skill.name}</span>
                      {skill.source_type && <StatusBadge label={skill.source_type} />}
                    </div>
                    <div className="nx-list-row-sub">
                      {skill.plugin_name ? `plugin:${skill.plugin_name} · ` : ""}
                      {skill.description || skill.skill_ref || ""}
                    </div>
                  </button>
                </li>
              );
            })}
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
              {detail.source_type && <StatusBadge label={detail.source_type} tone="info" />}
            </div>

            <dl className="nx-kv" style={{ marginBottom: 14 }}>
              <div><dt>{t("skills.source")}</dt><dd className="nx-mono">{detail.source_type || detail.source || t("common.unknown")}</dd></div>
              <div><dt>{t("skills.plugin")}</dt><dd className="nx-mono">{detail.plugin_name || t("common.unknown")}</dd></div>
              <div><dt>{t("skills.ref")}</dt><dd className="nx-mono">{detail.skill_ref || detail.file || t("common.unknown")}</dd></div>
              <div><dt>{t("skills.digest")}</dt><dd className="nx-mono">{detail.digest || t("common.unknown")}</dd></div>
            </dl>

            {Array.isArray(detail.files) && detail.files.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <div className="nx-field-label" style={{ marginBottom: 6 }}>{t("skills.files")}</div>
                <div className="nx-row">
                  {detail.files.map((f) => (
                    <button
                      key={f}
                      type="button"
                      className={`nx-btn is-sm ${filePath === f ? "is-primary" : ""}`}
                      onClick={() => void openSkillFile(f)}
                    >
                      <FileText size={13} />
                      <span className="nx-mono">{f}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {filePath && (
              <div style={{ marginBottom: 14 }}>
                <div className="nx-field-label" style={{ marginBottom: 6 }}>
                  {t("skills.preview")} · <span className="nx-mono">{filePath}</span>
                </div>
                {fileLoading ? (
                  <LoadingState label={t("skills.loadingFile")} />
                ) : (
                  <pre className="nx-pre">{fileContent ?? ""}</pre>
                )}
              </div>
            )}

            <pre className="nx-pre">{JSON.stringify(detail, null, 2)}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
