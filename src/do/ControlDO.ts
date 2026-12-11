import { DurableObject } from "cloudflare:workers";
import { CONTROL_SCHEMA, splitStatements } from "../lib/schema";
import {
  CONTRACT_VERSION,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  SERVER_EDITION,
  SERVER_VERSION,
  SESSION_IDLE_MS,
  SESSION_ABSOLUTE_MS,
  SESSION_REMEMBER_IDLE_MS,
  SESSION_REMEMBER_ABSOLUTE_MS,
  PAIRING_TTL_MS,
} from "../lib/constants";
import { nowISO, iso, sha256Hex, constantTimeEqual, newID, base64url, hexToBytes } from "../lib/util";
import {
  hashPassword,
  verifyPassword,
  dummyPasswordHash,
  generateToken,
  hmacHex,
  encryptBackup,
  decryptBackup,
} from "../lib/crypto";
import { AppError } from "../lib/errors";
import { equivalentResourceUri, isAllowedMcpResource } from "../lib/oauth";
import { economyFromEnv, estimateDailyWritesPerNode, type EconomyConfig } from "../lib/economy";
import { nexusServerMeta } from "../lib/protocol";
import { TOOL_PRESENTATIONS } from "../lib/mcp-contract";
import {
  defaultToolProfileState,
  parseToolProfileState,
  serializeToolProfileState,
  isToolEnabled,
  TOOL_PROFILE_STATE_VERSION,
  type ToolProfileState,
} from "../lib/tool-profiles";
import type { NodeDO } from "./NodeDO";

const OAUTH_USER_AGENT_LIMIT = 512;
const OAUTH_MCP_TOUCH_MS = 5 * 60_000;

type OAuthUserAgentSource = "mcp" | "token" | null;

type OAuthGrantView = {
  id: string;
  client_name: string;
  resource: string;
  label: string;
  user_agent: string;
  user_agent_source: OAuthUserAgentSource;
  status: "active" | "expired" | "revoked";
  created_at: string;
  last_seen_at: string | null;
  refresh_expires_at: string;
  revoked_at: string | null;
};

type OAuthAccessRow = {
  id: string;
  user_id: string;
  resource: string;
  access_expires_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  user_agent_source: OAuthUserAgentSource;
};

