import { useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, RefreshCw } from "lucide-react";
import { apiRequest } from "../api/client";
import { parseDiagnosticCalls } from "../api/diagnostics";
import type { NodeRecord } from "../api/types";
import { EmptyState, ErrorBanner, LoadingState } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import { useI18n } from "../i18n";

type Calls = ReturnType<typeof parseDiagnosticCalls>;
type LoadState = { kind: "loading" } | { kind: "ready"; calls: Calls } | { kind: "error"; error: unknown };

function OutcomeBadge({ success }: { success?: boolean }) {
  const { t } = useI18n();
  if (success === undefined) return <StatusBadge label={t("diagnostics.unknownStatus")} />;
  return <StatusBadge status={success ? "ok" : "failed"} label={t(success ? "diagnostics.succeeded" : "diagnostics.failed")} />;
}

export function DiagnosticsPage({ node }: { node: NodeRecord | null }) {
  const { t } = useI18n();
  if (!node) return <EmptyState title={t("common.noNodes")} />;
  if (!node.online) return <div className="nx-alert is-warning">{t("common.nodeOfflineHint")}</div>;
  return <DiagnosticCalls key={node.id} nodeId={node.id} />;
}

function DiagnosticCalls({ nodeId }: { nodeId: string }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [selected, setSelected] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    apiRequest<unknown>(`/v1/runtime/nodes/${encodeURIComponent(nodeId)}/diagnostics`, { signal: controller.signal })
      .then((payload) => {
        if (!controller.signal.aborted) setState({ kind: "ready", calls: parseDiagnosticCalls(payload) });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setState({ kind: "error", error });
      });
    return () => controller.abort();
  }, [nodeId, revision]);

  const refresh = () => {
    setSelected(null);
    setState({ kind: "loading" });
    setRevision((previous) => previous + 1);
  };

  const calls = state.kind === "ready" ? state.calls : [];
  const call = selected === null ? undefined : calls[selected];
  const formatMs = new Intl.NumberFormat(locale, { style: "unit", unit: "millisecond", maximumFractionDigits: 2 });
  const formatStartedAt = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" });
  const duration = (value: number | undefined) => value === undefined ? t("common.unknown") : formatMs.format(value);
  const startedAt = (value: string | undefined) => {
    const time = value ? Date.parse(value) : NaN;
    return Number.isFinite(time) ? <time dateTime={value}>{formatStartedAt.format(time)}</time> : t("common.unknown");
  };
  const toolName = (tool: string | undefined) => tool || t("diagnostics.unknownTool");

  return (
    <div className={`nx-split nx-diagnostics ${call ? "has-selection" : ""}`}>
      <section className="nx-master" aria-labelledby="diagnostic-calls-title">
        <div className="nx-master-head">
          <div className="nx-row-between">
            <div>
              <h2 className="nx-card-title" id="diagnostic-calls-title">{t("diagnostics.recentCalls")}</h2>
              {state.kind === "ready" && <div className="nx-muted">{t("diagnostics.callCount", { count: calls.length })}</div>}
            </div>
            <button type="button" className="nx-btn is-sm" onClick={refresh} disabled={state.kind === "loading"}>
              <RefreshCw size={13} />
              {t("common.refresh")}
            </button>
          </div>
        </div>

        {state.kind === "loading" ? (
          <LoadingState />
        ) : state.kind === "error" ? (
          <div className="nx-diagnostics-error"><ErrorBanner error={state.error} onRetry={refresh} /></div>
        ) : calls.length === 0 ? (
          <EmptyState title={t("diagnostics.empty")} />
        ) : (
          <ul className="nx-master-list">
            {calls.map((item, index) => (
              <li key={index}>
                <button
                  type="button"
                  className={`nx-list-row ${selected === index ? "is-selected" : ""}`}
                  aria-current={selected === index ? "true" : undefined}
                  onClick={() => setSelected(index)}
                >
                  <span className="nx-list-row-top">
                    <span className="nx-list-row-title nx-mono">{toolName(item.tool)}</span>
                    <OutcomeBadge success={item.success} />
                  </span>
                  <span className="nx-list-row-sub">{startedAt(item.startedAt)}{item.source ? ` · ${item.source}` : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {calls.length > 0 && (
        <section className="nx-detail" aria-label={t("diagnostics.callDetails")}>
          {call ? (
            <>
              <button type="button" className="nx-btn is-sm is-ghost nx-mobile-only nx-diagnostics-back" onClick={() => setSelected(null)}>
                <ArrowLeft size={14} />
                {t("diagnostics.recentCalls")}
              </button>
              <div className="nx-detail-head">
                <h2 className="nx-detail-title nx-mono">{toolName(call.tool)}</h2>
                <OutcomeBadge success={call.success} />
              </div>

              <dl className="nx-kv">
                <div><dt>{t("diagnostics.startedAt")}</dt><dd>{startedAt(call.startedAt)}</dd></div>
                <div><dt>{t("diagnostics.source")}</dt><dd>{call.source ?? t("common.unknown")}</dd></div>
                <div><dt>{t("diagnostics.latency")}</dt><dd className="nx-mono">{duration(call.duration)}</dd></div>
                {(call.errorCode || call.errorCategory) && (
                  <div><dt>{t("diagnostics.error")}</dt><dd className="nx-mono">{[call.errorCode, call.errorCategory].filter(Boolean).join(" · ")}</dd></div>
                )}
              </dl>

              <section className="nx-diagnostics-stages" aria-labelledby="diagnostic-stages-title">
                <h3 className="nx-card-title" id="diagnostic-stages-title">{t("diagnostics.stages")}</h3>
                {call.stages.length === 0 ? (
                  <p className="nx-muted">{t("diagnostics.noStages")}</p>
                ) : (
                  <ol className="nx-stage-list" role="list">
                    {call.stages.map((stage, index) => (
                      <li key={index} className="nx-stage">
                        <div className="nx-row-between">
                          <span className="nx-stage-name nx-mono">{stage.name ?? t("diagnostics.unknownStage")}</span>
                          <OutcomeBadge success={stage.success} />
                        </div>
                        <div className="nx-row nx-muted">
                          {stage.offset !== undefined && <span>{t("diagnostics.stageOffset", { offset: duration(stage.offset) })}</span>}
                          {stage.duration !== undefined && <span>{t("diagnostics.stageDuration", { duration: duration(stage.duration) })}</span>}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </section>

              <details className="nx-diagnostics-raw" key={selected}>
                <summary><ChevronRight size={14} aria-hidden="true" />{t("diagnostics.rawJson")}</summary>
                <pre className="nx-pre">{JSON.stringify(call.raw, null, 2)}</pre>
              </details>
            </>
          ) : (
            <EmptyState title={t("diagnostics.selectCall")} />
          )}
        </section>
      )}
    </div>
  );
}
