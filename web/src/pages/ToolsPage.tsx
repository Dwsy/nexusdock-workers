import { useCallback, useEffect, useMemo, useState } from "react";
import { Plug, RefreshCw, Save } from "lucide-react";
import { apiRequest } from "../api/client";
import type { ToolPolicyTool, ToolPolicyView } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

type Action =
  | { action: "toggle"; name: string; enabled: boolean }
  | { action: "save"; name: string; replace?: boolean }
  | { action: "activate"; name: string };

function profileLabel(name: string) {
  return name === "default" ? "default" : name;
}

function ToolRow({
  tool,
  busy,
  onToggle,
}: {
  tool: ToolPolicyTool;
  busy: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    <li className="nx-tool-row">
      <div className="nx-tool-row-main">
        <div className="nx-tool-row-title">
          <span className="nx-mono">{tool.name}</span>
          {tool.title && tool.title !== tool.name && <span className="nx-tool-row-subtitle">{tool.title}</span>}
        </div>
        <div className="nx-tool-row-meta">
          <StatusBadge
            status={tool.source === "nexus" ? "info" : "neutral"}
            label={tool.source === "nexus" ? t("tools.sourceNexus") : t("tools.sourceNode")}
          />
          {tool.nodes.length > 0 && <span className="nx-muted">{tool.nodes.join("、")}</span>}
          {!tool.available && <span className="nx-muted">{t("tools.unavailable")}</span>}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        className="nx-switch"
        aria-checked={tool.enabled}
        aria-label={`${tool.name} — ${t(tool.enabled ? "common.enabled" : "common.disabled")}`}
        disabled={busy}
        onClick={onToggle}
      >
        <span className="nx-switch-thumb" aria-hidden="true" />
      </button>
    </li>
  );
}

