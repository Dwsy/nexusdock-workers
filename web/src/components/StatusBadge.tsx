export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info";

const TONE_BY_STATUS: Record<string, BadgeTone> = {
  online: "success",
  active: "success",
  verified: "success",
  healthy: "success",
  ok: "success",
  completed: "success",
  enabled: "success",
  provisional: "info",
  in_progress: "info",
  pending: "neutral",
  warning: "warning",
  expired: "warning",
  quarantine: "warning",
  blocked: "warning",
  offline: "neutral",
  retired: "neutral",
  disabled: "neutral",
  revoked: "danger",
  failed: "danger",
  error: "danger",
};

export function StatusBadge({
  status,
  label,
  tone,
}: {
  status?: string;
  label?: string;
  tone?: BadgeTone;
}) {
  const resolved = tone ?? (status ? TONE_BY_STATUS[status.toLowerCase()] ?? "neutral" : "neutral");
  const cls = resolved === "neutral" ? "nx-badge" : `nx-badge is-${resolved}`;
  return <span className={cls}>{label ?? status ?? "—"}</span>;
}
