/** RecallDO schema — Recall / cards / workflow templates / private notes / lifecycle. */
export const RECALL_SCHEMA = `
CREATE TABLE IF NOT EXISTS recall_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recall_entries (
  path TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  scope TEXT NOT NULL DEFAULT 'inbox',
  status TEXT NOT NULL DEFAULT 'active',
  confidence TEXT NOT NULL DEFAULT 'unknown',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_templates (
  id TEXT NOT NULL,
  version TEXT NOT NULL,
  data_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  hash TEXT NOT NULL DEFAULT '',
  published_at TEXT NOT NULL,
  retired_at TEXT,
  PRIMARY KEY (id, version)
);
CREATE TABLE IF NOT EXISTS workflow_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS private_notes (
  path TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  ciphertext TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lifecycle_records (
  id TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recall_scope ON recall_entries(scope, status);
CREATE INDEX IF NOT EXISTS idx_workflow_status ON workflow_templates(status, id);
`;

export function splitRecallStatements(sql: string): string[] {
  return sql.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Allowed recall path prefixes, mirroring the Go version's IsAllowedRecallPath. */
const ALLOWED_EXACT = new Set(["profile.md"]);
const ALLOWED_PREFIXES = [
  "recall/docs/inbox/",
  "recall/docs/projects/",
  "recall/docs/devices/",
  "recall/docs/ops/",
  "recall/managed/cards/",
];

export function isAllowedRecallPath(path: string): boolean {
  const p = path.replace(/^\/+/, "");
  if (ALLOWED_EXACT.has(p)) return true;
  if (ALLOWED_PREFIXES.some((prefix) => p.startsWith(prefix))) {
    // Reject traversal and hidden segments.
    if (p.includes("..") || p.split("/").some((seg) => seg.startsWith(".") && seg.length > 1)) return false;
    return /\.(md|markdown|txt)$/.test(p);
  }
  return false;
}

export function isPrivateNotePath(path: string): boolean {
  return path.startsWith("private-notes/") || path.startsWith("notes/");
}

export function inferScope(path: string): string {
  if (path === "profile.md") return "profile";
  if (path.includes("/inbox/")) return "inbox";
  if (path.includes("/projects/")) return "project";
  if (path.includes("/devices/")) return "device";
  if (path.includes("/ops/")) return "ops";
  if (path.includes("/cards/")) return "card";
  return "global";
}