async function prepareOAuthTokens() {
  const access = generateToken("at_");
  const refresh = generateToken("rt_");
  const [accessHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
  return {
    accessHash,
    refreshHash,
    response: { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: 3600 },
  };
}

export interface Env {
  CONTROL: DurableObjectNamespace<ControlDO>;
  NODE: DurableObjectNamespace<NodeDO>;
  PUBLIC_URL: string;
  NEXUS_MASTER_SECRET?: string;
  NEXUS_ADMIN_BOOTSTRAP?: string;
  MCP_ACCESS_TOKEN?: string;
  ASSETS?: Fetcher;
  ECONOMY_MODE?: string;
  ECONOMY_ALARM_WINDOW_MS?: string;
  ECONOMY_TOUCH_MS?: string;
  ECONOMY_AUDIT?: string;
  /** 仅测试用：指定 ControlDO 名字以隔离空库；生产不设则为 "global"。 */
  CONTROL_DO_NAME?: string;
}

/**
 * Node rows store capabilities as JSON text. The HTTP API (and the shipped UI)
 * expects the parsed `capabilities` array, so hide the storage column.
 */
export type NodeRecord = {
  id: string;
  public_id: string;
  online: number;
  version: string;
  capabilities: string[];
} & Record<string, SqlStorageValue | string[]>;

type NodeRow = {
  id: string;
  public_id: string;
  online: number;
  version: string;
} & Record<string, SqlStorageValue>;

function withNodeCapabilities({ capabilities_json, ...row }: NodeRow): NodeRecord {
  let capabilities: string[] = [];
  if (typeof capabilities_json === "string") {
    try { capabilities = normalizeList(JSON.parse(capabilities_json)); } catch { /* malformed legacy row */ }
  }
  return { ...row, capabilities };
}

/**
 * ControlDurableObject — the single source of truth for the control plane.
 * Single-threaded DO gives us serializable transactions for free (pairing codes,
 * token consumption, OAuth rotation). Exposes narrow RPC methods; raw SQL stays
 * inside the DO so callers can't break invariants.
 */
export class ControlDO extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private schemaReady = false;
  private cachedMasterSecret: { source: string; bytes: Uint8Array } | null = null;
  private cachedMcpToken: string | null = null;
  private cachedMcpAppsEnabled: boolean | null = null;
  private cachedToolProfiles: ToolProfileState | null = null;
  private cachedDefaultNodeId: string | null = null;
  private cachedEconomy: { key: string; cfg: EconomyConfig } | null = null;

  private getEconomy(): EconomyConfig {
    const key = `${this.env.ECONOMY_MODE ?? ""}|${this.env.ECONOMY_ALARM_WINDOW_MS ?? ""}|${this.env.ECONOMY_TOUCH_MS ?? ""}|${this.env.ECONOMY_AUDIT ?? ""}`;
    if (this.cachedEconomy && this.cachedEconomy.key === key) return this.cachedEconomy.cfg;
    const cfg = economyFromEnv(this.env as unknown as Record<string, unknown>);
    this.cachedEconomy = { key, cfg };
    return cfg;
  }

  private buildSchema(): void {
    // SCHEMA_VERSION 6 removes embedding-only columns and CHECK values.
    // CREATE IF NOT EXISTS cannot drop them, so rebuild these two AI tables.
    // SCHEMA_VERSION 7 adds the bounded trace_events ring for /v1/system/traces.
    // ensure() short-circuits when the stored version already matches, so the
    // version bump is what forces existing stores to build the new table on
    // their first request after deploy (buildSchema is IF NOT EXISTS throughout).
    this.sql.exec("DROP TABLE IF EXISTS runtime_ai_settings");
    this.sql.exec("DROP TABLE IF EXISTS runtime_ai_setting_secrets");
    for (const stmt of splitStatements(CONTROL_SCHEMA)) {
      this.sql.exec(stmt);
    }
    this.sql.exec(
      `INSERT INTO agentdock_node_public_ids(node_id)
       SELECT d.id FROM agentdock_devices d
       LEFT JOIN agentdock_node_public_ids p ON p.node_id = d.id
       WHERE p.node_id IS NULL ORDER BY d.created_at, d.id`,
    );
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(SCHEMA_VERSION),
    );
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('initialized_at', ?) ON CONFLICT(key) DO NOTHING",
      nowISO(),
    );
  }

  private hasTable(name: string): boolean {
    const rows = this.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name)
      .toArray();
    return rows.length > 0;
  }

  private schemaVersion(): number {
    if (!this.hasTable("app_meta")) return 0;
    const row = this.sql
      .exec("SELECT value FROM app_meta WHERE key = 'schema_version'")
      .toArray() as { value: string }[];
    return row.length > 0 ? Number(row[0].value) : 0;
  }

  async initialize(): Promise<{ schemaVersion: number; initialized: boolean }> {
    if (this.schemaReady || this.schemaVersion() === SCHEMA_VERSION) {
      this.schemaReady = true;
      return { schemaVersion: SCHEMA_VERSION, initialized: false };
    }
    // CREATE IF NOT EXISTS also adds new tables to existing Workers stores.
    this.ctx.storage.transactionSync(() => this.buildSchema());
    this.schemaReady = true;
    return { schemaVersion: SCHEMA_VERSION, initialized: true };
  }

  /** Ensure the schema exists (idempotent), called at the start of every RPC surface. */
  ensure(): void {
    if (this.schemaReady) return;
    if (this.schemaVersion() !== SCHEMA_VERSION) {
      this.ctx.storage.transactionSync(() => this.buildSchema());
    }
    this.schemaReady = true;
  }

  // ---- health / system status ------------------------------------------------

  async health(): Promise<{ ok: true; service: string }> {
    return { ok: true, service: "nexusdock" };
  }

  async ready(): Promise<{ ok: boolean; service: string; checks?: Record<string, string> }> {
    this.ensure();
    const checks: Record<string, string> = {};
    try {
      this.sql.exec("SELECT 1").toArray();
    } catch {
      checks.database = "unavailable";
    }
    if (Object.keys(checks).length > 0) return { ok: false, service: "nexusdock", checks };
    return { ok: true, service: "nexusdock" };
  }

  /** 资源用量评估：当前 economy 配置 + 每节点每日写入估算。 */
  async usageReport(): Promise<Record<string, unknown>> {
    this.ensure();
    const eco = this.getEconomy();
    const estimate = estimateDailyWritesPerNode(eco);
    return {
      economy: eco,
      limits: { rows_written_per_day: 100000, rows_read_per_day: 5000000, stored_data_gb: 5, note: "Cloudflare Workers Free, 2026-11-13 docs" },
      per_node_daily: estimate,
      node_count: (this.sql.exec("SELECT COUNT(*) AS n FROM agentdock_devices").toArray() as { n: number }[])[0]?.n ?? 0,
    };
  }

  /** Append a server-side error to the bounded ops ring (5xx only, see router). */
  async recordError(entry: {
    requestId: string; method: string; path: string; code: string; status: number; message: string;
  }): Promise<void> {
    this.ensure();
    this.sql.exec(
      `INSERT INTO ops_errors(at, request_id, method, path, code, status, message)
       VALUES(?,?,?,?,?,?,?)`,
      nowISO(), entry.requestId, entry.method, entry.path, entry.code, entry.status, entry.message.slice(0, 500),
    );
    this.sql.exec("DELETE FROM ops_errors WHERE id <= (SELECT id FROM ops_errors ORDER BY id DESC LIMIT 1 OFFSET 100)");
  }

  /**
   * 端到端 MCP 调用链（哪个客户端、哪个工具、哪个节点、结果、耗时）。
   *
   * 既有数据拼不出这条链：audit_events 只在管理动作（登录/令牌重置/配对）
   * 里写，tools/call 从不落库；ops_errors 只有 5xx；节点表只有心跳。
   * 因此单独落一张有界环形表 trace_events（上限 200 条，写法同 ops_errors）。
   *
   * Economy 取舍：ECONOMY_MODE 开且 audit 关闭（ECONOMY_AUDIT≠on）时完全不写
   * trace —— 与 audit() 同一条省流开关。写入点只在 mcp.ts 的 tools/call
   *（含 manual）成功/失败各一条；trace 本身的 RPC 失败绝不影响工具结果。
   * 字段一律截断，trace_id 只留 W3C traceparent 的 trace-id 段（32 hex）。
   */
  async recordTrace(entry: {
    traceparent?: string;
    tool: string;
    nodeId?: string;
    nodeName?: string;
    client?: string;
    status: "success" | "error";
    durationMs?: number | null;
    message?: string;
    /** 仅测试注入：覆盖 economy 配置（生产代码不要传）。 */
    economyOverride?: EconomyConfig;
  }): Promise<void> {
    this.ensure();
    const eco = entry.economyOverride ?? this.getEconomy();
    if (eco.enabled && !eco.auditEnabled) return;
    const traceId = parseTraceId(entry.traceparent ?? "");
    this.sql.exec(
      `INSERT INTO trace_events(at, traceparent, tool, node_id, node_name, client, status, duration_ms, message)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      nowISO(),
      traceId,
      String(entry.tool ?? "").slice(0, 128),
      String(entry.nodeId ?? "").slice(0, 64),
      String(entry.nodeName ?? "").slice(0, 200),
      String(entry.client ?? "").slice(0, 200),
      entry.status,
      typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs)
        ? Math.max(0, Math.round(entry.durationMs))
        : null,
      String(entry.message ?? "").slice(0, 500),
    );
    this.sql.exec("DELETE FROM trace_events WHERE id <= (SELECT id FROM trace_events ORDER BY id DESC LIMIT 1 OFFSET 200)");
  }

  /** 最近 MCP 调用链（时间倒序，有界）。trace_id 为 traceparent 的 short id。 */
  async tracesReport(limit = 50): Promise<Record<string, unknown>> {
    this.ensure();
    const bounded = Math.min(Math.max(Math.floor(Number(limit) || 50), 1), 200);
    const rows = this.sql
      .exec(
        `SELECT at, traceparent, tool, node_id, node_name, client, status, duration_ms, message
         FROM trace_events ORDER BY id DESC LIMIT ?`,
        bounded,
      )
      .toArray() as {
        at: string; traceparent: string; tool: string; node_id: string; node_name: string;
        client: string; status: string; duration_ms: number | null; message: string;
      }[];
    return {
      items: rows.map((r) => ({
        at: r.at,
        trace_id: shortTraceId(r.traceparent),
        tool: r.tool,
        node_id: r.node_id,
        node_name: r.node_name || undefined,
        client: r.client || undefined,
        status: r.status,
        duration_ms: r.duration_ms ?? undefined,
        message: r.message || undefined,
      })),
      note: "bounded ring of the last 200 MCP tools/call traces; skipped when economy mode is on and audit is off",
    };
  }

  /**
   * Operations snapshot: live node counts, today's estimated rows written, and
   * the most recent server-side errors. Writes are estimates (Cloudflare does
   * not expose per-day counters to the Worker), clearly labelled as such.
   */
  async opsReport(): Promise<Record<string, unknown>> {
    this.ensure();
    const eco = this.getEconomy();
    const perNode = estimateDailyWritesPerNode(eco);
    const nodes = this.sql
      .exec(
        `SELECT COUNT(*) AS total, COALESCE(SUM(COALESCE(o.online,0)),0) AS online
         FROM agentdock_devices d LEFT JOIN node_online o ON o.node_id = d.id`,
      )
      .toArray() as { total: number; online: number }[];
    const total = nodes[0]?.total ?? 0;
    const online = nodes[0]?.online ?? 0;

    const now = new Date();
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const dayFraction = Math.min(1, Math.max(0, (Date.now() - dayStart) / 86_400_000));

    // The ops_errors ring keeps the last 100 server-side errors forever. Listing
    // them raw makes the UI show month-old failures as if they were current, so
    // split the ring into a time window (what "recent" means) and a history
    // summary (when the last failure actually happened).
    const errorWindowHours = 24;
    const windowStart = Date.now() - errorWindowHours * 3_600_000;
    const errorRing = this.sql
      .exec(
        `SELECT at, request_id, method, path, code, status, message
         FROM ops_errors ORDER BY id DESC LIMIT 100`,
      )
      .toArray() as { at: string; request_id: string; method: string; path: string; code: string; status: number; message: string }[];
    const inWindow = (e: { at: string }) => {
      const t = Date.parse(e.at);
      return Number.isFinite(t) && t >= windowStart;
    };
    const recentErrors = errorRing.filter(inWindow).slice(0, 20);
    const lastError = errorRing[0] ?? null;

    return {
      nodes: { total, online },
      today_estimated_writes: {
        per_node_daily: perNode.total,
        node_count: total,
        day_fraction: Number(dayFraction.toFixed(4)),
        estimated: Math.round(perNode.total * total * dayFraction),
        note: "estimate from ECONOMY config; Cloudflare does not expose live per-day counters",
      },
      recent_errors: recentErrors,
      error_window_hours: errorWindowHours,
      error_summary: {
        window_hours: errorWindowHours,
        count: recentErrors.length,
        retained_total: errorRing.length,
        last_error_at: lastError?.at ?? null,
        last_error_code: lastError?.code ?? null,
        last_error_path: lastError?.path ?? null,
        last_error_status: lastError?.status ?? null,
      },
    };
  }

  async systemStatus(): Promise<Record<string, unknown>> {
    this.ensure();
    let integrity = "ok";
    try {
      this.sql.exec("SELECT 1").toArray();
    } catch (e) {
      integrity = e instanceof Error ? e.message : "error";
    }
    return {
      ok: integrity === "ok",
      service: "nexusdock",
      edition: SERVER_EDITION,
      version: SERVER_VERSION,
      protocol_version: PROTOCOL_VERSION,
      contract_version: CONTRACT_VERSION,
      database: integrity,
      schema_version: SCHEMA_VERSION,
    };
  }

  /**
   * C2 diagnostic bundle: a read-only, redacted aggregate for support.
   *
   * Every section is assembled from existing reports; the only new query is
   * the node list, and it selects an explicit safe column allow-list — never
   * SELECT * — so secret-bearing columns cannot leak by construction:
   *   users.password_hash/password_algorithm, user_sessions.token_hash,
   *   auth_tokens.token_hash, oauth token hashes, app_meta.master_secret
   *   (and the MCP access token / stage3 api key ciphertexts in app_meta),
   *   agentdock_pairing_codes.code_hash, agentdock_devices.tool_contract_hash.
   * Tool policy contributes only the profile name and enabled/disabled
   * counts — never the allow-list of names, never any credential.
   * Trace `client` (raw User-Agent) is dropped; ops messages are truncated
   * because 5xx text can echo request input.
   */
  async diagnosticReport(opts: { tracesLimit?: number } = {}): Promise<Record<string, unknown>> {
    this.ensure();
    const rawLimit = Number(opts.tracesLimit);
    const tracesLimit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 50)
      : 20;

    const [system, opsRaw, usage, traces, toolState, toolGroups] = await Promise.all([
      this.systemStatus(),
      this.opsReport(),
      this.usageReport(),
      this.tracesReport(tracesLimit),
      this.toolProfileState(),
      this.listNodeTools(),
    ]);

    const ops = opsRaw as {
      nodes?: { total: number; online: number };
      today_estimated_writes?: unknown;
      recent_errors?: { at: string; request_id: string; method: string; path: string; code: string; status: number; message: string }[];
      error_window_hours?: number;
      error_summary?: unknown;
    };
    const recentErrors = (ops.recent_errors ?? []).map((e) => ({
      at: e.at,
      request_id: e.request_id,
      method: e.method,
      path: e.path,
      code: e.code,
      status: e.status,
      message: String(e.message ?? "").slice(0, 200),
    }));

    const traceItems = ((traces as { items?: Record<string, unknown>[] }).items ?? []).map((item) => ({
      at: item.at,
      trace_id: item.trace_id,
      tool: item.tool,
      node_id: item.node_id,
      node_name: item.node_name,
      status: item.status,
      duration_ms: item.duration_ms,
      message: item.message,
    }));

    // Safe node projection (explicit allow-list; see the doc comment above).
    const nodeRows = this.sql
      .exec(
        `SELECT d.name AS name, d.version AS version, COALESCE(o.online, 0) AS online,
                COALESCE(o.last_heartbeat_at, d.last_seen_at) AS last_seen,
                d.capabilities_json AS capabilities_json
         FROM agentdock_devices d LEFT JOIN node_online o ON o.node_id = d.id
         ORDER BY d.created_at DESC`,
      )
      .toArray() as {
        name: string; version: string; online: number; last_seen: string | null; capabilities_json: string;
      }[];
    const nodes = nodeRows.map((r) => {
      let capabilitiesCount = 0;
      try {
        const parsed: unknown = JSON.parse(r.capabilities_json ?? "[]");
        if (Array.isArray(parsed)) capabilitiesCount = parsed.length;
      } catch { /* malformed legacy row counts as zero */ }
      return {
        name: r.name,
        version: r.version || "",
        online: r.online === 1,
        last_seen: r.last_seen,
        capabilities_count: capabilitiesCount,
      };
    });

    // Tool-policy summary: profile name + enabled/disabled counts only.
    // The registry mirrors handleToolsRoute's toolRegistry() — Nexus-owned
    // canonical tools plus every tool an enabled node publishes, by name.
    const registry = new Set<string>(TOOL_PRESENTATIONS.map((p) => p.name));
    for (const group of toolGroups) {
      for (const tool of group.tools) {
        const name = typeof tool?.name === "string" ? tool.name : "";
        if (name) registry.add(name);
      }
    }
    let enabledCount = 0;
    for (const name of registry) {
      if (isToolEnabled(toolState, name)) enabledCount += 1;
    }
    const activeProfile = toolState.active_profile;
    const toolPolicySummary = {
      active_profile: activeProfile,
      is_default_profile: activeProfile === "default",
      state_version: TOOL_PROFILE_STATE_VERSION,
      saved_profiles: Object.keys(toolState.profiles).length,
      total_tools: registry.size,
      enabled: enabledCount,
      disabled: registry.size - enabledCount,
    };

    const eco = this.getEconomy();
    return {
      ok: true,
      generated_at: nowISO(),
      system,
      ops: {
        nodes: ops.nodes,
        today_estimated_writes: ops.today_estimated_writes,
        recent_errors: recentErrors,
        error_window_hours: ops.error_window_hours,
        error_summary: ops.error_summary,
      },
      traces: { items: traceItems, note: (traces as { note?: string }).note },
      usage,
      tool_policy_summary: toolPolicySummary,
      nodes,
      economy: {
        enabled: eco.enabled,
        alarmWindowMs: eco.alarmWindowMs,
        touchIntervalMs: eco.touchIntervalMs,
        auditEnabled: eco.auditEnabled,
      },
    };
  }

  // ---- generic query helpers (used by feature RPCs in later phases) ----------

  /** Run a statement and return rows. Only internal code calls this. */
  query<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
    this.ensure();
    return this.sql.exec(sql, ...params).toArray() as T[];
  }

  /** Run a statement, returning number of changed rows. */
  execute(sql: string, ...params: unknown[]): number {
    this.ensure();
    return this.sql.exec(sql, ...params).rowsWritten;
  }

  /** Run several statements in one DO transaction. */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.ensure();
    return this.ctx.storage.transaction(fn);
  }

  // ---- master secret ---------------------------------------------------------

  /**
   * Resolve the master signing/encryption secret. Prefer the Worker Secret; fall
   * back to a generated value persisted in app_meta (single DO, stable).
   */
  async masterSecret(): Promise<Uint8Array> {
    this.ensure();
    if (this.env.NEXUS_MASTER_SECRET) {
      const source = "env:" + this.env.NEXUS_MASTER_SECRET;
      if (this.cachedMasterSecret?.source === source) return this.cachedMasterSecret.bytes;
      const bytes = new TextEncoder().encode(this.env.NEXUS_MASTER_SECRET);
      this.cachedMasterSecret = { source, bytes };
      return bytes;
    }
    if (this.cachedMasterSecret?.source === "db") return this.cachedMasterSecret.bytes;
    const rows = this.sql
      .exec("SELECT value FROM app_meta WHERE key = 'master_secret'")
      .toArray() as { value: string }[];
    if (rows.length > 0) {
      const bytes = hexToBytes(rows[0].value);
      this.cachedMasterSecret = { source: "db", bytes };
      return bytes;
    }
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('master_secret', ?)",
      bytesToHex(bytes),
    );
    this.cachedMasterSecret = { source: "db", bytes };
    return bytes;
  }

  // =========================================================================
  // P1 — Authentication: admin account, web sessions, CSRF, credential mgmt
  // =========================================================================

  async authStatus(): Promise<{ initialized: boolean }> {
    this.ensure();
    const row = this.sql.exec("SELECT COUNT(*) AS n FROM users").toArray() as { n: number }[];
    return { initialized: (row[0]?.n ?? 0) > 0 };
  }

  /** Local-only admin init — must be called via a trusted channel, never public HTTP. */
  async adminInit(username: string, password: string, displayName = ""): Promise<{ ok: true; userId: string }> {
    this.ensure();
    const u = username.trim();
    this.validateUsername(u);
    this.validatePassword(password, u);

    const count = (this.sql.exec("SELECT COUNT(*) AS n FROM users").toArray() as { n: number }[])[0]?.n ?? 0;
    if (count > 0) throw new AppError("ALREADY_INITIALIZED", "admin already initialized", 409);

    const now = nowISO();
    const userId = newID("usr");
    const hash = await hashPassword(password);
    await this.ctx.storage.transaction(async () => {
      this.sql.exec(
        "INSERT INTO users(id, username, display_name, status, created_at, updated_at) VALUES(?,?,?,?,?,?)",
        userId, u, displayName.trim(), "active", now, now,
      );
      this.sql.exec(
        "INSERT INTO user_credentials(user_id, password_hash, password_algorithm, must_change_password, password_changed_at, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
        userId, hash, "pbkdf2-sha256", 0, now, now, now,
      );
    });
    return { ok: true, userId };
  }

  /**
   * Login. Returns the raw session token once (for the cookie) plus session metadata.
   * Throttling is per-account + per-ip-prefix with exponential backoff.
   */
  async login(
    username: string,
    password: string,
    opts: { rememberMe?: boolean; ipPrefix?: string; userAgent?: string; ipKey?: string } = {},
  ): Promise<LoginResult> {
    this.ensure();
    const u = username.trim().toLowerCase();

    // Throttle checks.
    await this.checkThrottle("account", u);
    if (opts.ipKey) await this.checkThrottle("ip", opts.ipKey);

    const userRows = this.sql
      .exec("SELECT id, username, status FROM users WHERE lower(username) = ?", u)
      .toArray() as { id: string; username: string; status: string }[];
    const user = userRows[0];

    let ok = false;
    let mustChange = false;
    if (user && user.status === "active") {
      const cred = this.sql
        .exec("SELECT password_hash, must_change_password FROM user_credentials WHERE user_id = ?", user.id)
        .toArray() as { password_hash: string; must_change_password: number }[];
      if (cred[0]) {
        ok = await verifyPassword(password, cred[0].password_hash);
        mustChange = cred[0].must_change_password === 1;
      }
    } else {
      // Burn a verify to keep timing uniform.
      await verifyPassword(password, await dummyPasswordHash());
    }

    if (!ok) {
      await this.recordFailure("account", u);
      if (opts.ipKey) await this.recordFailure("ip", opts.ipKey);
      throw new AppError("INVALID_CREDENTIALS", "invalid username or password", 401);
    }

    await this.clearThrottle("account", u);
    if (opts.ipKey) await this.clearThrottle("ip", opts.ipKey);

    const now = Date.now();
    const remember = !!opts.rememberMe;
    const idleMs = remember ? SESSION_REMEMBER_IDLE_MS : SESSION_IDLE_MS;
    const absMs = remember ? SESSION_REMEMBER_ABSOLUTE_MS : SESSION_ABSOLUTE_MS;
    const token = generateToken("sess_");
    const tokenHash = await sha256Hex(token);
    const csrfSalt = base64url(crypto.getRandomValues(new Uint8Array(24)));
    const sessionId = newID("ses");

    this.sql.exec(
      `INSERT INTO user_sessions(id, user_id, token_hash, csrf_salt, remember_me, ip_prefix, user_agent_summary,
        created_at, last_seen_at, idle_expires_at, absolute_expires_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      sessionId, user!.id, tokenHash, csrfSalt, remember ? 1 : 0,
      (opts.ipPrefix ?? "").slice(0, 64), (opts.userAgent ?? "").slice(0, 200),
      iso(now), iso(now), iso(now + idleMs), iso(now + absMs),
    );
    const csrfToken = await hmacHex(await this.masterSecret(), `${token}|${csrfSalt}|csrf`);

    return {
      token,
      csrfSalt,
      session: {
        id: sessionId,
        userId: user!.id,
        username: user!.username,
        mustChangePassword: mustChange,
        rememberMe: remember,
        idleExpiresAt: iso(now + idleMs),
        absoluteExpiresAt: iso(now + absMs),
        csrf_token: csrfToken,
      },
    };
  }

  /** Resolve a session token. Refreshes idle expiry at most once per minute. */
  async getSession(token: string): Promise<SessionView | null> {
    this.ensure();
    const tokenHash = await sha256Hex(token);
    const rows = this.sql
      .exec(
        `SELECT s.id, s.user_id, s.csrf_salt, s.idle_expires_at, s.absolute_expires_at, s.revoked_at,
                s.last_seen_at AS last_seen_at_cache,
                u.username, u.status AS user_status, c.must_change_password
         FROM user_sessions s
         JOIN users u ON u.id = s.user_id
         LEFT JOIN user_credentials c ON c.user_id = s.user_id
         WHERE s.token_hash = ?`,
        tokenHash,
      )
      .toArray() as unknown as SessionRow[];
    const s = rows[0];
    if (!s || s.revoked_at) return null;
    const now = Date.now();
    if (Date.parse(s.idle_expires_at) <= now || Date.parse(s.absolute_expires_at) <= now) return null;
    if (s.user_status !== "active") return null;

    // Sliding idle refresh, at most once per minute, capped by absolute expiry.
    const lastSeen = Date.parse(s.last_seen_at_cache ?? "0");
    if (now - lastSeen >= 60_000) {
      const newIdle = Math.min(now + SESSION_IDLE_MS, Date.parse(s.absolute_expires_at));
      this.sql.exec("UPDATE user_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?", iso(now), iso(newIdle), s.id);
    }
    const csrfToken = await hmacHex(await this.masterSecret(), `${token}|${s.csrf_salt}|csrf`);
    return {
      id: s.id,
      userId: s.user_id,
      username: s.username,
      csrfSalt: s.csrf_salt,
      csrfToken,
      mustChangePassword: s.must_change_password === 1,
    };
  }

  async csrfToken(sessionToken: string): Promise<string> {
    const s = await this.getSession(sessionToken);
    if (!s) throw new AppError("UNAUTHORIZED", "no session", 401);
    const secret = await this.masterSecret();
    return hmacHex(secret, `${sessionToken}|${s.csrfSalt}|csrf`);
  }

  async verifyCsrf(sessionToken: string, presented: string): Promise<boolean> {
    try {
      const expected = await this.csrfToken(sessionToken);
      return constantTimeEqual(expected, presented);
    } catch {
      return false;
    }
  }

  async logout(sessionToken: string): Promise<{ ok: true }> {
    this.ensure();
    const tokenHash = await sha256Hex(sessionToken);
    const now = nowISO();
    this.sql.exec(
      "UPDATE user_sessions SET revoked_at = ?, revoke_reason = 'logout' WHERE token_hash = ? AND revoked_at IS NULL",
      now, tokenHash,
    );
    return { ok: true };
  }

  async changePassword(sessionToken: string, current: string, next: string): Promise<{ ok: true }> {
    this.ensure();
    const session = await this.getSession(sessionToken);
    if (!session) throw new AppError("UNAUTHORIZED", "no session", 401);
    const cred = this.sql
      .exec("SELECT password_hash FROM user_credentials WHERE user_id = ?", session.userId)
      .toArray() as { password_hash: string }[];
    if (!cred[0] || !(await verifyPassword(current, cred[0].password_hash))) {
      throw new AppError("INVALID_CREDENTIALS", "current password incorrect", 401);
    }
    this.validatePassword(next, session.username);
    const hash = await hashPassword(next);
    const now = nowISO();
    await this.ctx.storage.transaction(async () => {
      this.sql.exec(
        "UPDATE user_credentials SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE user_id = ?",
        hash, now, now, session.userId,
      );
      // Rotate the auth secret so existing cookies/OAuth tokens become invalid,
      // matching the Go version's revoke-all behavior.
      this.sql.exec("UPDATE user_sessions SET revoked_at = ?, revoke_reason = 'password_change' WHERE user_id = ? AND revoked_at IS NULL", now, session.userId);
      this.sql.exec("DELETE FROM oauth_grants WHERE user_id = ?", session.userId);
    });
    return { ok: true };
  }

  /** Bootstrap 保护的管理员密码重置：改密并撤销该用户全部会话与 OAuth 授权。 */
  async resetAdminPassword(username: string, next: string): Promise<{ ok: true; userId: string }> {
    this.ensure();
    const u = username.trim().toLowerCase();
    const users = this.sql
      .exec("SELECT id, username FROM users WHERE lower(username) = ? AND status = 'active'", u)
      .toArray() as { id: string; username: string }[];
    const found = users[0];
    if (!found) throw new AppError("NOT_FOUND", "user not found", 404);

    this.validatePassword(next, found.username);
    const hash = await hashPassword(next);
    const now = nowISO();
    await this.ctx.storage.transaction(async () => {
      this.sql.exec(
        "UPDATE user_credentials SET password_hash = ?, must_change_password = 0, password_changed_at = ?, updated_at = ? WHERE user_id = ?",
        hash, now, now, found.id,
      );
      // 与 changePassword 一致：撤销全部会话并删除 OAuth 授权。
      this.sql.exec("UPDATE user_sessions SET revoked_at = ?, revoke_reason = 'password_change' WHERE user_id = ? AND revoked_at IS NULL", now, found.id);
      this.sql.exec("DELETE FROM oauth_grants WHERE user_id = ?", found.id);
    });
    return { ok: true, userId: found.id };
  }

  async listSessions(): Promise<Record<string, unknown>[]> {
    this.ensure();
    const now = nowISO();
    return this.sql
      .exec(
        `SELECT id, ip_prefix, user_agent_summary, created_at, last_seen_at, idle_expires_at, absolute_expires_at
         FROM user_sessions
         WHERE revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?
         ORDER BY created_at DESC`,
        now, now,
      )
      .toArray();
  }

  async revokeSession(sessionId: string, currentToken: string): Promise<{ ok: true }> {
    this.ensure();
    const currentHash = await sha256Hex(currentToken);
    const target = this.sql
      .exec("SELECT token_hash FROM user_sessions WHERE id = ?", sessionId)
      .toArray() as { token_hash: string }[];
    if (!target[0]) throw new AppError("NOT_FOUND", "session not found", 404);
    if (target[0].token_hash === currentHash) {
      throw new AppError("CANNOT_REVOKE_CURRENT", "cannot revoke current session", 400);
    }
    this.sql.exec(
      "UPDATE user_sessions SET revoked_at = ?, revoke_reason = 'admin' WHERE id = ? AND revoked_at IS NULL",
      nowISO(), sessionId,
    );
    return { ok: true };
  }

  async logoutOthers(currentToken: string): Promise<{ ok: true }> {
    this.ensure();
    const currentHash = await sha256Hex(currentToken);
    this.sql.exec(
      "UPDATE user_sessions SET revoked_at = ?, revoke_reason = 'logout_others' WHERE token_hash <> ? AND revoked_at IS NULL",
      nowISO(), currentHash,
    );
    return { ok: true };
  }

  // ---- auth internals --------------------------------------------------------

  private validateUsername(u: string): void {
    if (u.length < 1 || u.length > 64 || !/^[\w.\-]+$/.test(u)) {
      throw new AppError("VALIDATION", "username must be 1-64 chars of letters, digits, . _ -", 400);
    }
  }

  private validatePassword(password: string, username: string): void {
    const runes = [...password];
    if (runes.length < 12) throw new AppError("VALIDATION", "password must be at least 12 characters", 400);
    if (password.toLowerCase() === username.toLowerCase()) {
      throw new AppError("VALIDATION", "password must not equal username", 400);
    }
    const WEAK = new Set(["password", "password123", "123456789012", "qwertyuiop12", "adminadmin123"]);
    if (WEAK.has(password.toLowerCase())) throw new AppError("VALIDATION", "password is too weak", 400);
  }

  private async checkThrottle(kind: "account" | "ip", key: string): Promise<void> {
    const rows = this.sql
      .exec("SELECT failures, blocked_until FROM login_throttles WHERE key_type = ? AND key_value = ?", kind, key)
      .toArray() as { failures: number; blocked_until: string | null }[];
    const r = rows[0];
    if (r?.blocked_until && Date.parse(r.blocked_until) > Date.now()) {
      throw new AppError("RATE_LIMITED", "too many failed attempts, try later", 429);
    }
  }

  private async recordFailure(kind: "account" | "ip", key: string): Promise<void> {
    const rows = this.sql
      .exec("SELECT failures, last_failed_at FROM login_throttles WHERE key_type = ? AND key_value = ?", kind, key)
      .toArray() as { failures: number; last_failed_at: string }[];
    const failures = (rows[0]?.failures ?? 0) + 1;
    // Exponential backoff: 250ms * 2^(n-1), capped at 15min.
    const backoffMs = Math.min(250 * Math.pow(2, failures - 1), 15 * 60_000);
    const blockedUntil = iso(Date.now() + backoffMs);
    this.sql.exec(
      `INSERT INTO login_throttles(key_type, key_value, failures, blocked_until, last_failed_at)
       VALUES(?,?,?,?,?)
       ON CONFLICT(key_type, key_value) DO UPDATE SET
         failures = excluded.failures, blocked_until = excluded.blocked_until, last_failed_at = excluded.last_failed_at`,
      kind, key, failures, blockedUntil, nowISO(),
    );
  }

  private async clearThrottle(kind: "account" | "ip", key: string): Promise<void> {
    this.sql.exec("DELETE FROM login_throttles WHERE key_type = ? AND key_value = ?", kind, key);
  }

  // ---- audit -----------------------------------------------------------------

  audit(action: string, actorType: string, actorId: string, objectType: string, objectId: string, result: string, metadata: Record<string, unknown> = {}): void {
    this.ensure();
    // 节省模式默认关闭审计写入（每次 INSERT 都算 rows written）。
    const eco = this.getEconomy();
    if (eco.enabled && !eco.auditEnabled) return;
    this.sql.exec(
      `INSERT INTO audit_events(id, occurred_at, actor_type, actor_id, action, object_type, object_id, result, metadata_json)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      newID("audit"), nowISO(), actorType, actorId, action, objectType, objectId, result, JSON.stringify(metadata),
    );
  }

  // =========================================================================
  // P8 — AI settings (stage3), secrets AES-GCM encrypted
  // =========================================================================

  async getAiSettings(): Promise<Record<string, unknown>> {
    this.ensure();
    const rows = this.sql.exec("SELECT value FROM app_meta WHERE key='ai_settings'").toArray() as { value: string }[];
    if (!rows[0]) return {
      stage3: { enabled: false, endpoint: "", model: "", timeout_seconds: 30, interval_minutes: 360, has_key: false },
    };
    const stored = JSON.parse(rows[0].value) as Record<string, unknown>;
    return { stage3: stored.stage3 ?? {} };
  }

  async updateAiSettings(input: Record<string, any>): Promise<Record<string, unknown>> {
    this.ensure();
    const current: any = await this.getAiSettings();
    const master = await this.masterSecret();

    const patch = input.stage3;
    if (patch) {
      const section = { ...current.stage3 };
      if (typeof patch.enabled === "boolean") section.enabled = patch.enabled;
      if (typeof patch.endpoint === "string") section.endpoint = patch.endpoint.trim();
      if (typeof patch.model === "string") section.model = patch.model.trim();
      if (typeof patch.timeout_seconds === "number") section.timeout_seconds = Math.max(1, Math.min(300, patch.timeout_seconds));
      if (typeof patch.interval_minutes === "number") section.interval_minutes = Math.max(60, Math.min(10080, patch.interval_minutes));
      const keyAction = patch.api_key?.action as string | undefined;
      if (keyAction === "replace" && typeof patch.api_key.value === "string" && patch.api_key.value) {
        section.key_ciphertext = await encryptBackup(master, "ai-settings", patch.api_key.value);
        section.has_key = true;
      } else if (keyAction === "clear") {
        section.key_ciphertext = "";
        section.has_key = false;
      }
      current.stage3 = section;
    }
    this.sql.exec("INSERT INTO app_meta(key,value) VALUES('ai_settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", JSON.stringify(current));
    return current;
  }

  /** Resolve the plaintext stage3 model config (decrypt key) for connection probes. */
  async stage3Config(): Promise<{ enabled: boolean; endpoint: string; model: string; apiKey?: string; timeoutMs: number }> {
    this.ensure();
    const settings: any = await this.getAiSettings();
    const s = settings.stage3 ?? {};
    let apiKey: string | undefined;
    if (s.key_ciphertext) {
      try {
        apiKey = await decryptBackup(await this.masterSecret(), "ai-settings", s.key_ciphertext);
      } catch { apiKey = undefined; }
    }
    return { enabled: !!s.enabled, endpoint: s.endpoint ?? "", model: s.model ?? "", apiKey, timeoutMs: (s.timeout_seconds ?? 30) * 1000 };
  }

  // =========================================================================
  // P6 — Artifact signed URLs
  // =========================================================================

  /** HMAC signature over an artifact identity tuple (mirrors Go's NUL-joined string). */
  async artifactSignature(nodeId: string, artifactId: string, filename: string, sha: string, expires: string): Promise<string> {
    const secret = await this.masterSecret();
    return hmacHex(secret, [nodeId, artifactId, filename, sha, expires].join("\0"));
  }

  async verifyArtifactSignature(nodeId: string, artifactId: string, filename: string, sha: string, expires: string, presented: string): Promise<boolean> {
    if (!/^[0-9]+$/.test(expires)) return false;
    const expiresSeconds = Number(expires);
    if (!Number.isSafeInteger(expiresSeconds) || expiresSeconds <= Math.floor(Date.now() / 1000)) return false;
    if (!/^[0-9a-f]{64}$/i.test(sha)) return false;
    const expected = await this.artifactSignature(nodeId, artifactId, filename, sha, expires);
    return constantTimeEqual(expected, presented);
  }

  // =========================================================================
  // P4b — OAuth 2.0 for MCP clients (public client + PKCE S256 + DCR + rotation)
  // =========================================================================

  private oauthIssuer(): string {
    // Derived from PUBLIC_URL at the HTTP layer and passed in; fallback here.
    return (this.sql.exec("SELECT value FROM app_meta WHERE key='oauth_issuer'").toArray() as { value: string }[])[0]?.value ?? "";
  }

  setOAuthIssuer(issuer: string): void {
    this.ensure();
    this.sql.exec("INSERT INTO app_meta(key,value) VALUES('oauth_issuer',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", issuer);
  }

  /** Dynamic client registration. */
  async oauthRegister(input: { client_name?: string; redirect_uris: string[] }): Promise<Record<string, unknown>> {
    this.ensure();
    const uris = (input.redirect_uris ?? []).filter((u) => typeof u === "string" && this.validRedirectUri(u));
    if (uris.length === 0) throw new AppError("VALIDATION", "no valid redirect_uri", 400);
    const count = (this.sql.exec("SELECT COUNT(*) AS n FROM oauth_clients").toArray() as { n: number }[])[0]?.n ?? 0;
    if (count >= 1000) throw new AppError("OAUTH_CLIENT_LIMIT", "too many clients", 429);

    const id = newID("oauthc");
    const now = nowISO();
    this.sql.exec(
      `INSERT INTO oauth_clients(id, client_name, redirect_uris_json, grant_types_json, response_types_json, token_endpoint_auth_method, created_at, last_used_at)
       VALUES(?,?,?,?,?,'none',?,?)`,
      id, (input.client_name ?? "").slice(0, 200), JSON.stringify(uris),
      JSON.stringify(["authorization_code", "refresh_token"]), JSON.stringify(["code"]), now, now,
    );
    return {
      client_id: id,
      client_name: input.client_name ?? "",
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  private validRedirectUri(uri: string): boolean {
    try {
      const u = new URL(uri);
      if (u.protocol === "https:") return true;
      if (u.protocol === "http:") return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "::1";
      // Known native app schemes.
      return ["grokbot:", "cursor:"].includes(u.protocol);
    } catch { return false; }
  }

  /** Verify a client + redirect_uri pair (Go `ClientAllows`). */
  async oauthClient(clientId: string, redirectUri: string): Promise<{ name: string } | null> {
    this.ensure();
    const client = this.getClient(clientId);
    if (!client) return null;
    const uris = JSON.parse(String(client.redirect_uris_json)) as string[];
    if (!uris.includes(redirectUri)) return null;
    return { name: String(client.client_name ?? "") };
  }

  private getClient(clientId: string): Record<string, unknown> | null {
    const rows = this.sql.exec("SELECT * FROM oauth_clients WHERE id=?", clientId).toArray();
    return rows[0] ?? null;
  }

  /** Create an authorization code after user consent. */
  async oauthAuthorize(input: {
    client_id: string; redirect_uri: string; code_challenge: string; resource: string; userId: string;
  }): Promise<{ code: string; redirect_uri: string }> {
    this.ensure();
    const client = this.getClient(input.client_id);
    if (!client) throw new AppError("VALIDATION", "unknown client", 400);
    const uris = JSON.parse(String(client.redirect_uris_json)) as string[];
    if (!uris.includes(input.redirect_uri)) throw new AppError("VALIDATION", "redirect_uri not registered", 400);
    if (!/^[\w-]{43}$/.test(input.code_challenge)) throw new AppError("VALIDATION", "invalid PKCE challenge", 400); // base64url sha256 = 43 chars
    const issuer = this.oauthIssuer();
    if (issuer && !isAllowedMcpResource(input.resource, issuer)) {
      throw new AppError("VALIDATION", "invalid resource", 400);
    }

    const code = newID("code") + "." + base64url(crypto.getRandomValues(new Uint8Array(24)));
    const codeHash = await sha256Hex(code);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO oauth_authorization_codes(code_hash, client_id, user_id, redirect_uri, code_challenge, resource, scope, created_at, expires_at)
       VALUES(?,?,?,?,?,?,'mcp',?,?)`,
      codeHash, input.client_id, input.userId, input.redirect_uri, input.code_challenge, input.resource,
      iso(now), iso(now + 10 * 60_000),
    );
    return { code, redirect_uri: input.redirect_uri };
  }

  /** Exchange an authorization code or refresh token for tokens. */
  async oauthToken(input: {
    grant_type: string; code?: string; refresh_token?: string; client_id: string;
    redirect_uri?: string; code_verifier?: string; resource?: string; userAgent?: string;
  }): Promise<Record<string, unknown>> {
    this.ensure();
    const userAgent = (input.userAgent ?? "").slice(0, OAUTH_USER_AGENT_LIMIT);
    const client = this.getClient(input.client_id);
    if (!client) throw new AppError("OAUTH_INVALID_CLIENT", "invalid client", 400);

    // RFC 8707 resource indicator: tokens may be issued for /mcp or /mcp/manual*.
    const issuer = this.oauthIssuer();
    if (issuer) {
      const requested = (input.resource ?? "").trim() || (issuer + "/mcp");
      if (!isAllowedMcpResource(requested, issuer)) {
        throw new AppError("OAUTH_INVALID_TARGET", "resource must be the NexusDock MCP endpoint", 400);
      }
    }

    if (input.grant_type === "authorization_code") {
      if (!input.code || !input.code_verifier) throw new AppError("VALIDATION", "code and code_verifier required", 400);
      const codeHash = await sha256Hex(input.code);
      const rows = this.sql.exec(
        "SELECT * FROM oauth_authorization_codes WHERE code_hash=?", codeHash,
      ).toArray() as unknown as AuthCodeRow[];
      const c = rows[0];
      if (!c || c.used_at || Date.parse(c.expires_at) <= Date.now() || c.client_id !== input.client_id) {
        throw new AppError("VALIDATION", "invalid authorization code", 400);
      }
      if (input.redirect_uri && input.redirect_uri !== c.redirect_uri) throw new AppError("VALIDATION", "redirect_uri mismatch", 400);
      if (input.resource && !equivalentResourceUri(input.resource, c.resource)) {
        throw new AppError("OAUTH_INVALID_TARGET", "resource mismatch", 400);
      }
      // PKCE S256: base64url(sha256(verifier)) === stored challenge.
      const computed = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input.code_verifier)).then((b) => new Uint8Array(b)));
      if (!constantTimeEqual(computed, c.code_challenge)) throw new AppError("VALIDATION", "PKCE verification failed", 400);

      const id = newID("oauthg");
      const tokens = await prepareOAuthTokens();
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const consumed = this.sql.exec(
          `UPDATE oauth_authorization_codes SET used_at=?, grant_id=?
           WHERE code_hash=? AND used_at IS NULL AND expires_at>? RETURNING code_hash`,
          iso(now), id, codeHash, iso(now),
        ).toArray();
        if (consumed.length === 0) throw new AppError("VALIDATION", "invalid authorization code", 400);
        this.sql.exec(
          `INSERT INTO oauth_grants(id, client_id, user_id, resource, scope, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, created_at, updated_at)
           VALUES(?,?,?,?,'mcp',?,?,?,?,?,?)`,
          id, input.client_id, c.user_id, c.resource, tokens.accessHash, tokens.refreshHash,
          iso(now + 3600_000), iso(now + 90 * 24 * 3600_000), iso(now), iso(now),
        );
        this.recordOAuthTokenUserAgent(id, userAgent);
        this.sql.exec("UPDATE oauth_clients SET last_used_at=? WHERE id=?", iso(now), input.client_id);
      });
      return { ...tokens.response, scope: "mcp" };
    }

    if (input.grant_type === "refresh_token") {
      if (!input.refresh_token) throw new AppError("VALIDATION", "refresh_token required", 400);
      const hash = await sha256Hex(input.refresh_token);
      const rows = this.sql.exec(
        "SELECT * FROM oauth_grants WHERE refresh_token_hash=?", hash,
      ).toArray() as unknown as GrantRow[];
      const g = rows[0];
      if (!g || g.revoked_at || Date.parse(g.refresh_expires_at) <= Date.now() || g.client_id !== input.client_id) {
        throw new AppError("VALIDATION", "invalid refresh token", 400);
      }
      // Replay detection: token in history means it was already rotated -> revoke grant.
      const hist = this.sql.exec("SELECT token_hash FROM oauth_refresh_token_history WHERE token_hash=?", hash).toArray();
      if (hist.length > 0) {
        this.sql.exec("UPDATE oauth_grants SET revoked_at=? WHERE id=?", nowISO(), g.id);
        throw new AppError("VALIDATION", "refresh token replay detected", 400);
      }
      const tokens = await prepareOAuthTokens();
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        const rotated = this.sql.exec(
          `UPDATE oauth_grants SET access_token_hash=?, refresh_token_hash=?, access_expires_at=?, refresh_expires_at=?, updated_at=?
           WHERE id=? AND refresh_token_hash=? AND revoked_at IS NULL AND refresh_expires_at>? RETURNING id`,
          tokens.accessHash, tokens.refreshHash, iso(now + 3600_000), iso(now + 90 * 24 * 3600_000), iso(now),
          g.id, hash, iso(now),
        ).toArray();
        if (rotated.length === 0) throw new AppError("VALIDATION", "invalid refresh token", 400);
        this.sql.exec("INSERT INTO oauth_refresh_token_history(token_hash, grant_id, expires_at) VALUES(?,?,?)", hash, g.id, g.refresh_expires_at);
        this.recordOAuthTokenUserAgent(g.id, userAgent);
      });
      return { ...tokens.response, scope: g.scope };
    }

    throw new AppError("OAUTH_UNSUPPORTED_GRANT", "unsupported grant_type", 400);
  }

  private recordOAuthTokenUserAgent(id: string, userAgent: string): void {
    if (!userAgent) return;
    this.sql.exec(
      `INSERT INTO oauth_grant_metadata(grant_id, user_agent, user_agent_source) VALUES(?,?,'token')
       ON CONFLICT(grant_id) DO UPDATE SET user_agent=excluded.user_agent, user_agent_source=excluded.user_agent_source
       WHERE oauth_grant_metadata.user_agent_source IS NOT 'mcp' AND oauth_grant_metadata.user_agent<>excluded.user_agent`,
      id, userAgent,
    );
  }

  listOAuthGrants(userId: string): OAuthGrantView[] {
    this.ensure();
    return this.sql.exec<OAuthGrantView>(
      `SELECT g.id, c.client_name, g.resource, g.created_at, g.refresh_expires_at, g.revoked_at,
         COALESCE(m.label, '') AS label, COALESCE(m.user_agent, '') AS user_agent,
         m.user_agent_source, m.last_seen_at,
         CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked'
              WHEN g.refresh_expires_at <= ? THEN 'expired'
              ELSE 'active' END AS status
       FROM oauth_grants g
       JOIN oauth_clients c ON c.id = g.client_id
       LEFT JOIN oauth_grant_metadata m ON m.grant_id = g.id
       WHERE g.user_id = ?
       ORDER BY (status <> 'active'), COALESCE(m.last_seen_at, g.created_at) DESC, g.id`,
      nowISO(), userId,
    ).toArray();
  }

  setOAuthGrantLabel(userId: string, id: string, value: unknown): void {
    this.ensure();
    if (typeof value !== "string") throw new AppError("VALIDATION", "label must be a string", 400);
    const label = value.trim();
    if (label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
      throw new AppError("VALIDATION", "label must be one line of up to 80 characters", 400);
    }
    const rows = this.sql.exec(
      `INSERT INTO oauth_grant_metadata(grant_id, label)
       SELECT id, ? FROM oauth_grants WHERE id = ? AND user_id = ?
       ON CONFLICT(grant_id) DO UPDATE SET label = excluded.label
       RETURNING grant_id`,
      label, id, userId,
    ).toArray();
    if (rows.length === 0) throw new AppError("NOT_FOUND", "OAuth grant not found", 404);
  }

  revokeOAuthGrant(userId: string, id: string): void {
    this.ensure();
    const rows = this.sql.exec(
      "UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL RETURNING id",
      nowISO(), id, userId,
    ).toArray();
    if (rows.length === 0 && this.sql.exec("SELECT id FROM oauth_grants WHERE id = ? AND user_id = ?", id, userId).toArray().length === 0) {
      throw new AppError("NOT_FOUND", "OAuth grant not found", 404);
    }
  }

  /** Authenticate an OAuth access token and record activity when used for MCP. */
  async authenticateAccess(token: string, userAgent?: string): Promise<{ userId: string; resource: string } | null> {
    this.ensure();
    const hash = await sha256Hex(token);
    const [grant] = this.sql.exec<OAuthAccessRow>(
      `SELECT g.id, g.user_id, g.resource, g.access_expires_at, g.revoked_at, m.last_seen_at, m.user_agent_source
       FROM oauth_grants g LEFT JOIN oauth_grant_metadata m ON m.grant_id = g.id
       WHERE g.access_token_hash = ?`,
      hash,
    ).toArray();
    const now = Date.now();
    if (!grant || grant.revoked_at || Date.parse(grant.access_expires_at) <= now) return null;
    if (userAgent !== undefined) this.recordOAuthMcpUse(grant, userAgent.trim().slice(0, OAUTH_USER_AGENT_LIMIT), now);
    return { userId: grant.user_id, resource: grant.resource };
  }

  private recordOAuthMcpUse(grant: OAuthAccessRow, userAgent: string, now: number): void {
    const firstMcpUserAgent = userAgent !== "" && grant.user_agent_source !== "mcp";
    if (!firstMcpUserAgent && grant.last_seen_at && Date.parse(grant.last_seen_at) > now - OAUTH_MCP_TOUCH_MS) return;
    this.sql.exec(
      `INSERT INTO oauth_grant_metadata(grant_id, user_agent, user_agent_source, last_seen_at) VALUES(?,?,?,?)
       ON CONFLICT(grant_id) DO UPDATE SET last_seen_at = excluded.last_seen_at,
         user_agent = COALESCE(NULLIF(excluded.user_agent, ''), oauth_grant_metadata.user_agent),
         user_agent_source = COALESCE(excluded.user_agent_source, oauth_grant_metadata.user_agent_source)`,
      grant.id, userAgent, userAgent ? "mcp" : null, iso(now),
    );
  }

  // =========================================================================
  // P4 — MCP access token (+ auth token verification)
  // =========================================================================

  /** Get or lazily create the static MCP access token. Returned plaintext. */
  async mcpToken(): Promise<string> {
    this.ensure();
    if (this.env.MCP_ACCESS_TOKEN) return this.env.MCP_ACCESS_TOKEN;
    if (this.cachedMcpToken !== null) return this.cachedMcpToken;
    const rows = this.sql.exec("SELECT value FROM app_meta WHERE key = 'mcp_token'").toArray() as { value: string }[];
    if (rows[0]) {
      this.cachedMcpToken = rows[0].value;
      return rows[0].value;
    }
    const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec("INSERT INTO app_meta(key, value) VALUES('mcp_token', ?)", token);
    this.cachedMcpToken = token;
    return token;
  }

  async resetMcpToken(): Promise<string> {
    this.ensure();
    const token = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec("INSERT INTO app_meta(key, value) VALUES('mcp_token', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", token);
    this.cachedMcpToken = token;
    return token;
  }

  /** Verify an MCP access token (constant-time). */
  async verifyMcpToken(presented: string): Promise<boolean> {
    const token = await this.mcpToken();
    return constantTimeEqual(presented, token);
  }

  async mcpAppsEnabled(): Promise<boolean> {
    this.ensure();
    if (this.cachedMcpAppsEnabled !== null) return this.cachedMcpAppsEnabled;
    const rows = this.sql.exec("SELECT value FROM app_meta WHERE key = 'mcp_apps_enabled'").toArray() as { value: string }[];
    const enabled = rows[0] ? rows[0].value === "true" : true;
    this.cachedMcpAppsEnabled = enabled;
    return enabled;
  }

  /** Settings shown on the UI's MCP access page. */
  async mcpSettings(): Promise<{ token: string; mcp_apps_enabled: boolean }> {
    this.ensure();
    const [token, mcp_apps_enabled] = await Promise.all([this.mcpToken(), this.mcpAppsEnabled()]);
    return { token, mcp_apps_enabled };
  }

  async updateMcpSettings(enabled: boolean): Promise<{ mcp_apps_enabled: boolean }> {
    this.ensure();
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('mcp_apps_enabled', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      enabled ? "true" : "false",
    );
    this.cachedMcpAppsEnabled = enabled;
    return { mcp_apps_enabled: enabled };
  }

  // =========================================================================
  // Tool policy — which tools the `/mcp` endpoint exposes
  // =========================================================================

  /**
   * Current tool policy. An unreadable or outdated payload falls back to the
   * default policy (everything exposed) instead of serving a half-parsed
   * allow-list; the state is only ever written by `saveToolProfileState`.
   */
  async toolProfileState(): Promise<ToolProfileState> {
    this.ensure();
    if (this.cachedToolProfiles) return this.cachedToolProfiles;
    const rows = this.sql.exec("SELECT value FROM app_meta WHERE key = 'tool_profiles'").toArray() as { value: string }[];
    const state = parseToolProfileState(rows[0]?.value) ?? defaultToolProfileState();
    this.cachedToolProfiles = state;
    return state;
  }

  async saveToolProfileState(state: ToolProfileState): Promise<void> {
    this.ensure();
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('tool_profiles', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      serializeToolProfileState(state),
    );
    this.cachedToolProfiles = state;
  }

  // =========================================================================
  // Default node — where node tools go when the client omits `node_id`
  // =========================================================================

  /**
   * Public id of the node that serves node tools when the MCP client omits
   * `node_id`. Empty when no default node is configured.
   */
  async defaultNodeId(): Promise<string> {
    this.ensure();
    if (this.cachedDefaultNodeId !== null) return this.cachedDefaultNodeId;
    const rows = this.sql.exec("SELECT value FROM app_meta WHERE key = 'default_node_id'").toArray() as { value: string }[];
    const value = rows[0]?.value ?? "";
    this.cachedDefaultNodeId = value;
    return value;
  }

  /** Store the default node's public id; an empty string clears the setting. */
  async saveDefaultNodeId(nodeId: string): Promise<void> {
    this.ensure();
    this.sql.exec(
      "INSERT INTO app_meta(key, value) VALUES('default_node_id', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      nodeId,
    );
    this.cachedDefaultNodeId = nodeId;
  }

  /** Authenticate an MCP HTTP request and load mcp_apps_enabled in one DO RPC. */
  async authenticateMcpRequest(opts: {
    bearerToken?: string;
    sessionToken?: string;
    userAgent?: string;
  }): Promise<{
    authorized: boolean;
    session?: { userId: string; username: string };
    appsEnabled: boolean;
    toolProfiles: ToolProfileState;
    defaultNodeId: string;
  }> {
    this.ensure();
    const appsEnabled = await this.mcpAppsEnabled();
    const toolProfiles = await this.toolProfileState();
    const defaultNodeId = await this.defaultNodeId();
    if (opts.bearerToken !== undefined) {
      if (!opts.bearerToken) return { authorized: false, appsEnabled, toolProfiles, defaultNodeId };
      if (await this.verifyMcpToken(opts.bearerToken)) {
        return { authorized: true, appsEnabled, toolProfiles, defaultNodeId };
      }
      const oauth = await this.authenticateAccess(opts.bearerToken, opts.userAgent ?? "");
      if (oauth) {
        return {
          authorized: true,
          session: { userId: oauth.userId, username: "oauth-user" },
          appsEnabled,
          toolProfiles,
          defaultNodeId,
        };
      }
      return { authorized: false, appsEnabled, toolProfiles, defaultNodeId };
    }
    if (opts.sessionToken) {
      const s = await this.getSession(opts.sessionToken);
      if (s) {
        return {
          authorized: true,
          session: { userId: s.userId, username: s.username },
          appsEnabled,
          toolProfiles,
          defaultNodeId,
        };
      }
    }
    return { authorized: false, appsEnabled, toolProfiles, defaultNodeId };
  }

  // =========================================================================
  // P2 — Pairing, device tokens, node registry, online state
  // =========================================================================

  /** Admin creates a one-time pairing code (plain returned once; only hash stored). */
  async createPairingCode(ttlMs: number = PAIRING_TTL_MS): Promise<{ code: string; expires_at: string }> {
    this.ensure();
    this.sql.exec("DELETE FROM agentdock_pairing_codes WHERE expires_at < ?", iso(Date.now() - 86_400_000));
    const raw = crypto.getRandomValues(new Uint8Array(24));
    const code = "pair_" + base64url(raw);
    const codeHash = await sha256Hex(code);
    const now = nowISO();
    const expires = iso(Date.now() + ttlMs);
    this.sql.exec(
      "INSERT INTO agentdock_pairing_codes(id, code_hash, expires_at, used_at, created_at) VALUES(?,?,?,NULL,?)",
      newID("pair"), codeHash, expires, now,
    );
    return { code, expires_at: expires };
  }

  /** Pair a node: atomic single-use code consumption + node insert + device token. */
  async pair(code: string, deviceId: string, name: string): Promise<PairResult> {
    this.ensure();
    const c = code.trim();
    const did = deviceId.trim();
    const n = name.trim();
    if (!c) throw new AppError("VALIDATION", "pairing code required", 400);
    if (!VALID_DEVICE_ID_RE.test(did)) throw new AppError("VALIDATION", "invalid device_id", 400);
    if (!validNodeNameLocal(n)) throw new AppError("VALIDATION", "invalid node name", 400);

    const codeHash = await sha256Hex(c);
    const deviceToken = generateToken(DEVICE_TOKEN_PREFIX_LOCAL);
    const tokenHash = await sha256Hex(deviceToken);
    const now = nowISO();
    let nodeId = "";
    let publicId = "";
    let created = false;

    this.ctx.storage.transactionSync(() => {
      // Atomic single-use consumption. RETURNING gives the actually affected rows —
      // rowsWritten in DO SQLite is cumulative per transaction and not reliable here.
      const consumed = this.sql.exec(
        "UPDATE agentdock_pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING id",
        now, codeHash, now,
      ).toArray();
      if (consumed.length !== 1) throw new AppError("AGENTDOCK_PAIRING_CODE_INVALID", "pairing code invalid or expired", 401);

      const existing = this.sql
        .exec("SELECT id FROM agentdock_devices WHERE device_id = ?", did)
        .toArray() as { id: string }[];
      if (existing[0]) {
        // Re-pairing an existing device id: reuse its record, re-issue token.
        nodeId = existing[0].id;
        this.sql.exec("UPDATE agentdock_devices SET name = ?, updated_at = ? WHERE id = ?", n, now, nodeId);
      } else {
        nodeId = newID("node");
        this.sql.exec(
          `INSERT INTO agentdock_devices(id, device_id, name, enabled, created_at, updated_at)
           VALUES(?,?,?,1,?,?)`,
          nodeId, did, n, now, now,
        );
        this.sql.exec("INSERT INTO agentdock_node_public_ids(node_id) VALUES(?)", nodeId);
        created = true;
      }
      publicId = this.sql.exec<{ id: string }>(
        "SELECT CAST(public_id AS TEXT) AS id FROM agentdock_node_public_ids WHERE node_id = ?", nodeId,
      ).one().id;
      this.sql.exec(
        `INSERT INTO auth_tokens(id, subject_type, subject_id, token_kind, token_hash, scopes_json, issued_at)
         VALUES(?, 'device', ?, 'device_token', ?, '[]', ?)`,
        newID("tok"), nodeId, tokenHash, now,
      );
    });

    this.audit("agentdock.pair", "device", nodeId, "node", nodeId, "success", { device_id: did, created });
    return {
      node: {
        id: nodeId,
        public_id: publicId,
        device_id: did,
        name: n,
        enabled: true,
        created_at: now,
      },
      device_token: deviceToken,
      connect_path: "/v1/nodes/connect",
      ...nexusServerMeta(),
    };
  }

  /** Authenticate a device token; returns nodeId or null. */
  async authenticateDeviceToken(token: string): Promise<{ nodeId: string; enabled: boolean } | null> {
    this.ensure();
    const tokenHash = await sha256Hex(token);
    const rows = this.sql
      .exec(
        `SELECT t.subject_id AS node_id, d.enabled
         FROM auth_tokens t JOIN agentdock_devices d ON d.id = t.subject_id
         WHERE t.token_hash = ? AND t.token_kind = 'device_token' AND t.revoked_at IS NULL`,
        tokenHash,
      )
      .toArray() as unknown as { node_id: string; enabled: number }[];
    const r = rows[0];
    return r ? { nodeId: r.node_id, enabled: r.enabled === 1 } : null;
  }

  /** Node handshake: verify hello identity + persist capabilities. Called by NodeDO. */
  async updateHello(
    nodeId: string,
    hello: {
      device_id: string; version: string; protocol_version: string; os: string; arch: string;
      capabilities: string[]; bridge_capabilities: string[]; tool_contract_hash: string;
      tools: unknown[]; ui_resources: unknown[];
    },
  ): Promise<{ ok: true; deviceId: string }> {
    this.ensure();
    const node = this.sql
      .exec("SELECT id, device_id, enabled, tool_contract_hash FROM agentdock_devices WHERE id = ?", nodeId)
      .toArray() as unknown as { id: string; device_id: string; enabled: number; tool_contract_hash: string }[];
    if (!node[0]) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);
    if (node[0].enabled !== 1) throw new AppError("NODE_DISABLED", "node disabled", 403);
    if (hello.device_id !== node[0].device_id) {
      throw new AppError("VALIDATION", "device identity mismatch", 400);
    }
    const now = nowISO();
    const caps = normalizeList(hello.capabilities);
    const bridgeCaps = normalizeList(hello.bridge_capabilities);
    const contractUnchanged = hello.tool_contract_hash !== ""
      && hello.tool_contract_hash === node[0].tool_contract_hash
      && this.sql.exec("SELECT 1 FROM agentdock_tool_contracts WHERE node_id = ?", nodeId).toArray().length > 0;
    const uiJson = JSON.stringify(hello.ui_resources ?? []);
    const bridgeJson = JSON.stringify(bridgeCaps);

    await this.ctx.storage.transaction(async () => {
      this.sql.exec(
        `UPDATE agentdock_devices SET version=?, protocol_version=?, os=?, arch=?, capabilities_json=?, tool_contract_hash=?, last_seen_at=?, updated_at=? WHERE id=?`,
        hello.version, hello.protocol_version, hello.os, hello.arch,
        JSON.stringify(caps), hello.tool_contract_hash, now, now, nodeId,
      );
      if (!contractUnchanged) {
        this.sql.exec(
          "INSERT INTO agentdock_tool_contracts(node_id, descriptors_json, updated_at) VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET descriptors_json=excluded.descriptors_json, updated_at=excluded.updated_at",
          nodeId, JSON.stringify(hello.tools ?? []), now,
        );
      }
      const existingUi = this.sql.exec("SELECT resources_json FROM agentdock_ui_resources WHERE node_id = ?", nodeId).toArray() as { resources_json: string }[];
      if (!existingUi[0] || existingUi[0].resources_json !== uiJson) {
        this.sql.exec(
          "INSERT INTO agentdock_ui_resources(node_id, resources_json, updated_at) VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET resources_json=excluded.resources_json, updated_at=excluded.updated_at",
          nodeId, uiJson, now,
        );
      }
      const existingBridge = this.sql.exec("SELECT capabilities_json FROM agentdock_bridge_capabilities WHERE node_id = ?", nodeId).toArray() as { capabilities_json: string }[];
      if (!existingBridge[0] || existingBridge[0].capabilities_json !== bridgeJson) {
        this.sql.exec(
          "INSERT INTO agentdock_bridge_capabilities(node_id, capabilities_json, updated_at) VALUES(?,?,?) ON CONFLICT(node_id) DO UPDATE SET capabilities_json=excluded.capabilities_json, updated_at=excluded.updated_at",
          nodeId, bridgeJson, now,
        );
      }
    });
    return { ok: true, deviceId: node[0].device_id };
  }

  /** Node heartbeat: touch last_seen. */
  touchNode(nodeId: string): void {
    this.ensure();
    const now = nowISO();
    this.sql.exec("UPDATE agentdock_devices SET last_seen_at=?, updated_at=? WHERE id=?", now, now, nodeId);
    this.sql.exec("UPDATE node_online SET last_heartbeat_at=? WHERE node_id=?", now, nodeId);
  }

  /** NodeDO callbacks for online state. generation disambiguates stale disconnects. */
  setNodeOnline(nodeId: string, generation: string): void {
    this.ensure();
    const now = nowISO();
    this.sql.exec(
      `INSERT INTO node_online(node_id, online, connected_at, last_heartbeat_at, generation)
       SELECT id, 1, ?, ?, ? FROM agentdock_devices WHERE id = ? AND enabled = 1
       ON CONFLICT(node_id) DO UPDATE SET online=1, connected_at=excluded.connected_at,
         last_heartbeat_at=excluded.last_heartbeat_at, generation=excluded.generation`,
      now, now, generation, nodeId,
    );
  }

  setNodeOffline(nodeId: string, generation: string): void {
    this.ensure();
    this.sql.exec(
      "UPDATE node_online SET online=0, generation=? WHERE node_id=? AND generation=?",
      generation, nodeId, generation,
    );
  }

  // ---- node CRUD / listing ---------------------------------------------------

  async listNodes(): Promise<NodeRecord[]> {
    this.ensure();
    const rows = this.sql
      .exec<NodeRow>(
        `SELECT d.*, CAST(p.public_id AS TEXT) AS public_id, COALESCE(o.online,0) AS online, o.last_heartbeat_at
         FROM agentdock_devices d JOIN agentdock_node_public_ids p ON p.node_id = d.id
         LEFT JOIN node_online o ON o.node_id = d.id
         ORDER BY d.created_at DESC`,
      )
      .toArray();
    return rows.map((r) => withNodeCapabilities(r));
  }

  async getNode(nodeId: string): Promise<NodeRecord | null> {
    this.ensure();
    return this.findNode(nodeId);
  }

  private findNode(nodeId: string): NodeRecord | null {
    const publicId = /^[1-9][0-9]{0,18}$/.test(nodeId);
    const match = publicId ? "p.public_id = ? AND CAST(p.public_id AS TEXT) = ?" : "d.id = ?";
    const rows = this.sql
      .exec<NodeRow>(
        `SELECT d.*, CAST(p.public_id AS TEXT) AS public_id, COALESCE(o.online,0) AS online
         FROM agentdock_devices d JOIN agentdock_node_public_ids p ON p.node_id = d.id
         LEFT JOIN node_online o ON o.node_id = d.id WHERE ${match}`,
        ...(publicId ? [nodeId, nodeId] : [nodeId]),
      )
      .toArray();
    if (!rows[0]) return null;
    return withNodeCapabilities(rows[0]);
  }

  /**
   * Tool descriptors published by each enabled node in its last node.hello.
   * Used by the MCP tools/list projection so clients can discover node tools.
   */
  async listNodeTools(): Promise<{ nodeId: string; publicId: string; nodeName: string; tools: Record<string, unknown>[] }[]> {
    this.ensure();
    const rows = this.sql
      .exec(
        `SELECT d.id AS node_id, CAST(p.public_id AS TEXT) AS public_id, d.name AS node_name, t.descriptors_json
         FROM agentdock_devices d JOIN agentdock_node_public_ids p ON p.node_id = d.id
         LEFT JOIN agentdock_tool_contracts t ON t.node_id = d.id
         WHERE d.enabled = 1
         ORDER BY d.created_at ASC`,
      )
      .toArray() as unknown as { node_id: string; public_id: string; node_name: string; descriptors_json: string | null }[];
    return rows.map((r) => {
      let tools: unknown = [];
      try { tools = JSON.parse(r.descriptors_json ?? "[]"); } catch { tools = []; }
      return {
        nodeId: r.node_id,
        publicId: r.public_id,
        nodeName: r.node_name,
        tools: Array.isArray(tools) ? (tools as Record<string, unknown>[]) : [],
      };
    });
  }

  /**
   * UI resources published by each enabled node in its last node.hello.
   * Used by the MCP resources/list projection; the caller filters by contract.
   */
  async listNodeUIResources(): Promise<{ nodeId: string; resources: Record<string, unknown>[] }[]> {
    this.ensure();
    const rows = this.sql
      .exec(
        `SELECT d.id AS node_id, r.resources_json
         FROM agentdock_devices d
         LEFT JOIN agentdock_ui_resources r ON r.node_id = d.id
         WHERE d.enabled = 1
         ORDER BY d.created_at ASC`,
      )
      .toArray() as unknown as { node_id: string; resources_json: string | null }[];
    return rows.map((r) => {
      let resources: unknown = [];
      try { resources = JSON.parse(r.resources_json ?? "[]"); } catch { resources = []; }
      return {
        nodeId: r.node_id,
        resources: Array.isArray(resources) ? (resources as Record<string, unknown>[]) : [],
      };
    });
  }

  async getNodeByDeviceId(deviceId: string): Promise<{ id: string; device_id: string } | null> {    this.ensure();
    const rows = this.sql
      .exec("SELECT id, device_id FROM agentdock_devices WHERE device_id = ?", deviceId)
      .toArray() as unknown as { id: string; device_id: string }[];
    return rows[0] ?? null;
  }

  async updateNode(nodeId: string, patch: { name?: string; enabled?: boolean }): Promise<NodeRecord> {
    this.ensure();
    const node = this.findNode(nodeId);
    if (!node) throw new AppError("AGENTDOCK_NODE_NOT_FOUND", "node not found", 404);
    nodeId = node.id;
    const now = nowISO();
    if (patch.name !== undefined) {
      if (!validNodeNameLocal(patch.name)) throw new AppError("VALIDATION", "invalid node name", 400);
      this.sql.exec("UPDATE agentdock_devices SET name=?, updated_at=? WHERE id=?", patch.name.trim(), now, nodeId);
    }
    if (patch.enabled !== undefined) {
      this.sql.exec("UPDATE agentdock_devices SET enabled=?, updated_at=? WHERE id=?", patch.enabled ? 1 : 0, now, nodeId);
      if (!patch.enabled) this.sql.exec("UPDATE node_online SET online=0 WHERE node_id=?", nodeId);
    }
    return this.findNode(nodeId)!;
  }

  async deleteNode(nodeId: string): Promise<{ ok: true }> {
    this.ensure();
    this.ctx.storage.transactionSync(() => {
      const node = this.findNode(nodeId);
      if (!node) return;
      nodeId = node.id;
      this.sql.exec("DELETE FROM agentdock_tool_contracts WHERE node_id=?", nodeId);
      this.sql.exec("DELETE FROM agentdock_ui_resources WHERE node_id=?", nodeId);
      this.sql.exec("DELETE FROM agentdock_bridge_capabilities WHERE node_id=?", nodeId);
      this.sql.exec("DELETE FROM node_online WHERE node_id=?", nodeId);
      this.sql.exec("UPDATE auth_tokens SET revoked_at=? WHERE subject_type='device' AND subject_id=? AND revoked_at IS NULL", nowISO(), nodeId);
      this.sql.exec("DELETE FROM agentdock_node_public_ids WHERE node_id=?", nodeId);
      this.sql.exec("DELETE FROM agentdock_devices WHERE id=?", nodeId);
      // A default node that no longer exists must not keep routing calls.
      const defaultRows = this.sql.exec("SELECT value FROM app_meta WHERE key = 'default_node_id'").toArray() as { value: string }[];
      const storedDefault = defaultRows[0]?.value ?? "";
      if (storedDefault && (storedDefault === node.public_id || storedDefault === node.id)) {
        this.sql.exec("UPDATE app_meta SET value = '' WHERE key = 'default_node_id'");
        this.cachedDefaultNodeId = "";
      }
    });
    return { ok: true };
  }
}

