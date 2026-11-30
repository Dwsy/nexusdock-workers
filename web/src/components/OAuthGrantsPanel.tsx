import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import type { OAuthGrant } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "./StateViews";
import { StatusBadge } from "./StatusBadge";
import { useI18n, type MessageKey } from "../i18n";

function platformOf(userAgent: string): string {
  if (/\b(?:iPhone|iPad|iPod|iOS)\b/i.test(userAgent)) return "iOS";
  if (/\b(?:Macintosh|Mac OS X|macOS|Darwin)\b/i.test(userAgent)) return "macOS";
  if (/\bAndroid\b/i.test(userAgent)) return "Android";
  if (/\b(?:Windows|win32)\b/i.test(userAgent)) return "Windows";
  if (/\bLinux\b/i.test(userAgent)) return "Linux";
  return "";
}

export function OAuthGrantsPanel() {
  const { t, formatTime } = useI18n();
  const [items, setItems] = useState<OAuthGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [labelDraft, setLabelDraft] = useState("");
  const [pendingId, setPendingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ items?: OAuthGrant[] }>("/v1/settings/mcp/oauth-grants");
      setItems(res.items ?? []);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSaveLabel = async (grant: OAuthGrant) => {
    if (pendingId) return;
    setPendingId(grant.id);
    setError(null);
    setNotice(null);
    try {
      const label = labelDraft.trim();
      await apiRequest(`/v1/settings/mcp/oauth-grants/${encodeURIComponent(grant.id)}`, {
        method: "PATCH",
        body: { label },
      });
      setItems((prev) => prev.map((it) => (it.id === grant.id ? { ...it, label } : it)));
      setEditingId(null);
      setNotice(t("settings.oauth.saved"));
    } catch (err) {
      setError(err);
    } finally {
      setPendingId(null);
    }
  };

  const handleRevoke = async (grant: OAuthGrant) => {
    const displayName = grant.label || grant.client_name || t("settings.oauth.unnamed");
    if (pendingId || !window.confirm(t("settings.oauth.revokeConfirm", { name: displayName }))) return;
    setPendingId(grant.id);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/v1/settings/mcp/oauth-grants/${encodeURIComponent(grant.id)}`, {
        method: "DELETE",
      });
      setItems((prev) =>
        prev
          .map((it) => (it.id === grant.id ? { ...it, status: "revoked" as const } : it))
          .sort((a, b) => Number(b.status === "active") - Number(a.status === "active")),
      );
      setNotice(t("settings.oauth.revoked"));
    } catch (err) {
      setError(err);
    } finally {
      setPendingId(null);
    }
  };

  return (
    <section className="nx-card" data-component="oauth-grants-panel">
      <div className="nx-card-head">
        <h2 className="nx-card-title">{t("settings.oauth.title")}</h2>
        <button type="button" className="nx-btn is-sm" onClick={() => void load()} disabled={loading || !!pendingId}>
          <RefreshCw size={13} />
          {t("common.refresh")}
        </button>
      </div>

      {notice && <div className="nx-alert is-success" style={{ marginBottom: 12 }}>{notice}</div>}
      {error != null && <div style={{ marginBottom: 12 }}><ErrorBanner error={error} onRetry={() => void load()} /></div>}

      {loading ? (
        <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState title={t("settings.oauth.empty")} />
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {items.map((grant) => {
            const name = grant.label || grant.client_name || t("settings.oauth.unnamed");
            const platform = platformOf(grant.user_agent);
            const subtitle = [grant.label ? grant.client_name : "", platform].filter(Boolean).join(" · ");
            const isEditing = editingId === grant.id;
            const isBusy = pendingId === grant.id;
            const statusKey = `settings.oauth.status.${grant.status}` as MessageKey;

            return (
              <div
                key={grant.id}
                style={{
                  border: "1px solid var(--nx-line)",
                  borderRadius: "var(--nx-radius-sm)",
                  padding: "12px 14px",
                  background: "var(--nx-surface-soft)",
                }}
              >
                <div className="nx-row-between" style={{ marginBottom: 6 }}>
                  <div>
                    <div style={{ fontWeight: 600 }}>{name}</div>
                    {subtitle && <div className="nx-muted">{subtitle}</div>}
                  </div>
                  <StatusBadge status={grant.status} label={t(statusKey)} />
                </div>

                <dl className="nx-kv" style={{ marginBottom: 10 }}>
                  <div>
                    <dt>{t("settings.oauth.created")}</dt>
                    <dd>{formatTime(grant.created_at)}</dd>
                  </div>
                  <div>
                    <dt>{t("settings.oauth.seen")}</dt>
                    <dd>{formatTime(grant.last_seen_at)}</dd>
                  </div>
                  {grant.resource && (
                    <div>
                      <dt>{t("settings.oauth.resource")}</dt>
                      <dd className="nx-mono">{grant.resource}</dd>
                    </div>
                  )}
                </dl>

                {grant.user_agent ? (
                  <details style={{ marginBottom: 10, fontSize: 12.5 }}>
                    <summary className="nx-muted" style={{ cursor: "pointer" }}>
                      User-Agent · {grant.user_agent_source === "mcp" ? t("settings.oauth.mcpAgent") : t("settings.oauth.tokenAgent")}
                    </summary>
                    <code style={{ display: "block", marginTop: 4, wordBreak: "break-all" }}>{grant.user_agent}</code>
                  </details>
                ) : (
                  <div className="nx-muted" style={{ marginBottom: 10 }}>{t("settings.oauth.noAgent")}</div>
                )}

                {isEditing ? (
                  <form
                    className="nx-row"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleSaveLabel(grant);
                    }}
                  >
                    <input
                      className="nx-input"
                      style={{ flex: 1, minWidth: 180 }}
                      maxLength={80}
                      placeholder={t("settings.oauth.label")}
                      value={labelDraft}
                      onChange={(e) => setLabelDraft(e.target.value)}
                      disabled={isBusy}
                    />
                    <button type="submit" className="nx-btn is-sm is-primary" disabled={isBusy}>
                      {t("common.save")}
                    </button>
                    <button
                      type="button"
                      className="nx-btn is-sm"
                      onClick={() => setEditingId(null)}
                      disabled={isBusy}
                    >
                      {t("common.cancel")}
                    </button>
                  </form>
                ) : (
                  <div className="nx-row">
                    <button
                      type="button"
                      className="nx-btn is-sm"
                      disabled={isBusy}
                      onClick={() => {
                        setEditingId(grant.id);
                        setLabelDraft(grant.label || "");
                      }}
                    >
                      {t("settings.oauth.editLabel")}
                    </button>
                    {grant.status === "active" && (
                      <button
                        type="button"
                        className="nx-btn is-sm is-danger"
                        disabled={isBusy}
                        onClick={() => void handleRevoke(grant)}
                      >
                        {t("settings.oauth.revoke")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
