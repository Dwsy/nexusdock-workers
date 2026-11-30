import { useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { ApiError } from "../api/client";
import { useI18n } from "../i18n";

export function LoadingState({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <div className="nx-state-box" role="status" aria-live="polite">
      <div className="nx-spinner" aria-hidden="true" />
      <span>{label ?? t("common.loading")}</span>
    </div>
  );
}

export function EmptyState({
  title,
  action,
}: {
  title?: string;
  action?: React.ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="nx-state-box">
      <div className="nx-state-title">{title ?? t("common.empty")}</div>
      {action}
    </div>
  );
}

export function ErrorBanner({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  if (!error) return null;

  const isApi = error instanceof ApiError;
  const code = isApi ? error.code : "ERROR";
  const message = error instanceof Error ? error.message : String(error);
  const requestId = isApi ? error.requestId : undefined;

  return (
    <div className="nx-alert is-error" role="alert">
      <div className="nx-row-between">
        <div>
          <strong className="nx-mono" style={{ marginRight: 8 }}>{code}</strong>
          <span>{message}</span>
        </div>
        {onRetry && (
          <button type="button" className="nx-btn is-sm" onClick={onRetry}>
            <RefreshCw size={13} />
            {t("common.retry")}
          </button>
        )}
      </div>
      {requestId && (
        <div className="nx-mono" style={{ fontSize: 11.5, opacity: 0.85 }}>
          {t("common.requestId")}: {requestId}
        </div>
      )}
    </div>
  );
}

export function CopyButton({ text, label }: { text: string; label?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <button type="button" className="nx-btn is-sm" onClick={() => void handleCopy()}>
      {copied ? <Check size={13} /> : <Copy size={13} />}
      {copied ? t("common.copied") : (label ?? t("common.copy"))}
    </button>
  );
}
