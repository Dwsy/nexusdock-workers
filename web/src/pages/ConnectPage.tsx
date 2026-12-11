import { useMemo, useState } from "react";
import { Cable, CheckCircle2, XCircle } from "lucide-react";
import { apiRequest, ApiError } from "../api/client";
import type { OpsReport, SystemStatus } from "../api/types";
import { CopyButton } from "../components/StateViews";
import { StatusBadge } from "../components/StatusBadge";
import type { RouteKey } from "../components/Shell";
import { useI18n, type MessageKey } from "../i18n";

/**
 * 接入向导：新用户 1 分钟连上客户端。
 *
 * - Worker 地址取 `window.location.origin`（当前部署的真实 origin，绝不硬编码域名）。
 * - token 不渲染明文：片段只放占位 `<token>`，并告诉用户去设置页复制。
 * - 「测试连接」只做前端探活：带管理员 cookie 调已有 `GET /v1/system/ops`
 *   与 `GET /v1/system/status`，不新增任何无鉴权探活端点。
 */

type ClientId = "claude" | "codex" | "chatgpt" | "cursor" | "generic";
type GenericForm = "json" | "url";

const CLIENTS: Array<{ id: ClientId; labelKey: MessageKey; descKey: MessageKey }> = [
  { id: "claude", labelKey: "connect.clientClaude", descKey: "connect.descClaude" },
  { id: "codex", labelKey: "connect.clientCodex", descKey: "connect.descCodex" },
  { id: "chatgpt", labelKey: "connect.clientChatgpt", descKey: "connect.descChatgpt" },
  { id: "cursor", labelKey: "connect.clientCursor", descKey: "connect.descCursor" },
  { id: "generic", labelKey: "connect.clientGeneric", descKey: "connect.descGeneric" },
];

