import { useState } from "react";
import { ArrowLeft, Languages } from "lucide-react";
import { apiRequest, setCsrfToken } from "../api/client";
import { currentReturnTo } from "../auth-return";
import { ErrorBanner } from "../components/StateViews";
import { useI18n } from "../i18n";

export function ChangePasswordPage({
  forced,
  onCancel,
  onSuccess,
}: {
  forced: boolean;
  onCancel?: () => void;
  onSuccess: (returnTo: string) => void;
}) {
  const { t, toggleLocale } = useI18n();
  const [returnTo] = useState(() => currentReturnTo());
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    setError(null);

    if (next.length < 12) {
      setLocalError(t("auth.password.tooShort"));
      return;
    }
    if (next !== confirm) {
      setLocalError(t("auth.password.mismatch"));
      return;
    }

    setSubmitting(true);
    try {
      await apiRequest("/v1/auth/credential", {
        method: "POST",
        body: { current, next },
      });
      setCsrfToken(null);
      onSuccess(returnTo);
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
          {!forced && onCancel ? (
            <button type="button" className="nx-btn is-sm is-ghost" onClick={onCancel}>
              <ArrowLeft size={14} />
              {t("common.back")}
            </button>
          ) : (
            <span className="nx-brand-name">{t("app.name")}</span>
          )}
          <button type="button" className="nx-btn is-sm is-ghost" onClick={toggleLocale}>
            <Languages size={14} />
            {t("common.lang.toggle")}
          </button>
        </div>

        <h1 style={{ margin: "0 0 6px", fontSize: 18, fontWeight: 650 }}>{t("auth.password.title")}</h1>
        <p className="nx-muted" style={{ margin: "0 0 16px" }}>{t("auth.password.subtitle")}</p>

        {forced && (
          <div className="nx-alert is-warning" style={{ marginBottom: 14 }}>
            {t("auth.password.mustChange")}
          </div>
        )}

        {localError && (
          <div className="nx-alert is-error" style={{ marginBottom: 14 }}>
            {localError}
          </div>
        )}

        {error != null && (
          <div style={{ marginBottom: 14 }}>
            <ErrorBanner error={error} />
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="nx-field">
            <label className="nx-field-label" htmlFor="nx-pw-current">{t("auth.password.current")}</label>
            <input
              id="nx-pw-current"
              className="nx-input"
              type="password"
              autoComplete="current-password"
              required
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
            />
          </div>

          <div className="nx-field">
            <label className="nx-field-label" htmlFor="nx-pw-next">{t("auth.password.next")}</label>
            <input
              id="nx-pw-next"
              className="nx-input"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
          </div>

          <div className="nx-field">
            <label className="nx-field-label" htmlFor="nx-pw-confirm">{t("auth.password.confirm")}</label>
            <input
              id="nx-pw-confirm"
              className="nx-input"
              type="password"
              autoComplete="new-password"
              required
              minLength={12}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          </div>

          <button type="submit" className="nx-btn is-primary" style={{ width: "100%" }} disabled={submitting}>
            {submitting ? t("common.saving") : t("auth.password.submit")}
          </button>
        </form>
      </div>
    </div>
  );
}