export function ToolsPage() {
  const { t } = useI18n();
  const [view, setView] = useState<ToolPolicyView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [filter, setFilter] = useState("");
  const [draftName, setDraftName] = useState("");
  const [targetProfile, setTargetProfile] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<ToolPolicyView>("/v1/settings/tools");
      setView(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = useCallback(async (action: Action) => {
    setPending(action);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<ToolPolicyView>("/v1/settings/tools", { method: "POST", body: action });
      setView(res);
      return true;
    } catch (err) {
      setError(err);
      return false;
    } finally {
      setPending(null);
    }
  }, []);

  const activeProfile = view?.active_profile ?? "";
  const selectedProfile = view?.profiles.includes(targetProfile) ? targetProfile : activeProfile;
  const name = draftName.trim();
  const reserved = name.toLowerCase() === "default";
  const busy = pending !== null;
  const query = filter.trim().toLowerCase();

  const visibleTools = useMemo(() => {
    if (!view) return [];
    if (!query) return view.tools;
    return view.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(query) ||
        (tool.title ?? "").toLowerCase().includes(query) ||
        tool.nodes.some((node) => node.toLowerCase().includes(query)),
    );
  }, [view, query]);

  const enabledCount = view?.tools.filter((tool) => tool.enabled).length ?? 0;
  const isDefault = activeProfile === "default";
  const isUnsaved = activeProfile === "";

  const save = async () => {
    if (!view || busy || !name || reserved) return;
    const exists = view.profiles.includes(name);
    if (exists && !window.confirm(t("tools.replaceConfirm", { name }))) return;
    const ok = await run(exists ? { action: "save", name, replace: true } : { action: "save", name });
    if (ok) {
      setDraftName("");
      setNotice(t("tools.saved", { name }));
    }
  };

  const activate = async () => {
    if (!selectedProfile || selectedProfile === activeProfile) return;
    const ok = await run({ action: "activate", name: selectedProfile });
    if (ok) {
      setTargetProfile("");
      setNotice(t("tools.activated", { name: profileLabel(selectedProfile) }));
    }
  };

  if (loading && !view) return <LoadingState label={t("tools.loading")} />;

  return (
    <div className="nx-tools">
      <div className="nx-card">
        <div className="nx-card-head">
          <div className="nx-card-title">
            <Plug size={14} aria-hidden="true" />
            {t("tools.title")}
          </div>
          <button type="button" className="nx-btn is-sm is-icon" onClick={() => void load()} aria-label={t("common.refresh")}>
            <RefreshCw size={13} />
          </button>
        </div>

        <p className="nx-muted" style={{ margin: "0 0 12px" }}>{t("tools.intro")}</p>

        {error != null && (
          <div style={{ marginBottom: 12 }}>
            <ErrorBanner error={error} onRetry={() => void load()} />
          </div>
        )}
        {notice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{notice}</div>}

        {view && (
          <>
            <div className="nx-tools-summary">
              <span>
                {isUnsaved ? (
                  t("tools.currentProfileUnsaved")
                ) : isDefault ? (
                  t("tools.currentProfileDefault")
                ) : (
                  <>
                    {t("tools.currentProfile")} <strong>{profileLabel(activeProfile)}</strong>
                  </>
                )}
              </span>
              <span className="nx-muted">
                {t("tools.enabledCount", { enabled: enabledCount, total: view.tools.length })}
              </span>
            </div>

            <div className="nx-form-grid" style={{ marginBottom: 12 }}>
              <div className="nx-field">
                <label className="nx-field-label" htmlFor="tool-profile-select">
                  {t("tools.switchProfile")}
                </label>
                <div className="nx-row">
                  <select
                    id="tool-profile-select"
                    className="nx-select"
                    value={selectedProfile}
                    disabled={busy}
                    onChange={(e) => setTargetProfile(e.target.value === activeProfile ? "" : e.target.value)}
                  >
                    {!view.profiles.includes(activeProfile) && (
                      <option value="" disabled>{t("tools.unsavedOption")}</option>
                    )}
                    {view.profiles.map((profile) => (
                      <option key={profile} value={profile}>
                        {profileLabel(profile)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="nx-btn"
                    onClick={() => void activate()}
                    disabled={busy || !selectedProfile || selectedProfile === activeProfile}
                  >
                    {t("tools.activate")}
                  </button>
                </div>
              </div>

              <div className="nx-field">
                <label className="nx-field-label" htmlFor="tool-profile-name">
                  {t("tools.saveProfile")}
                </label>
                <div className="nx-row">
                  <input
                    id="tool-profile-name"
                    className="nx-input"
                    placeholder={t("tools.profileNamePlaceholder")}
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    aria-invalid={reserved}
                    aria-describedby={reserved ? "tool-profile-name-error" : undefined}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void save();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="nx-btn is-primary"
                    onClick={() => void save()}
                    disabled={busy || !name || reserved}
                  >
                    <Save size={13} aria-hidden="true" />
                    {t("common.save")}
                  </button>
                </div>
                {reserved && (
                  <div id="tool-profile-name-error" className="nx-field-hint" style={{ color: "var(--nx-danger)" }}>
                    {t("tools.reservedName")}
                  </div>
                )}
              </div>
            </div>

            <div className="nx-field-hint" style={{ marginBottom: 12 }}>{t("tools.allowListHint")}</div>

            <div className="nx-field" style={{ marginBottom: 8 }}>
              <label className="nx-field-label" htmlFor="tool-search">
                {t("tools.filter")}
              </label>
              <input
                id="tool-search"
                className="nx-input"
                type="search"
                placeholder={t("tools.searchPlaceholder")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>

            {visibleTools.length === 0 ? (
              <EmptyState title={t("tools.empty")} />
            ) : (
              <ul className="nx-tool-list" aria-label={t("tools.listLabel")}>
                {visibleTools.map((tool) => (
                  <ToolRow
                    key={tool.name}
                    tool={tool}
                    busy={busy}
                    onToggle={() => void run({ action: "toggle", name: tool.name, enabled: !tool.enabled })}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