function buildSnippet(client: ClientId, genericForm: GenericForm, origin: string): string {
  const mcpUrl = `${origin}/mcp`;
  const bearer = "Bearer <token>";
  switch (client) {
    case "claude":
      return [
        "claude mcp add --transport http nexusdock \\",
        `  ${mcpUrl} \\`,
        `  --header "Authorization: ${bearer}"`,
      ].join("\n");
    case "codex":
      return [
        "[mcp_servers.nexusdock]",
        `url = "${mcpUrl}"`,
        `bearer_token_env_var = "NEXUSDOCK_MCP_TOKEN"  # ${bearer}`,
      ].join("\n");
    case "chatgpt":
      return [
        "{",
        `  "url": "${mcpUrl}",`,
        `  "authorization": "${bearer}"`,
        "}",
      ].join("\n");
    case "cursor":
      return JSON.stringify(
        {
          mcpServers: {
            nexusdock: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        },
        null,
        2,
      );
    case "generic":
      if (genericForm === "url") {
        return [
          `URL: ${mcpUrl}`,
          `Authorization: ${bearer}`,
        ].join("\n");
      }
      return JSON.stringify(
        {
          mcpServers: {
            nexusdock: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        },
        null,
        2,
      );
  }
}

type ProbeKind = "idle" | "loading" | "ok" | "network" | "unauthorized" | "notfound" | "error";

interface ProbeResult {
  kind: Exclude<ProbeKind, "idle" | "loading">;
  status?: number;
  version?: string;
  protocol?: string;
  edition?: string;
  recentErrors?: number;
  message?: string;
}

export function ConnectPage({ onNavigate }: { onNavigate: (route: RouteKey) => void }) {
  const { t } = useI18n();
  const [client, setClient] = useState<ClientId>("claude");
  const [genericForm, setGenericForm] = useState<GenericForm>("json");
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const origin = useMemo(() => window.location.origin, []);
  const snippet = useMemo(
    () => buildSnippet(client, genericForm, origin),
    [client, genericForm, origin],
  );

  const runProbe = async () => {
    setProbing(true);
    setProbe(null);
    try {
      // ops 已有管理员鉴权、带 cookie 即可；status 补充版本/协议信息（响应头
      // X-Nexus-Version 等由 withHeaders 统一写入，apiRequest 拿不到完整
      // Headers 集合，故优先用 status 的 JSON 字段，头字段仅作兜底说明）。
      const [opsRes, statusRes] = await Promise.allSettled([
        apiRequest<OpsReport>("/v1/system/ops"),
        apiRequest<SystemStatus>("/v1/system/status"),
      ]);
      if (opsRes.status === "rejected" && statusRes.status === "rejected") {
        throw opsRes.reason;
      }
      const ops = opsRes.status === "fulfilled" ? opsRes.value : null;
      const status = statusRes.status === "fulfilled" ? statusRes.value : null;
      setProbe({
        kind: "ok",
        version: status?.version,
        protocol: status?.protocol_version,
        edition: status?.edition,
        recentErrors: ops?.error_summary?.count ?? ops?.recent_errors?.length ?? 0,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          setProbe({ kind: "unauthorized", status: err.status, message: err.message });
        } else if (err.status === 404) {
          setProbe({ kind: "notfound", status: err.status, message: err.message });
        } else {
          setProbe({ kind: "error", status: err.status, message: err.message });
        }
      } else {
        // fetch 抛 TypeError（网络不可达 / CORS / DNS）走这里。
        setProbe({ kind: "network", message: err instanceof Error ? err.message : undefined });
      }
    } finally {
      setProbing(false);
    }
  };

  const probeHintKey: Record<ProbeResult["kind"], MessageKey | null> = {
    ok: null,
    network: "connect.probeNetwork",
    unauthorized: "connect.probeUnauthorized",
    notfound: "connect.probeNotFound",
    error: "connect.probeError",
  };

  return (
    <div>
      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">
            <Cable size={15} aria-hidden="true" style={{ verticalAlign: "-2px" }} />{" "}
            {t("connect.title")}
          </h2>
          <StatusBadge
            status={probe?.kind === "ok" ? "healthy" : probe ? "error" : undefined}
            label={
              probing
                ? t("connect.probeTesting")
                : probe?.kind === "ok"
                  ? t("connect.probeOk")
                  : probe
                    ? t("connect.probeFailed")
                    : t("connect.probeIdle")
            }
          />
        </div>
        <p className="nx-muted" style={{ marginTop: 0 }}>{t("connect.intro")}</p>

        <div className="nx-tabs" role="tablist" aria-label={t("connect.clientLabel")}>
          {CLIENTS.map((c) => (
            <button
              key={c.id}
              type="button"
              role="tab"
              aria-selected={client === c.id}
              className={`nx-tab ${client === c.id ? "is-active" : ""}`}
              onClick={() => setClient(c.id)}
            >
              {t(c.labelKey)}
            </button>
          ))}
        </div>

        <p className="nx-muted" style={{ marginTop: 10 }}>
          {t(CLIENTS.find((c) => c.id === client)?.descKey ?? "connect.descGeneric")}
        </p>

        {client === "generic" && (
          <div className="nx-tabs" role="tablist" aria-label={t("connect.formLabel")}>
            <button
              type="button"
              role="tab"
              aria-selected={genericForm === "json"}
              className={`nx-tab ${genericForm === "json" ? "is-active" : ""}`}
              onClick={() => setGenericForm("json")}
            >
              {t("connect.formJson")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={genericForm === "url"}
              className={`nx-tab ${genericForm === "url" ? "is-active" : ""}`}
              onClick={() => setGenericForm("url")}
            >
              {t("connect.formUrl")}
            </button>
          </div>
        )}

        <div className="nx-row-between" style={{ marginTop: 10 }}>
          <span className="nx-field-label" style={{ margin: 0 }}>{t("connect.snippetTitle")}</span>
          <CopyButton text={snippet} />
        </div>
        <pre className="nx-pre">{snippet}</pre>
        <p className="nx-muted nx-mono" style={{ marginTop: 6 }}>
          {t("connect.tokenHint")}
        </p>
        <button
          type="button"
          className="nx-btn is-sm"
          onClick={() => onNavigate("settings")}
        >
          {t("connect.openSettings")}
        </button>
      </section>

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">{t("connect.probeTitle")}</h2>
          <button
            type="button"
            className="nx-btn is-sm is-primary"
            onClick={() => void runProbe()}
            disabled={probing}
          >
            {probing ? t("connect.probeTesting") : t("connect.probeButton")}
          </button>
        </div>
        <p className="nx-muted" style={{ marginTop: 0 }}>{t("connect.probeDesc")}</p>
        {probe?.kind === "ok" && (
          <div>
            <div className="nx-alert is-success" role="status">
              <CheckCircle2 size={14} aria-hidden="true" /> {t("connect.probeOk")}
            </div>
            <dl className="nx-kv" style={{ marginTop: 12 }}>
              <div>
                <dt>{t("connect.probeVersion")}</dt>
                <dd className="nx-mono">
                  {probe.edition ?? "workers"} · {probe.version ?? "—"} · proto {probe.protocol ?? "2"}
                </dd>
              </div>
              <div>
                <dt>{t("connect.probeRecentErrors")}</dt>
                <dd className="nx-mono">{probe.recentErrors ?? 0}</dd>
              </div>
            </dl>
          </div>
        )}
        {probe && probe.kind !== "ok" && (
          <div className="nx-alert is-error" role="alert">
            <XCircle size={14} aria-hidden="true" />{" "}
            <strong>
              {probeHintKey[probe.kind] ? t(probeHintKey[probe.kind] as MessageKey) : t("connect.probeFailed")}
            </strong>
            {probe.message && <div className="nx-mono" style={{ marginTop: 4 }}>{probe.message}</div>}
            {probe.kind === "unauthorized" && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="nx-btn is-sm"
                  onClick={() => onNavigate("settings")}
                >
                  {t("connect.openSettings")}
                </button>
              </div>
            )}
          </div>
        )}
        {!probe && !probing && <p className="nx-muted" style={{ margin: 0 }}>{t("connect.probeIdleHint")}</p>}
      </section>

      <section className="nx-card">
        <div className="nx-card-head">
          <h2 className="nx-card-title">{t("connect.pairTitle")}</h2>
        </div>
        <ol style={{ margin: 0, paddingLeft: 20 }}>
          <li>{t("connect.pairStep1")}</li>
          <li className="nx-mono">{t("connect.pairStep2")}</li>
          <li>{t("connect.pairStep3")}</li>
        </ol>
        <p className="nx-muted" style={{ marginTop: 10, marginBottom: 0 }}>{t("connect.pairNote")}</p>
      </section>
    </div>
  );
}
