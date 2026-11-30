import { useEffect, useState } from "react";
import { Languages } from "lucide-react";
import { apiRequest, setCsrfToken } from "../api/client";
import type { SessionInfo } from "../api/types";
import { ErrorBanner } from "../components/StateViews";
import { useI18n } from "../i18n";

export function LoginPage({
  onLoggedIn,
}: {
  onLoggedIn: (session: SessionInfo) => void;
}) {
  const { t, toggleLocale } = useI18n();
  const [initialized, setInitialized] = useState<boolean | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let active = true;
    apiRequest<{ initialized?: boolean }>("/v1/auth/status", { skipUnauthorizedRedirect: true })
      .then((res) => {
        if (active) setInitialized(res.initialized !== false);
      })
      .catch(() => {
        if (active) setInitialized(true);
      });
    return () => { active = false; };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; session: SessionInfo }>("/v1/auth/login", {
        method: "POST",
        body: { username: username.trim(), password, remember_me: rememberMe },
        skipCsrf: true,
        skipUnauthorizedRedirect: true,
      });
      const csrf = res.session?.csrf_token || res.session?.csrfToken || null;
      setCsrfToken(csrf);
      onLoggedIn(res.session);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="nx-auth-wrap">
      <div className="nx-auth-card">
        <div className="nx-auth-top">
          <div className="nx-row" style={{ gap: 10 }}>
            <span className="nx-brand-mark" aria-hidden="true">N</span>
            <div>
              <div className="nx-brand-name">{t("app.name")}</div>
              <div className="nx-brand-edition">{t("app.edition")}</div>
            </div>
          </div>
          <button type="button" className="nx-btn is-sm is-ghost" onClick={toggleLocale}>
            <Languages size={14} />
            {t("common.lang.toggle")}
          </button>
        </div>

        <h1 style={{ margin: "0 0 4px", fontSize: 18, fontWeight: 650 }}>{t("auth.login.title")}</h1>
        <p className="nx-muted" style={{ margin: "0 0 18px" }}>{t("auth.login.subtitle")}</p>

        {initialized === false && (
          <div className="nx-alert is-warning" style={{ marginBottom: 14 }}>
            {t("auth.login.uninitialized")}
          </div>
        )}

        {error != null && (
          <div style={{ marginBottom: 14 }}>
            <ErrorBanner error={error} />
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="nx-field">
            <label className="nx-field-label" htmlFor="nx-login-user">{t("auth.login.username")}</label>
            <input
              id="nx-login-user"
              className="nx-input"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          <div className="nx-field">
            <label className="nx-field-label" htmlFor="nx-login-pass">{t("auth.login.password")}</label>
            <input
              id="nx-login-pass"
              className="nx-input"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <label className="nx-row" style={{ marginBottom: 16, cursor: "pointer", fontSize: 13 }}>
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
            />
            <span>{t("auth.login.remember")}</span>
          </label>

          <button type="submit" className="nx-btn is-primary" style={{ width: "100%" }} disabled={submitting}>
            {submitting ? t("auth.login.submitting") : t("auth.login.submit")}
          </button>
        </form>
      </div>
    </div>
  );
}