const VALID_DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const DEVICE_TOKEN_PREFIX_LOCAL = "nx_";

function validNodeNameLocal(name: string): boolean {
  if (typeof name !== "string") return false;
  const n = [...name.trim()];
  return n.length >= 1 && n.length <= 100;
}

/** W3C traceparent `00-<trace-id>-<parent-id>-<flags>` -> trace-id 段；非法则原样截短。 */
function parseTraceId(traceparent: string): string {
  const parts = traceparent.trim().split("-");
  const candidate = parts.length >= 2 ? parts[1] : parts[0] ?? "";
  return /^[0-9a-f]{32}$/i.test(candidate) ? candidate.toLowerCase() : candidate.slice(0, 32);
}

/** 展示用 short id：trace-id 前 8 位；没有 traceparent 时为空串。 */
function shortTraceId(traceId: string): string {
  return traceId ? traceId.slice(0, 8) : "";
}

function normalizeList(v: unknown[] | undefined): string[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim()))];
}

function bytesToHex(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export interface PairResult {
  node: {
    id: string;
    public_id: string;
    device_id: string;
    name: string;
    enabled: boolean;
    created_at: string;
  };
  device_token: string;
  connect_path: string;
  server_edition: string;
  server_version: string;
  protocol_version: string;
  contract_version: string;
}

export interface LoginResult {
  token: string;
  csrfSalt: string;
  session: {
    id: string;
    userId: string;
    username: string;
    mustChangePassword: boolean;
    rememberMe: boolean;
    idleExpiresAt: string;
    absoluteExpiresAt: string;
    csrf_token: string;
  };
}

export interface SessionView {
  id: string;
  userId: string;
  username: string;
  csrfSalt: string;
  csrfToken: string;
  mustChangePassword: boolean;
}

interface SessionRow {
  id: string;
  user_id: string;
  csrf_salt: string;
  idle_expires_at: string;
  absolute_expires_at: string;
  revoked_at: string | null;
  last_seen_at_cache: string;
  username: string;
  user_status: string;
  must_change_password: number;
}

interface AuthCodeRow {
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scope: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  grant_id: string | null;
}

interface GrantRow {
  id: string;
  client_id: string;
  user_id: string;
  resource: string;
  scope: string;
  access_expires_at: string;
  refresh_expires_at: string;
  revoked_at: string | null;
}
