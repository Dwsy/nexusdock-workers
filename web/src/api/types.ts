export interface ApiErrorPayload {
  ok: false;
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  request_id?: string;
}

export interface SessionInfo {
  id?: string;
  userId?: string;
  username: string;
  displayName?: string;
  display_name?: string;
  mustChangePassword?: boolean;
  must_change_password?: boolean;
  csrf_token?: string;
  csrfToken?: string;
}

export interface UserSessionRecord {
  id: string;
  ip_prefix?: string;
  user_agent_summary?: string;
  created_at?: string;
  last_seen_at?: string;
  idle_expires_at?: string;
  absolute_expires_at?: string;
}

export interface SystemStatus {
  ok: boolean;
  service: string;
  edition?: string;
  version?: string;
  protocol_version?: string;
  contract_version?: string;
  database?: string;
  schema_version?: number;
}

export interface UsageReport {
  economy?: {
    enabled: boolean;
    alarmWindowMs?: number;
    touchIntervalMs?: number;
    auditEnabled?: boolean;
  };
  limits?: {
    rows_written_per_day?: number;
    rows_read_per_day?: number;
    stored_data_gb?: number;
    note?: string;
  };
  per_node_daily?: {
    alarmWrites?: number;
    touchWrites?: number;
    total?: number;
    maxNodesWithinFreeQuota?: number;
  };
  node_count?: number;
}

export interface OpsErrorRecord {
  id?: number;
  at: string;
  request_id: string;
  method: string;
  path: string;
  code: string;
  status: number;
  message: string;
}

export interface OpsReport {
  ok: boolean;
  nodes?: { total: number; online: number };
  today_estimated_writes?: {
    per_node_daily: number;
    node_count: number;
    day_fraction: number;
    estimated: number;
    note?: string;
  };
  recent_errors?: OpsErrorRecord[];
  error_window_hours?: number;
  error_summary?: {
    window_hours?: number;
    count?: number;
    retained_total?: number;
    last_error_at?: string | null;
    last_error_code?: string | null;
    last_error_path?: string | null;
    last_error_status?: number | null;
  };
}

export interface NodeRecord {
  id: string;
  name: string;
  device_id?: string;
  os?: string;
  arch?: string;
  version?: string;
  enabled: number | boolean;
  online: number | boolean;
  last_heartbeat_at?: string | null;
  created_at?: string;
  updated_at?: string;
  capabilities?: string[];
}

export interface PairingCodeResponse {
  ok: boolean;
  pairing: {
    code: string;
    expires_at: string;
  };
}

export interface RecallEntry {
  path: string;
  name: string;
  type: "file";
  title?: string;
  summary?: string;
  content?: string;
  body?: string;
  size_bytes?: number;
  updated_at?: string;
  created_at?: string;
}

export interface RecallCard {
  path: string;
  title?: string;
  summary?: string;
  category?: string;
  tags?: string[];
  updated_at?: string;
  content?: string;
}

export interface RecallSearchResult {
  path?: string;
  id?: string;
  title?: string;
  snippet?: string;
  score?: number;
  vector_score?: number;
}

export interface WorkflowTemplate {
  id: string;
  version: string;
  title?: string;
  description?: string;
  status?: string;
  type?: string;
  steps?: Array<{ id: string; title: string }>;
  completion_conditions?: string[];
  updated_at?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface RuntimeTask {
  id: string;
  file_name?: string;
  title?: string;
  goal?: string;
  status?: string;
  phase?: string;
  project?: string;
  updated_at?: string;
  created_at?: string;
  completed_step_count?: number;
  step_count?: number;
  steps?: Array<{ id: string; title: string; status?: string }>;
  summary?: string;
  [key: string]: unknown;
}

export interface RuntimeSkill {
  id?: string;
  name: string;
  description?: string;
  source?: string;
  source_type?: string;
  plugin_name?: string;
  skill_ref?: string;
  file?: string;
  digest?: string;
  files?: string[];
  [key: string]: unknown;
}

export interface RuntimePlugin {
  name: string;
  version?: string;
  description?: string;
  enabled?: boolean;
  source_format?: string;
  skill_count?: number;
  mcp_count?: number;
  skills?: string[];
  mcp_servers?: string[];
  [key: string]: unknown;
}

export interface RuntimeMcpServer {
  name: string;
  transport?: string;
  url?: string;
  command?: string;
  args?: string[];
  description?: string;
  enabled?: boolean;
  connected?: boolean;
  status?: string;
  source_type?: string;
  plugin_name?: string;
  tool_count?: number;
  auth_required?: boolean;
  authorized?: boolean;
  [key: string]: unknown;
}

export interface OAuthGrant {
  id: string;
  client_name: string;
  resource?: string;
  created_at?: string;
  refresh_expires_at?: string;
  revoked_at?: string | null;
  label: string;
  user_agent: string;
  user_agent_source?: string | null;
  last_seen_at?: string | null;
  status: "active" | "expired" | "revoked";
}

export interface McpSettings {
  token: string;
  mcp_apps_enabled: boolean;
}

export interface AiSettings {
  embedding: {
    enabled: boolean;
    endpoint: string;
    model: string;
    timeout_seconds: number;
    has_key?: boolean;
    api_key?: string;
  };
  stage3: {
    enabled: boolean;
    endpoint: string;
    model: string;
    timeout_seconds: number;
    interval_minutes: number;
    has_key?: boolean;
    api_key?: string;
  };
}

export interface EmbeddingStatus {
  ok: boolean;
  enabled: boolean;
  endpoint: string;
  model: string;
  mode: string;
}

export interface EvolutionRecord {
  evolution_id: string;
  title?: string;
  statement?: string;
  type: string;
  scope: string;
  project: string;
  device?: string;
  canonical_key?: string;
  status: string;
  policy_version?: string;
  revision: number;
  support_count: number;
  contradict_count: number;
  source?: string;
  tags?: string[];
  evidence?: Array<{
    ref: string;
    relation: string;
    task_id?: string;
    rationale?: string;
    recorded_at?: string;
  }>;
  superseded_by?: string;
  created_at: string;
  updated_at: string;
}

export interface ToolPolicyTool {
  name: string;
  title?: string;
  /** "nexus" for Nexus-owned tools, "node" for tools published by a node. */
  source: "nexus" | "node";
  /** Names of the nodes publishing this tool. */
  nodes: string[];
  /** Whether the tool is currently published by Nexus or an enabled node. */
  available: boolean;
  /** Whether the current policy exposes it to MCP clients. */
  enabled: boolean;
}

export interface ToolPolicyView {
  active_profile: string;
  profiles: string[];
  tools: ToolPolicyTool[];
}

export interface NodeSettingsNode {
  /** Public id of the node — the id MCP clients pass as `node_id`. */
  node_id: string;
  name: string;
  online: boolean;
  enabled: boolean;
}

export interface NodeSettingsView {
  /** Public id of the default node; empty when none is configured. */
  default_node_id: string;
  nodes: NodeSettingsNode[];
}
