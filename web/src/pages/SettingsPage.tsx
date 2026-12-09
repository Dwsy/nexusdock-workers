import { useCallback, useEffect, useState } from "react";
import { KeyRound, Monitor, Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { apiRequest } from "../api/client";
import type {
  AiSettings,
  EmbeddingStatus,
  McpSettings,
  NodeRecord,
  NodeSettingsView,
  PairingCodeResponse,
  SessionInfo,
  UserSessionRecord,
} from "../api/types";
import { OAuthGrantsPanel } from "../components/OAuthGrantsPanel";
import { CopyButton, EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

type SettingsTab = "account" | "mcp" | "ai" | "nodes";

export function SettingsPage({
  session,
  nodes,
  onNodesChanged,
  onChangePassword,
}: {
  session: SessionInfo;
  nodes: NodeRecord[];
  onNodesChanged: () => Promise<void>;
  onChangePassword: () => void;
}) {
  const { t, formatTime } = useI18n();
  const [tab, setTab] = useState<SettingsTab>("account");

  // Account & sessions
  const [sessions, setSessions] = useState<UserSessionRecord[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<unknown>(null);
  const [accountNotice, setAccountNotice] = useState<string | null>(null);

  // MCP settings
  const [mcpSettings, setMcpSettings] = useState<McpSettings | null>(null);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpError, setMcpError] = useState<unknown>(null);
  const [mcpNotice, setMcpNotice] = useState<string | null>(null);

  // AI settings
  const [ai, setAi] = useState<AiSettings | null>(null);
  const [embStatus, setEmbStatus] = useState<EmbeddingStatus | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiSaving, setAiSaving] = useState(false);
  const [aiError, setAiError] = useState<unknown>(null);
  const [aiNotice, setAiNotice] = useState<string | null>(null);
  const [testingTarget, setTestingTarget] = useState<"embedding" | "stage3" | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; latency_ms?: number } | null>(null);

  // Nodes
  const [pairing, setPairing] = useState<PairingCodeResponse["pairing"] | null>(null);
  const [nodesError, setNodesError] = useState<unknown>(null);
  const [nodesNotice, setNodesNotice] = useState<string | null>(null);

  // Default node
  const [nodeSettings, setNodeSettings] = useState<NodeSettingsView | null>(null);
  const [defaultNodeDraft, setDefaultNodeDraft] = useState("");
  const [defaultNodeSaving, setDefaultNodeSaving] = useState(false);
  const [defaultNodeError, setDefaultNodeError] = useState<unknown>(null);
  const [defaultNodeNotice, setDefaultNodeNotice] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      const res = await apiRequest<{ items?: UserSessionRecord[] }>("/v1/auth/sessions");
      setSessions(res.items ?? []);
    } catch (err) {
      setSessionsError(err);
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  const loadMcp = useCallback(async () => {
    setMcpLoading(true);
    setMcpError(null);
    try {
      const res = await apiRequest<McpSettings>("/v1/settings/mcp");
      setMcpSettings(res);
    } catch (err) {
      setMcpError(err);
    } finally {
      setMcpLoading(false);
    }
  }, []);

  const loadAi = useCallback(async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const [settingsRes, statusRes] = await Promise.all([
        apiRequest<AiSettings>("/v1/settings/ai"),
        apiRequest<EmbeddingStatus>("/v1/embeddings/status"),
      ]);
      setAi({
        embedding: { ...settingsRes.embedding, api_key: "" },
        stage3: { ...settingsRes.stage3, api_key: "" },
      });
      setEmbStatus(statusRes);
    } catch (err) {
      setAiError(err);
    } finally {
      setAiLoading(false);
    }
  }, []);

  const loadNodeSettings = useCallback(async () => {
    setDefaultNodeError(null);
    try {
      const res = await apiRequest<NodeSettingsView>("/v1/settings/nodes");
      setNodeSettings(res);
      setDefaultNodeDraft(res.default_node_id ?? "");
    } catch (err) {
      setDefaultNodeError(err);
    }
  }, []);

  useEffect(() => {
    if (tab === "account") void loadSessions();
    if (tab === "mcp") void loadMcp();
    if (tab === "ai") void loadAi();
    if (tab === "nodes") void loadNodeSettings();
  }, [tab, loadSessions, loadMcp, loadAi, loadNodeSettings]);

  const handleLogoutOthers = async () => {
    setSessionsError(null);
    setAccountNotice(null);
    try {
      await apiRequest("/v1/auth/sessions/logout-others", { method: "POST" });
      setAccountNotice(t("settings.account.logoutOthersDone"));
      await loadSessions();
    } catch (err) {
      setSessionsError(err);
    }
  };

  const handleRevokeSession = async (id: string) => {
    setSessionsError(null);
    setAccountNotice(null);
    try {
      await apiRequest(`/v1/auth/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      setAccountNotice(t("settings.account.revoked"));
      await loadSessions();
    } catch (err) {
      setSessionsError(err);
    }
  };

  const handleToggleMcpApps = async (enabled: boolean) => {
    setMcpError(null);
    setMcpNotice(null);
    try {
      const res = await apiRequest<{ mcp_apps_enabled: boolean }>("/v1/settings/mcp", {
        method: "PUT",
        body: { mcp_apps_enabled: enabled },
      });
      setMcpSettings((prev) => (prev ? { ...prev, mcp_apps_enabled: res.mcp_apps_enabled } : prev));
      setMcpNotice(t("settings.mcp.appsSaved"));
    } catch (err) {
      setMcpError(err);
    }
  };

  const handleResetMcpToken = async () => {
    if (!window.confirm(t("settings.mcp.resetTokenConfirm"))) return;
    setMcpError(null);
    setMcpNotice(null);
    try {
      const res = await apiRequest<{ token: string }>("/v1/settings/mcp-token/reset", { method: "POST" });
      setMcpSettings((prev) => (prev ? { ...prev, token: res.token } : prev));
      setMcpNotice(t("settings.mcp.tokenResetDone"));
    } catch (err) {
      setMcpError(err);
    }
  };

  const handleSaveAi = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ai || aiSaving) return;
    setAiSaving(true);
    setAiError(null);
    setAiNotice(null);
    try {
      const payload: Record<string, unknown> = {
        embedding: {
          enabled: ai.embedding.enabled,
          endpoint: ai.embedding.endpoint,
          model: ai.embedding.model,
          timeout_seconds: Number(ai.embedding.timeout_seconds) || 30,
          ...(ai.embedding.api_key ? { api_key: ai.embedding.api_key } : {}),
        },
        stage3: {
          enabled: ai.stage3.enabled,
          endpoint: ai.stage3.endpoint,
          model: ai.stage3.model,
          timeout_seconds: Number(ai.stage3.timeout_seconds) || 30,
          interval_minutes: Number(ai.stage3.interval_minutes) || 360,
          ...(ai.stage3.api_key ? { api_key: ai.stage3.api_key } : {}),
        },
      };
      await apiRequest("/v1/settings/ai", { method: "PUT", body: payload });
      setAiNotice(t("settings.ai.saved"));
      await loadAi();
    } catch (err) {
      setAiError(err);
    } finally {
      setAiSaving(false);
    }
  };

  const handleTestAi = async (target: "embedding" | "stage3") => {
    setTestingTarget(target);
    setTestResult(null);
    setAiError(null);
    try {
      const res = await apiRequest<{ ok: boolean; message: string; latency_ms?: number }>(
        `/v1/settings/ai/test/${target}`,
        { method: "POST" },
      );
      setTestResult(res);
    } catch (err) {
      setAiError(err);
    } finally {
      setTestingTarget(null);
    }
  };

  const handleSaveDefaultNode = async () => {
    if (defaultNodeSaving) return;
    setDefaultNodeSaving(true);
    setDefaultNodeError(null);
    setDefaultNodeNotice(null);
    try {
      const res = await apiRequest<NodeSettingsView>("/v1/settings/nodes", {
        method: "POST",
        body: { default_node_id: defaultNodeDraft },
      });
      setNodeSettings(res);
      setDefaultNodeDraft(res.default_node_id ?? "");
      setDefaultNodeNotice(t("settings.nodes.defaultSaved"));
    } catch (err) {
      setDefaultNodeError(err);
    } finally {
      setDefaultNodeSaving(false);
    }
  };

  const handleCreatePairing = async () => {
    setNodesError(null);
    setNodesNotice(null);
    try {
      const res = await apiRequest<PairingCodeResponse>("/v1/runtime/nodes/pairing-codes", {
        method: "POST",
      });
      setPairing(res.pairing);
    } catch (err) {
      setNodesError(err);
    }
  };

  const handleRenameNode = async (node: NodeRecord) => {
    const next = window.prompt(t("settings.nodes.rename"), node.name);
    if (!next || next.trim() === node.name) return;
    setNodesError(null);
    setNodesNotice(null);
    try {
      await apiRequest(`/v1/runtime/nodes/${encodeURIComponent(node.id)}`, {
        method: "PATCH",
        body: { name: next.trim() },
      });
      setNodesNotice(t("settings.nodes.updated"));
      await onNodesChanged();
    } catch (err) {
      setNodesError(err);
    }
  };

  const handleToggleNode = async (node: NodeRecord) => {
    setNodesError(null);
    setNodesNotice(null);
    try {
      await apiRequest(`/v1/runtime/nodes/${encodeURIComponent(node.id)}`, {
        method: "PATCH",
        body: { enabled: !node.enabled },
      });
      setNodesNotice(t("settings.nodes.updated"));
      await onNodesChanged();
    } catch (err) {
      setNodesError(err);
    }
  };

  const handleDeleteNode = async (node: NodeRecord) => {
    if (!window.confirm(t("settings.nodes.deleteConfirm", { name: node.name || node.id }))) return;
    setNodesError(null);
    setNodesNotice(null);
    try {
      await apiRequest(`/v1/runtime/nodes/${encodeURIComponent(node.id)}`, { method: "DELETE" });
      setNodesNotice(t("settings.nodes.deleted"));
      await onNodesChanged();
    } catch (err) {
      setNodesError(err);
    }
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div>
      <div className="nx-tabs">
        <button type="button" className={`nx-tab ${tab === "account" ? "is-active" : ""}`} onClick={() => setTab("account")}>
          {t("settings.tab.account")}
        </button>
        <button type="button" className={`nx-tab ${tab === "mcp" ? "is-active" : ""}`} onClick={() => setTab("mcp")}>
          {t("settings.tab.mcp")}
        </button>
        <button type="button" className={`nx-tab ${tab === "ai" ? "is-active" : ""}`} onClick={() => setTab("ai")}>
          {t("settings.tab.ai")}
        </button>
        <button type="button" className={`nx-tab ${tab === "nodes" ? "is-active" : ""}`} onClick={() => setTab("nodes")}>
          {t("settings.tab.nodes")} ({nodes.length})
        </button>
      </div>

      {tab === "account" && (
        <div>
          <section className="nx-card">
            <div className="nx-card-head">
              <h2 className="nx-card-title">{t("settings.account.profile")}</h2>
              <button type="button" className="nx-btn is-sm" onClick={onChangePassword}>
                <KeyRound size={13} />
                {t("nav.changePassword")}
              </button>
            </div>
            <dl className="nx-kv">
              <div><dt>{t("auth.login.username")}</dt><dd className="nx-mono">{session.username}</dd></div>
              <div><dt>Display Name</dt><dd>{session.displayName || session.display_name || t("common.unknown")}</dd></div>
            </dl>
          </section>

          <section className="nx-card">
            <div className="nx-card-head">
              <h2 className="nx-card-title">{t("settings.account.sessions")}</h2>
              <div className="nx-row">
                <button type="button" className="nx-btn is-sm" onClick={() => void loadSessions()}>
                  <RefreshCw size={13} />
                  {t("common.refresh")}
                </button>
                <button type="button" className="nx-btn is-sm is-danger" onClick={() => void handleLogoutOthers()}>
                  {t("settings.account.logoutOthers")}
                </button>
              </div>
            </div>

            {accountNotice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{accountNotice}</div>}
            {sessionsError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={sessionsError} onRetry={() => void loadSessions()} /></div>}

            {sessionsLoading ? (
              <LoadingState />
            ) : sessions.length === 0 ? (
              <EmptyState title={t("settings.account.emptySessions")} />
            ) : (
              <div className="nx-table-wrap">
                <table className="nx-table">
                  <thead>
                    <tr>
                      <th>{t("settings.account.ip")}</th>
                      <th>{t("settings.account.agent")}</th>
                      <th>{t("settings.account.lastSeen")}</th>
                      <th>{t("settings.account.expires")}</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((s) => (
                      <tr key={s.id}>
                        <td className="nx-mono">{s.ip_prefix || t("common.unknown")}</td>
                        <td>{s.user_agent_summary || t("common.unknown")}</td>
                        <td className="nx-mono">{formatTime(s.last_seen_at)}</td>
                        <td className="nx-mono">{formatTime(s.absolute_expires_at)}</td>
                        <td style={{ textAlign: "right" }}>
                          <button type="button" className="nx-btn is-sm is-danger" onClick={() => void handleRevokeSession(s.id)}>
                            {t("settings.account.revoke")}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {tab === "mcp" && (
        <div>
          <section className="nx-card">
            <div className="nx-card-head">
              <h2 className="nx-card-title">{t("settings.mcp.endpointTitle")}</h2>
              <button type="button" className="nx-btn is-sm" onClick={() => void loadMcp()}>
                <RefreshCw size={13} />
                {t("common.refresh")}
              </button>
            </div>

            {mcpNotice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{mcpNotice}</div>}
            {mcpError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={mcpError} onRetry={() => void loadMcp()} /></div>}

            {mcpLoading && !mcpSettings ? (
              <LoadingState />
            ) : (
              <div>
                <div className="nx-field">
                  <div className="nx-field-label">{t("settings.mcp.standardUrl")}</div>
                  <div className="nx-row">
                    <code className="nx-input nx-mono" style={{ flex: 1, display: "flex", alignItems: "center" }}>{origin}/mcp</code>
                    <CopyButton text={`${origin}/mcp`} />
                  </div>
                </div>

                <div className="nx-field">
                  <div className="nx-field-label">{t("settings.mcp.manualUrl")}</div>
                  <div className="nx-row">
                    <code className="nx-input nx-mono" style={{ flex: 1, display: "flex", alignItems: "center" }}>{origin}/mcp/manual</code>
                    <CopyButton text={`${origin}/mcp/manual`} />
                  </div>
                </div>

                {mcpSettings && (
                  <>
                    <div className="nx-field">
                      <div className="nx-field-label">{t("settings.mcp.token")}</div>
                      <div className="nx-row">
                        <code className="nx-input nx-mono" style={{ flex: 1, display: "flex", alignItems: "center", overflow: "hidden" }}>
                          {mcpSettings.token}
                        </code>
                        <CopyButton text={mcpSettings.token} />
                        <button type="button" className="nx-btn is-sm is-danger" onClick={() => void handleResetMcpToken()}>
                          {t("settings.mcp.resetToken")}
                        </button>
                      </div>
                    </div>

                    <label className="nx-row" style={{ cursor: "pointer", marginTop: 8 }}>
                      <input
                        type="checkbox"
                        checked={mcpSettings.mcp_apps_enabled}
                        onChange={(e) => void handleToggleMcpApps(e.target.checked)}
                      />
                      <span>{t("settings.mcp.appsEnabled")}</span>
                    </label>
                  </>
                )}
              </div>
            )}
          </section>

          <OAuthGrantsPanel />
        </div>
      )}

      {tab === "ai" && (
        <div>
          <div className="nx-alert is-info" style={{ marginBottom: 14 }}>
            {t("settings.ai.workersNote")}
            {embStatus && (
              <div className="nx-mono" style={{ marginTop: 4, fontSize: 12 }}>
                {t("settings.ai.currentMode")}: {embStatus.mode}
              </div>
            )}
          </div>

          {aiNotice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{aiNotice}</div>}
          {aiError != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={aiError} onRetry={() => void loadAi()} /></div>}
          {testResult && (
            <div className={`nx-alert ${testResult.ok ? "is-success" : "is-error"}`} style={{ marginBottom: 12 }}>
              {testResult.message}
              {testResult.latency_ms != null ? ` (${testResult.latency_ms} ms)` : ""}
            </div>
          )}

          {aiLoading || !ai ? (
            <LoadingState />
          ) : (
            <form onSubmit={(e) => void handleSaveAi(e)}>
              <section className="nx-card">
                <div className="nx-card-head">
                  <h2 className="nx-card-title">{t("settings.ai.embeddingTitle")}</h2>
                  <button
                    type="button"
                    className="nx-btn is-sm"
                    disabled={testingTarget === "embedding"}
                    onClick={() => void handleTestAi("embedding")}
                  >
                    {testingTarget === "embedding" ? t("settings.ai.testing") : t("settings.ai.test")}
                  </button>
                </div>

                <label className="nx-row" style={{ marginBottom: 12, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={ai.embedding.enabled}
                    onChange={(e) => setAi({ ...ai, embedding: { ...ai.embedding, enabled: e.target.checked } })}
                  />
                  <span>{t("settings.ai.enabled")}</span>
                </label>

                <div className="nx-form-grid">
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.endpoint")}</label>
                    <input
                      className="nx-input nx-mono"
                      value={ai.embedding.endpoint}
                      onChange={(e) => setAi({ ...ai, embedding: { ...ai.embedding, endpoint: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.model")}</label>
                    <input
                      className="nx-input nx-mono"
                      value={ai.embedding.model}
                      onChange={(e) => setAi({ ...ai, embedding: { ...ai.embedding, model: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">
                      {t("settings.ai.apiKey")}
                      {ai.embedding.has_key && <span className="nx-muted"> · {t("settings.ai.keyConfigured")}</span>}
                    </label>
                    <input
                      className="nx-input nx-mono"
                      type="password"
                      value={ai.embedding.api_key ?? ""}
                      onChange={(e) => setAi({ ...ai, embedding: { ...ai.embedding, api_key: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.timeout")}</label>
                    <input
                      className="nx-input nx-mono"
                      type="number"
                      min={1}
                      value={ai.embedding.timeout_seconds}
                      onChange={(e) => setAi({ ...ai, embedding: { ...ai.embedding, timeout_seconds: Number(e.target.value) } })}
                    />
                  </div>
                </div>
              </section>

              <section className="nx-card">
                <div className="nx-card-head">
                  <h2 className="nx-card-title">{t("settings.ai.stage3Title")}</h2>
                  <button
                    type="button"
                    className="nx-btn is-sm"
                    disabled={testingTarget === "stage3"}
                    onClick={() => void handleTestAi("stage3")}
                  >
                    {testingTarget === "stage3" ? t("settings.ai.testing") : t("settings.ai.test")}
                  </button>
                </div>

                <label className="nx-row" style={{ marginBottom: 12, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={ai.stage3.enabled}
                    onChange={(e) => setAi({ ...ai, stage3: { ...ai.stage3, enabled: e.target.checked } })}
                  />
                  <span>{t("settings.ai.enabled")}</span>
                </label>

                <div className="nx-form-grid">
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.endpoint")}</label>
                    <input
                      className="nx-input nx-mono"
                      value={ai.stage3.endpoint}
                      onChange={(e) => setAi({ ...ai, stage3: { ...ai.stage3, endpoint: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.model")}</label>
                    <input
                      className="nx-input nx-mono"
                      value={ai.stage3.model}
                      onChange={(e) => setAi({ ...ai, stage3: { ...ai.stage3, model: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">
                      {t("settings.ai.apiKey")}
                      {ai.stage3.has_key && <span className="nx-muted"> · {t("settings.ai.keyConfigured")}</span>}
                    </label>
                    <input
                      className="nx-input nx-mono"
                      type="password"
                      value={ai.stage3.api_key ?? ""}
                      onChange={(e) => setAi({ ...ai, stage3: { ...ai.stage3, api_key: e.target.value } })}
                    />
                  </div>
                  <div className="nx-field">
                    <label className="nx-field-label">{t("settings.ai.interval")}</label>
                    <input
                      className="nx-input nx-mono"
                      type="number"
                      min={1}
                      value={ai.stage3.interval_minutes}
                      onChange={(e) => setAi({ ...ai, stage3: { ...ai.stage3, interval_minutes: Number(e.target.value) } })}
                    />
                  </div>
                </div>
              </section>

              <div className="nx-row" style={{ marginTop: 14, justifyContent: "flex-end" }}>
                <button type="submit" className="nx-btn is-primary" disabled={aiSaving}>
                  <Save size={14} />
                  {aiSaving ? t("common.saving") : t("common.save")}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {tab === "nodes" && (
        <div>
          <section className="nx-card" aria-labelledby="default-node-title">
            <div className="nx-card-head">
              <h2 className="nx-card-title" id="default-node-title">{t("settings.nodes.defaultTitle")}</h2>
              <button type="button" className="nx-btn is-sm" onClick={() => void loadNodeSettings()}>
                <RefreshCw size={13} />
                {t("common.refresh")}
              </button>
            </div>

            <p className="nx-muted" style={{ marginBottom: 12 }}>{t("settings.nodes.defaultHint")}</p>

            {defaultNodeNotice && <div className="nx-alert is-success" role="status">{defaultNodeNotice}</div>}
            {defaultNodeError != null && <ErrorBanner error={defaultNodeError} onRetry={() => void loadNodeSettings()} />}

            <div className="nx-field">
              <label className="nx-field-label" htmlFor="default-node-select">{t("settings.nodes.defaultLabel")}</label>
              <div className="nx-row">
                <select
                  id="default-node-select"
                  className="nx-select"
                  value={defaultNodeDraft}
                  disabled={defaultNodeSaving}
                  onChange={(e) => setDefaultNodeDraft(e.target.value)}
                >
                  <option value="">{t("settings.nodes.defaultNone")}</option>
                  {(nodeSettings?.nodes ?? []).map((n) => (
                    <option key={n.node_id} value={n.node_id}>
                      {n.name || t("settings.nodes.unnamed")} (#{n.node_id})
                    </option>
                  ))}
                </select>
                <button type="button" className="nx-btn is-sm is-primary" disabled={defaultNodeSaving} onClick={() => void handleSaveDefaultNode()}>
                  <Save size={13} />
                  {defaultNodeSaving ? t("common.saving") : t("common.save")}
                </button>
              </div>
            </div>
          </section>

          <section className="nx-card nx-node-settings" aria-labelledby="node-settings-title">
          <div className="nx-card-head nx-node-settings-head">
            <div>
              <h2 className="nx-card-title" id="node-settings-title">{t("settings.nodes.title")}</h2>
              <p className="nx-muted">{t("overview.nodesSub", { online: nodes.filter((node) => node.online).length, total: nodes.length })}</p>
            </div>
            <div className="nx-row">
              <button type="button" className="nx-btn is-sm" onClick={() => void onNodesChanged()}>
                <RefreshCw size={13} />
                {t("common.refresh")}
              </button>
              <button type="button" className="nx-btn is-sm is-primary" onClick={() => void handleCreatePairing()}>
                <Plus size={13} />
                {t("settings.nodes.createPairing")}
              </button>
            </div>
          </div>

          {nodesNotice && <div className="nx-alert is-success" role="status">{nodesNotice}</div>}
          {nodesError != null && <ErrorBanner error={nodesError} />}

          {pairing && (
            <div className="nx-alert is-info nx-node-pairing">
              <strong>{t("settings.nodes.pairingCreated")}</strong>
              <div className="nx-row">
                <code>{pairing.code}</code>
                <CopyButton text={pairing.code} />
                <span>{t("settings.nodes.expiresAt")}: {formatTime(pairing.expires_at)}</span>
              </div>
            </div>
          )}

          {nodes.length === 0 ? (
            <EmptyState title={t("settings.nodes.empty")} />
          ) : (
            <ul className="nx-node-list" role="list">
              {nodes.map((node) => (
                <li key={node.id} className="nx-node-entry">
                  <div className="nx-node-identity">
                    <span className="nx-node-icon"><Monitor size={19} aria-hidden="true" /></span>
                    <div>
                      <div className="nx-row nx-node-name-row">
                        <h3>{node.name || t("settings.nodes.unnamed")}</h3>
                        <StatusBadge status={node.online ? "online" : "offline"} label={t(node.online ? "common.online" : "common.offline")} />
                        {!node.enabled && <StatusBadge status="disabled" label={t("common.disabled")} />}
                      </div>
                      <div className="nx-muted nx-node-id">{t("settings.nodes.id")} <code>{node.id}</code></div>
                    </div>
                  </div>
                  <dl className="nx-kv nx-node-meta">
                    <div>
                      <dt>{t("settings.nodes.platform")}</dt>
                      <dd className="nx-mono">{[node.os, node.arch].filter(Boolean).join(" / ") || t("common.unknown")}</dd>
                    </div>
                    <div>
                      <dt>{t("settings.nodes.version")}</dt>
                      <dd className="nx-mono">{node.version || t("common.unknown")}</dd>
                    </div>
                    <div className="nx-node-heartbeat">
                      <dt>{t("settings.nodes.lastHeartbeat")}</dt>
                      <dd>{formatTime(node.last_heartbeat_at)}</dd>
                    </div>
                  </dl>
                  <div className="nx-row nx-node-actions">
                    <button type="button" className="nx-btn is-sm" onClick={() => void handleRenameNode(node)}>
                      {t("settings.nodes.rename")}
                    </button>
                    <button type="button" className="nx-btn is-sm" onClick={() => void handleToggleNode(node)}>
                      {t(node.enabled ? "settings.nodes.disable" : "settings.nodes.enable")}
                    </button>
                    <button type="button" className="nx-btn is-sm is-danger" aria-label={t("settings.nodes.delete")} title={t("settings.nodes.delete")} onClick={() => void handleDeleteNode(node)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
        </div>
      )}
    </div>
  );
}
