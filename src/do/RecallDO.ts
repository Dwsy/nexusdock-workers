import { DurableObject } from "cloudflare:workers";
import type { Env } from "./ControlDO";
import { RECALL_SCHEMA, splitRecallStatements, isAllowedRecallPath, isPrivateNotePath, inferScope } from "../lib/recall-schema";
import { splitFrontmatter, buildFrontmatter, metadataFrom, type Frontmatter } from "../lib/frontmatter";
import { nowISO } from "../lib/util";
import { AppError } from "../lib/errors";
import { encryptBackup, decryptBackup } from "../lib/crypto";
import { normalizeCard, renderCardMarkdown, safeSegment, type Card, type CardRequest } from "../lib/cards";
import {
  appendAppliedOperation,
  asLifecycleAppError,
  findLifecycleOperation,
  lifecycleTransitionDigest,
  validateLifecycleIdentity,
  validateLifecycleRecord,
  validateLifecycleTransition,
  type LifecycleRecord,
  type LifecycleTransition,
  type LifecycleTransitionResult,
} from "../lib/lifecycle";

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 512 * 1024;
/** Private notes live in DO SQLite, never in a Git worktree or on a host disk. */
const PRIVATE_NOTE_ROOT = "recall-do://private-notes";
const SECRET_MARKERS = ["private key", "access token", "password", "cookie", "credential", "api key", "secret"];
const WORKFLOW_COMPOSITION_NEXT_ACTION =
  "Combine these templates for the current user goal: prune irrelevant steps, deduplicate, order the remaining steps, and merge completion conditions. Then call task_create with source_template_ids, composed steps, and completion_conditions when that node provides it; use legacy task_manage action=create only on older nodes without task_create.";

/**
 * RecallDO — index + content for Recall / Workflow / private notes / lifecycle.
 * All content lives in DO SQLite (Workers has no filesystem); big vectors/blobs
 * would use R2 in a later enhancement. Single DO = simple strong consistency.
 */
export interface LifecycleQueryFilter {
  evolution_id?: string;
  query?: string;
  statuses?: string[];
  types?: string[];
  scope?: string;
  project?: string;
  device?: string;
  limit?: number;
}

export class RecallDO extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private schemaReady = false;

  private meta(key: string): string | undefined {
    if (!this.hasTable("recall_meta")) return undefined;
    const rows = this.sql.exec("SELECT value FROM recall_meta WHERE key=?", key).toArray() as { value: string }[];
    return rows[0]?.value;
  }
  private hasTable(name: string): boolean {
    return this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
  }
  private ensure(): void {
    if (this.schemaReady) return;
    if (this.meta("schema_version") !== String(SCHEMA_VERSION)) {
      for (const stmt of splitRecallStatements(RECALL_SCHEMA)) this.sql.exec(stmt);
      this.sql.exec("INSERT INTO recall_meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(SCHEMA_VERSION));
    }
    this.schemaReady = true;
  }

  async ping(): Promise<{ ok: true; recallDO: true }> {
    this.ensure();
    return { ok: true, recallDO: true };
  }

  /** 取证用：量各表实际字节（DO SQLite 禁止 pragma，用字段 length 求和）。 */
  async measureBytes(): Promise<Record<string, number>> {
    this.ensure();
    const tables: Record<string, string> = {
      recall: "SELECT COALESCE(SUM(length(body)+length(frontmatter_json)+length(path)),0) AS b FROM recall_entries",
      notes: "SELECT COALESCE(SUM(length(body)+length(COALESCE(ciphertext,''))+length(path)),0) AS b FROM private_notes",
      workflow: "SELECT COALESCE(SUM(length(data_json)),0) AS b FROM workflow_templates",
      lifecycle: "SELECT COALESCE(SUM(length(data_json)),0) AS b FROM lifecycle_records",
    };
    const out: Record<string, number> = {};
    for (const [k, sql] of Object.entries(tables)) {
      const rows = this.sql.exec(sql).toArray() as { b: number }[];
      out[k] = Number(rows[0]?.b ?? 0);
    }
    out.total_content = Object.values(out).reduce((a, b) => a + b, 0);
    return out;
  }

  // ---- Recall ----------------------------------------------------------------

  async recallList(prefix?: string, maxEntries = 200): Promise<Record<string, unknown>[]> {
    this.ensure();
    let rows: Record<string, unknown>[];
    if (prefix) {
      rows = this.sql.exec("SELECT path, size_bytes, created_at, updated_at FROM recall_entries WHERE path LIKE ? ORDER BY path LIMIT ?", prefix + "%", maxEntries).toArray();
    } else {
      rows = this.sql.exec("SELECT path, size_bytes, created_at, updated_at FROM recall_entries ORDER BY path LIMIT ?", maxEntries).toArray();
    }
    return rows;
  }

  /** Experience-card capture/preview: normalize, warn, find similar, propose a plan. */
  async recallCardCapture(input: CardRequest & { max_results?: number }): Promise<Record<string, unknown>> {
    this.ensure();
    const { card, warnings } = this.normalizeCardOrThrow("CAPTURE_CARD_FAILED", input);
    const maxResults = Math.min(Math.max(input.max_results ?? 8, 1), 50);
    let similar: Record<string, unknown>[] = [];
    try {
      similar = await this.search(
        [card.title, card.content, card.project, card.type, ...(card.tags ?? [])].join(" "),
        { prefix: "recall/managed/cards/", maxResults },
      );
    } catch { similar = []; }

    let action = "create_card";
    let reason = "no similar card found";
    if (similar.length > 0) {
      action = "review_similar_then_merge_or_supersede";
      reason = "similar cards found; review before writing to avoid duplicates";
    }
    if (warnings.length > 0) {
      action = "review_before_write";
      reason = "candidate has warnings";
    }
    return {
      ok: true,
      card,
      warnings,
      capture_plan: {
        recommended_action: action,
        reason,
        auto_write: false,
        needs_review: true,
        target_path: card.path,
        write_endpoint: "POST /v1/recall/cards",
        write_status: card.status,
      },
      similar_results: similar,
      similar_count: similar.length,
    };
  }

  /** Card validation failures are caller errors, never internal failures. */
  private normalizeCardOrThrow(code: string, input: CardRequest): { card: Card; warnings: string[] } {
    try {
      return normalizeCard(input);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(code, err instanceof Error ? err.message : String(err), 400);
    }
  }

  /** Write one normalized experience card; warnings need explicit allowance. */
  async recallCardWrite(input: CardRequest & { confirmed?: boolean; allow_warnings?: boolean; overwrite?: boolean }): Promise<Record<string, unknown>> {
    this.ensure();
    if (!input.confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm card write", 400);
    const { card, warnings } = this.normalizeCardOrThrow("WRITE_CARD_FAILED", input);
    if (warnings.length > 0 && !input.allow_warnings) {
      throw new AppError("CARD_REVIEW_REQUIRED", `card review required: ${warnings.join("; ")}`, 400);
    }
    const now = nowISO();
    await this.recallWrite(card.path, renderCardMarkdown(card, now), { overwrite: !!input.overwrite, confirmed: true });
    const stored = await this.recallRead(card.path);
    return {
      ok: true,
      card,
      warnings,
      recall: stored ? { path: stored.path, frontmatter: stored.frontmatter, content: stored.content, size_bytes: stored.size_bytes } : null,
      index_policy: "cards are indexed through Recall search over path, title, frontmatter and body; external embedding index may rebuild from recall/managed/cards/",
    };
  }

  /** Experience cards for the UI: frontmatter flattened next to path/body. */
  async recallCards(prefix = "recall/managed/cards/"): Promise<Record<string, unknown>[]> {
    this.ensure();
    const rows = this.sql
      .exec(
        "SELECT path, body, frontmatter_json, size_bytes FROM recall_entries WHERE path LIKE ? ORDER BY path",
        prefix + "%",
      )
      .toArray() as unknown as { path: string; body: string; frontmatter_json: string; size_bytes: number }[];
    return rows.map((r) => {
      let frontmatter: Record<string, unknown> = {};
      try { frontmatter = JSON.parse(r.frontmatter_json) as Record<string, unknown>; } catch { /* empty */ }
      return { path: r.path, ...frontmatter, frontmatter, body: r.body, size_bytes: r.size_bytes };
    });
  }

  async recallRead(path: string): Promise<{ path: string; content: string; frontmatter: Frontmatter; size_bytes: number } | null> {    this.ensure();
    if (isPrivateNotePath(path)) throw new AppError("VALIDATION", "private notes use private_note_manage", 400);
    const rows = this.sql.exec("SELECT body, frontmatter_json, size_bytes FROM recall_entries WHERE path=?", path).toArray();
    const r = rows[0] as { body: string; frontmatter_json: string; size_bytes: number } | undefined;
    if (!r) return null;
    return { path, content: r.body, frontmatter: JSON.parse(r.frontmatter_json), size_bytes: r.size_bytes };
  }

  /**
   * Full Markdown document (frontmatter + body). Edits must operate on this:
   * rewriting only the body would silently drop frontmatter on the next write.
   */
  async recallDocument(path: string): Promise<{ path: string; content: string; frontmatter: Frontmatter; size_bytes: number } | null> {
    const doc = await this.recallRead(path);
    if (!doc) return null;
    return { ...doc, content: buildFrontmatter(doc.frontmatter, doc.content) };
  }

  async recallWrite(path: string, content: string, opts: { overwrite?: boolean; confirmed?: boolean } = {}): Promise<{ ok: true; path: string }> {
    this.ensure();
    if (!isAllowedRecallPath(path)) throw new AppError("VALIDATION", "disallowed recall path", 400);
    if (new TextEncoder().encode(content).length > MAX_FILE_BYTES) throw new AppError("VALIDATION", "file too large", 400);
    const exists = this.sql.exec("SELECT path FROM recall_entries WHERE path=?", path).toArray().length > 0;
    if (exists && !opts.overwrite) throw new AppError("CONFLICT", "file exists; set overwrite", 409);
    // Writing outside inbox needs confirmation.
    if (!path.includes("/inbox/") && path !== "profile.md" && !opts.confirmed) {
      throw new AppError("CONFIRMATION_NEEDED", "confirm write outside inbox", 400);
    }
    const { frontmatter, body } = splitFrontmatter(content);
    const meta = metadataFrom(frontmatter);
    const now = nowISO();
    this.sql.exec(
      `INSERT INTO recall_entries(path, body, frontmatter_json, scope, status, confidence, size_bytes, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET body=excluded.body, frontmatter_json=excluded.frontmatter_json,
         scope=excluded.scope, status=excluded.status, confidence=excluded.confidence,
         size_bytes=excluded.size_bytes, updated_at=excluded.updated_at`,
      path, body, JSON.stringify(frontmatter), meta.scope ?? inferScope(path), meta.status ?? "active",
      meta.confidence ?? "unknown", new TextEncoder().encode(content).length, now, now,
    );
    return { ok: true, path };
  }

  async recallDelete(path: string, opts: { confirmed?: boolean } = {}): Promise<{ ok: true }> {
    this.ensure();
    if (!opts.confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm delete", 400);
    this.sql.exec("DELETE FROM recall_entries WHERE path=?", path);
    return { ok: true };
  }

  async recallMove(from: string, to: string): Promise<{ ok: true }> {
    this.ensure();
    if (!isAllowedRecallPath(to)) throw new AppError("VALIDATION", "disallowed target path", 400);
    const row = this.sql.exec("SELECT body, frontmatter_json, size_bytes, created_at FROM recall_entries WHERE path=?", from).toArray()[0] as
      { body: string; frontmatter_json: string; size_bytes: number; created_at: string } | undefined;
    if (!row) throw new AppError("NOT_FOUND", "source not found", 404);
    await this.ctx.storage.transaction(async () => {
      this.sql.exec("DELETE FROM recall_entries WHERE path=?", from);
      this.sql.exec(
        "INSERT OR REPLACE INTO recall_entries(path, body, frontmatter_json, scope, status, confidence, size_bytes, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
        to, row.body, row.frontmatter_json, inferScope(to), "active", "unknown", row.size_bytes, row.created_at, nowISO(),
      );
    });
    return { ok: true };
  }

  /** Field-weighted lexical search (filename+8, frontmatter+7, title+6, path+5, body+1). */
  async search(query: string, opts: { prefix?: string; excludePrefix?: string; maxResults?: number } = {}): Promise<Record<string, unknown>[]> {
    this.ensure();
    const terms = query.split(/\s+/).map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (terms.length === 0) return [];
    const max = Math.min(opts.maxResults ?? 50, 200);
    const queryLower = query.toLowerCase();
    const rows = (opts.prefix
      ? this.sql.exec(
          "SELECT path, body, frontmatter_json FROM recall_entries WHERE path >= ? AND path < ?",
          opts.prefix,
          opts.prefix + "\uffff",
        )
      : this.sql.exec("SELECT path, body, frontmatter_json FROM recall_entries")
    ).toArray() as { path: string; body: string; frontmatter_json: string }[];

    const scored: { path: string; score: number; snippet: string; matched: string[]; frontmatter: Frontmatter }[] = [];
    for (const row of rows) {
      if (opts.prefix && !row.path.startsWith(opts.prefix)) continue;
      if (opts.excludePrefix && row.path.startsWith(opts.excludePrefix)) continue;
      const fm = JSON.parse(row.frontmatter_json) as Frontmatter;
      const filename = (row.path.split("/").pop() ?? "").toLowerCase();
      const title = String(fm.title ?? "").toLowerCase();
      const fmText = Object.values(fm).join(" ").toLowerCase();
      const lowerBody = row.body.toLowerCase();
      const lowerPath = row.path.toLowerCase();
      let score = 0;
      const matched: string[] = [];
      for (const term of terms) {
        let hit = false;
        if (filename.includes(term)) { score += 8; hit = true; }
        if (fmText.includes(term)) { score += 7; hit = true; }
        if (title.includes(term)) { score += 6; hit = true; }
        if (lowerPath.includes(term)) { score += 5; hit = true; }
        const bodyHits = countOccurrences(lowerBody, term);
        if (bodyHits > 0) { score += bodyHits; hit = true; }
        if (hit) matched.push(term);
      }
      if (lowerBody.includes(queryLower) || lowerPath.includes(queryLower)) score += 20;
      if (score > 0) {
        scored.push({ path: row.path, score, snippet: makeSnippet(row.body, lowerBody, terms[0]), matched, frontmatter: fm });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return scored.slice(0, max).map((s) => ({
      path: s.path, score: s.score, snippet: s.snippet, matched_terms: s.matched, frontmatter: s.frontmatter,
    }));
  }

  /** Fetch candidate Recall texts for semantic search in a single RPC. */
  async recallBatchForSemantic(prefix?: string, maxEntries = 500): Promise<{ id: string; text: string }[]> {
    this.ensure();
    const limit = Math.min(Math.max(maxEntries || 500, 1), 1000);
    const rows = (prefix
      ? this.sql.exec(
          "SELECT path, body, frontmatter_json FROM recall_entries WHERE path >= ? AND path < ? ORDER BY path LIMIT ?",
          prefix,
          prefix + "\uffff",
          limit,
        )
      : this.sql.exec("SELECT path, body, frontmatter_json FROM recall_entries ORDER BY path LIMIT ?", limit)
    ).toArray() as { path: string; body: string; frontmatter_json: string }[];
    return rows.map((row) => {
      let fm: Frontmatter = {};
      try { fm = JSON.parse(row.frontmatter_json) as Frontmatter; } catch { /* empty */ }
      return {
        id: row.path,
        text: ((fm.title ?? "") + " " + row.body).slice(0, 8000),
      };
    });
  }

  /** Scan Recall markdown entries inside the DO in a single RPC. */
  async recallLint(opts: {
    prefix?: string; maxEntries?: number; maxFindings?: number; terms?: string[]; regex?: boolean;
  } = {}): Promise<Record<string, unknown>> {
    this.ensure();
    const terms = Array.isArray(opts.terms) && opts.terms.length > 0
      ? opts.terms.map(String)
      : ["Connector", "connector", "CONNECTOR", "connectors", "connector_"];
    const regex = opts.regex === true;
    const expressions = regex ? terms.map((term) => new RegExp(term)) : null;
    const maxEntries = Math.min(Math.max(opts.maxEntries ?? 200, 1), 1000);
    const maximum = Math.min(Math.max(opts.maxFindings ?? 200, 1), 1000);
    const rows = (opts.prefix
      ? this.sql.exec(
          "SELECT path, body FROM recall_entries WHERE path >= ? AND path < ? ORDER BY path LIMIT ?",
          opts.prefix,
          opts.prefix + "\uffff",
          maxEntries,
        )
      : this.sql.exec("SELECT path, body FROM recall_entries ORDER BY path LIMIT ?", maxEntries)
    ).toArray() as { path: string; body: string }[];

    const findings: Record<string, unknown>[] = [];
    let filesScanned = 0;
    for (const row of rows) {
      if (findings.length >= maximum || !row.path.toLowerCase().endsWith(".md")) continue;
      if (opts.prefix && !row.path.startsWith(opts.prefix)) continue;
      filesScanned++;
      const lines = row.body.split("\n");
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        for (let termIndex = 0; termIndex < terms.length; termIndex++) {
          const matched = regex ? expressions![termIndex].test(lines[lineIndex]) : lines[lineIndex].includes(terms[termIndex]);
          if (matched) findings.push({ path: row.path, line: lineIndex + 1, term: terms[termIndex], text: lines[lineIndex] });
          if (findings.length >= maximum) break;
        }
        if (findings.length >= maximum) break;
      }
    }
    return {
      terms, regex, files_scanned: filesScanned, finding_count: findings.length,
      findings, truncated: findings.length >= maximum,
    };
  }

  /** Compact context index for MCP agentdock_context (category quotas + byte budget). */
  async contextIndex(budgetBytes = 3000): Promise<Record<string, unknown>> {
    this.ensure();
    const rows = this.sql.exec("SELECT path, body, frontmatter_json, status, confidence FROM recall_entries").toArray() as
      { path: string; body: string; frontmatter_json: string; status: string; confidence: string }[];
    const groups: Record<string, string[]> = { profile: [], project: [], verified_fact: [], runbook: [], card: [] };
    for (const r of rows) {
      const fm = JSON.parse(r.frontmatter_json) as Frontmatter;
      const title = fm.title || r.path.split("/").pop() || r.path;
      const line = `- [${title}](${r.path})`;
      const scope = fm.scope || inferScope(r.path);
      if (scope === "profile") groups.profile.push(line);
      else if (scope === "project") groups.project.push(line);
      else if (scope === "card") groups.card.push(line);
      else if (r.path.includes("runbooks/")) groups.runbook.push(line);
      else if (r.status === "active" && r.confidence === "high" && fm.verified_at) groups.verified_fact.push(line);
    }
    const quotas: Record<string, number> = { profile: 1, project: 2, verified_fact: 4, runbook: 6, card: 6 };
    const picked: string[] = [];
    let omitted = 0;
    let bytes = 0;
    for (const [key, limit] of Object.entries(quotas)) {
      const lines = groups[key].slice(0, limit);
      omitted += Math.max(0, groups[key].length - limit);
      for (const line of lines) {
        const cost = new TextEncoder().encode(line).length + 1;
        if (bytes + cost > budgetBytes) { omitted++; continue; }
        picked.push(line);
        bytes += cost;
      }
    }
    return { index: picked.join("\n"), truncated: omitted > 0, omitted_count: omitted, bytes };
  }

  /**
   * Compact `{name, description}` index of Recall entries for the shared half of
   * MCP agentdock_context (the Go edition exposes BuildContextIndex items).
   */
  async recallIndexItems(limit = 60): Promise<{ name: string; description: string }[]> {
    this.ensure();
    const rows = this.sql
      .exec("SELECT path, frontmatter_json FROM recall_entries ORDER BY updated_at DESC LIMIT ?", Math.min(Math.max(limit, 1), 200))
      .toArray() as { path: string; frontmatter_json: string }[];
    return rows.map((row) => {
      let frontmatter: Frontmatter = {};
      try { frontmatter = JSON.parse(row.frontmatter_json) as Frontmatter; } catch { /* keep empty */ }
      const title = frontmatter.title || row.path.split("/").pop() || row.path;
      const description = [title, frontmatter.scope, frontmatter.summary].filter(Boolean).join(" · ").slice(0, 360);
      return { name: row.path, description };
    });
  }

  /** Workflow dispatcher used by the MCP workflow_template_manage tool. */
  async workflow(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.ensure();
    const id = String(args.template_id ?? args.id ?? "");
    const version = String(args.template_version ?? args.version ?? "");
    switch (action) {
      case "list": {
        const status = String(args.template_status ?? "");
        if (status && status !== "active" && status !== "retired") throw new AppError("VALIDATION", "template_status must be active or retired", 400);
        const templates = status ? await this.workflowList(status) : await this.workflowCurrentList();
        return { ok: true, action, templates, count: templates.length };
      }
      case "publish": {
        const template = args.template;
        if (!template || typeof template !== "object") throw new AppError("VALIDATION", "template is required", 400);
        const result = await this.workflowPublish(template as Record<string, unknown>);
        return { ok: true, action, template_id: result.id, template_summary: result };
      }
      case "retire": {
        if (!id || !version) throw new AppError("VALIDATION", "template_id and template_version are required", 400);
        const result = await this.workflowRetire(id, version);
        return { ok: true, action, template_id: id, template_summary: result };
      }
      case "get": {
        if (!id) throw new AppError("VALIDATION", "template_id is required", 400);
        const resolvedVersion = version || await this.workflowCurrentVersion(id);
        return { ok: true, action, template: await this.workflowGet(id, resolvedVersion) };
      }
      case "get_many": {
        const ids = [...new Set((Array.isArray(args.template_ids) ? args.template_ids : []).map((v) => String(v).trim()).filter(Boolean))];
        if (ids.length < 2 || ids.length > 3) throw new AppError("VALIDATION", "template_ids must contain 2 or 3 distinct ids", 400);
        const templates: Record<string, unknown>[] = [];
        for (const templateId of ids) {
          templates.push(await this.workflowGet(templateId, await this.workflowCurrentVersion(templateId)));
        }
        return {
          ok: true, action, templates, count: templates.length,
          composition_required: true, next_required_action: WORKFLOW_COMPOSITION_NEXT_ACTION,
        };
      }
      case "match":
        return { ok: true, action, candidates: await this.workflowMatch(String(args.goal ?? "")) };
      case "vector_index":
        // The Go registry persists per-template embedding vectors on disk. Workers
        // has no filesystem and no vector store (no R2/Vectorize in scope), so there
        // is nothing to export. Fail loudly instead of returning an empty index.
        throw new AppError(
          "WORKFLOW_VECTOR_INDEX_UNSUPPORTED",
          "workflow template vector index is not implemented in the Workers edition: template vectors are never persisted (no filesystem, no R2/Vectorize binding)",
          501,
        );
      default:
        throw new AppError("VALIDATION", `unknown workflow action ${action}`, 400);
    }
  }

  /** One row per template id: the active row wins, then the highest version. */
  private async workflowCurrentList(): Promise<Record<string, unknown>[]> {
    const rows = this.sql.exec(
      "SELECT id, version, status, hash, published_at, retired_at FROM workflow_templates ORDER BY id ASC, published_at DESC",
    ).toArray() as unknown as Record<string, unknown>[];
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      const id = String(row.id);
      const current = byId.get(id);
      if (!current) { byId.set(id, row); continue; }
      const rank = (r: Record<string, unknown>) => (r.status === "active" ? 1 : 0);
      if (rank(row) > rank(current)) byId.set(id, row);
    }
    return [...byId.values()];
  }

  private async workflowCurrentVersion(id: string): Promise<string> {
    const rows = this.sql.exec(
      "SELECT version FROM workflow_templates WHERE id=? AND status='active' ORDER BY published_at DESC LIMIT 1",
      id,
    ).toArray() as { version: string }[];
    if (!rows[0]) throw new AppError("NOT_FOUND", "template not found", 404);
    return rows[0].version;
  }

  // ---- Workflow templates ----------------------------------------------------

  async workflowList(status = "active"): Promise<Record<string, unknown>[]> {
    this.ensure();
    return this.sql.exec(
      "SELECT id, version, status, hash, published_at, retired_at FROM workflow_templates WHERE status=? ORDER BY id ASC, version DESC",
      status,
    ).toArray();
  }

  async workflowGet(id: string, version: string): Promise<Record<string, unknown>> {
    this.ensure();
    const rows = this.sql.exec("SELECT data_json, status, hash, published_at FROM workflow_templates WHERE id=? AND version=?", id, version).toArray();
    if (!rows[0]) throw new AppError("NOT_FOUND", "template not found", 404);
    const r = rows[0] as { data_json: string; status: string; hash: string; published_at: string };
    return { ...JSON.parse(r.data_json), status: r.status, hash: r.hash, published_at: r.published_at };
  }

  async workflowPublish(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.ensure();
    const id = String(input.id ?? "").trim();
    const version = String(input.version ?? "").trim();
    if (!/^[A-Za-z0-9._-]+$/.test(id) || !/^[A-Za-z0-9._-]+$/.test(version)) {
      throw new AppError("VALIDATION", "invalid id/version", 400);
    }
    const steps = input.steps as unknown[] | undefined;
    const conditions = input.completion_conditions as unknown[] | undefined;
    if (!Array.isArray(steps) || steps.length < 1) throw new AppError("VALIDATION", "at least one step required", 400);
    if (!Array.isArray(conditions) || conditions.length < 1) throw new AppError("VALIDATION", "at least one completion condition required", 400);

    const exists = this.sql.exec("SELECT id FROM workflow_templates WHERE id=? AND version=?", id, version).toArray().length > 0;
    if (exists) throw new AppError("WORKFLOW_VERSION_IMMUTABLE", "version already published", 409);

    const hash = await this.simpleHash(JSON.stringify({ id, version, steps, conditions, match: input.match }));
    const now = nowISO();
    await this.ctx.storage.transaction(async () => {
      this.sql.exec(
        "INSERT INTO workflow_templates(id, version, data_json, status, hash, published_at) VALUES(?,?,?,?,?,?)",
        id, version, JSON.stringify(input), "active", hash, now,
      );
      // Publishing a new version retires older active versions of same id.
      this.sql.exec("UPDATE workflow_templates SET status='retired', retired_at=? WHERE id=? AND version<>? AND status='active'", now, id, version);
    });
    return { ok: true, id, version, hash, status: "active" };
  }

  async workflowRetire(id: string, version: string): Promise<Record<string, unknown>> {
    this.ensure();
    const row = this.sql.exec("SELECT status FROM workflow_templates WHERE id=? AND version=?", id, version).toArray()[0] as { status: string } | undefined;
    if (!row) throw new AppError("NOT_FOUND", "template not found", 404);
    if (row.status !== "active") throw new AppError("CONFLICT", "template not active", 409);
    this.sql.exec("UPDATE workflow_templates SET status='retired', retired_at=? WHERE id=? AND version=?", nowISO(), id, version);
    return { ok: true, id, version, status: "retired" };
  }

  /** Lexical match over latest active version per id; keyword+15, type+80, device+5. */
  async workflowMatch(goal: string): Promise<Record<string, unknown>[]> {
    this.ensure();
    const goalLower = goal.toLowerCase();
    const terms = goalLower.split(/\s+/).filter(Boolean);
    const active = this.sql.exec("SELECT id, version, data_json FROM workflow_templates WHERE status='active'").toArray() as
      { id: string; version: string; data_json: string }[];
    // Latest version per id.
    const latest = new Map<string, { id: string; version: string; data: Record<string, any> }>();
    for (const r of active) {
      if (!latest.has(r.id)) latest.set(r.id, { id: r.id, version: r.version, data: JSON.parse(r.data_json) });
    }
    const scored: { id: string; version: string; score: number; reason: string }[] = [];
    for (const t of latest.values()) {
      let score = 0;
      const reasons: string[] = [];
      const keywords = (t.data.match?.keywords ?? []) as string[];
      for (const kw of keywords) {
        if (terms.some((term) => kw.toLowerCase().includes(term) || term.includes(kw.toLowerCase()))) { score += 15; reasons.push(`keyword:${kw}`); }
      }
      if (t.data.match?.type && goalLower.includes(String(t.data.match.type).toLowerCase())) { score += 80; reasons.push("type"); }
      for (const d of (t.data.match?.devices ?? []) as string[]) {
        if (goalLower.includes(d.toLowerCase())) { score += 5; reasons.push(`device:${d}`); }
      }
      scored.push({ id: t.id, version: t.version, score, reason: reasons.join(",") });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  private async simpleHash(text: string): Promise<string> {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    let s = "";
    for (const b of new Uint8Array(d)) s += b.toString(16).padStart(2, "0");
    return "sha256:" + s;
  }

  // ---- Private notes ---------------------------------------------------------

  async privateNoteStatus(action = "check"): Promise<Record<string, unknown>> {
    this.ensure();
    const rows = this.sql.exec("SELECT path, frontmatter_json, updated_at, ciphertext FROM private_notes ORDER BY path").toArray() as
      { path: string; frontmatter_json: string; updated_at: string; ciphertext: string | null }[];
    const missing = rows.filter((r) => !r.ciphertext).map((r) => r.path);
    const result: Record<string, unknown> = {
      action: action || "check",
      root: PRIVATE_NOTE_ROOT,
      notes_count: rows.length,
      encrypted_backup_ok: missing.length === 0,
      // Plaintext lives in DO SQLite, so it can never reach a Git worktree.
      plaintext_git_ignored: true,
      keys_git_ignored: true,
      missing_encrypted: missing,
    };
    if (action === "list") {
      result.notes = rows.map((r) => this.noteSummary(r.path, r.frontmatter_json, r.updated_at));
      result.count = rows.length;
    }
    return result;
  }

  /** Metadata-only search — never returns note body. */
  async privateNoteSearch(query: string): Promise<Record<string, unknown>[]> {
    this.ensure();
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = this.sql.exec("SELECT path, frontmatter_json, updated_at FROM private_notes").toArray() as
      { path: string; frontmatter_json: string; updated_at: string }[];
    const out: Record<string, unknown>[] = [];
    for (const r of rows) {
      const fm = JSON.parse(r.frontmatter_json) as Frontmatter;
      const haystack = [r.path, fm.title, fm.summary, fm.category, fm.tags].filter(Boolean).join(" ").toLowerCase();
      if (terms.every((t) => haystack.includes(t))) {
        out.push(this.noteSummary(r.path, r.frontmatter_json, r.updated_at));
      }
    }
    return out;
  }

  async privateNoteRead(path: string, maxBytes?: number): Promise<Record<string, unknown> | null> {
    this.ensure();
    const rows = this.sql.exec("SELECT body, frontmatter_json, updated_at FROM private_notes WHERE path=?", path).toArray();
    const r = rows[0] as { body: string; frontmatter_json: string; updated_at: string } | undefined;
    if (!r) return null;
    const limit = Math.min(Math.max(maxBytes ?? 256_000, 1), 1_048_576);
    const full = r.body;
    const bytes = new TextEncoder().encode(full);
    const truncated = bytes.length > limit;
    const content = truncated ? new TextDecoder().decode(bytes.slice(0, limit)) : full;
    return {
      action: "read", root: PRIVATE_NOTE_ROOT, path, content, truncated,
      contains_secret: containsSecret(full + " " + r.frontmatter_json),
      updated_at: r.updated_at,
    };
  }

  /**
   * Write a private note. `path` is derived from `category`/`title` when omitted,
   * mirroring the Go store; the encrypted backup is AES-GCM ciphertext in the
   * same row (Workers has no age identity file on disk).
   */
  async privateNoteUpsert(input: PrivateNoteWriteInput, master?: Uint8Array | number[]): Promise<Record<string, unknown>> {
    this.ensure();
    if (!input.confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm private note write", 400);
    const content = String(input.content ?? "");
    if (content.trim() === "") throw new AppError("VALIDATION", "content is required", 400);

    const normalized = normalizeNotePath(input);
    const exists = this.sql.exec("SELECT path FROM private_notes WHERE path=?", normalized).toArray().length > 0;
    if (exists && !input.overwrite) throw new AppError("PRIVATE_NOTE_EXISTS", "note exists; set overwrite", 409);

    const now = nowISO();
    const parsed = splitFrontmatter(content);
    const frontmatter: Frontmatter = { ...parsed.frontmatter };
    const fill = (key: string, value: string | undefined) => {
      if (!frontmatter[key] && value && value !== "") frontmatter[key] = value;
    };
    fill("title", String(input.title ?? "").trim());
    fill("summary", String(input.summary ?? "").trim());
    fill("category", String(input.category ?? "").trim());
    fill("tags", (input.tags ?? []).join(","));
    fill("created_at", now);
    frontmatter.updated_at = now;

    let ciphertext: string | null = null;
    const masterBytes = asMasterBytes(master);
    if (masterBytes) {
      ciphertext = await encryptBackup(masterBytes, normalized, buildFrontmatter(frontmatter, parsed.body));
    }
    this.sql.exec(
      `INSERT INTO private_notes(path, body, frontmatter_json, ciphertext, created_at, updated_at) VALUES(?,?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET body=excluded.body, frontmatter_json=excluded.frontmatter_json,
         ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`,
      normalized, parsed.body, JSON.stringify(frontmatter), ciphertext, now, now,
    );
    return {
      action: "write", root: PRIVATE_NOTE_ROOT, path: normalized,
      written: true, encrypted: !!ciphertext, algorithm: "AES-GCM-256",
    };
  }

  /** Encryption maintenance. `init*` is a no-op: the master key is a Worker secret. */
  async privateNoteMaintain(action: string, master?: Uint8Array | number[]): Promise<Record<string, unknown>> {
    this.ensure();
    const normalizedAction = (action || "sync-encrypted").trim().toLowerCase();
    if (normalizedAction === "init" || normalizedAction === "init-encryption") {
      return {
        action: "init", root: PRIVATE_NOTE_ROOT, identity_created: false, algorithm: "AES-GCM-256",
        note: "Workers edition derives the private-note key from the NEXUS_MASTER_SECRET Worker secret; there is no per-store identity file to create",
      };
    }
    if (normalizedAction !== "sync-encrypted" && normalizedAction !== "encrypt-all") {
      throw new AppError(
        "INVALID_PRIVATE_NOTE_MAINTENANCE_ACTION",
        "maintenance action must be init, init-encryption, sync-encrypted, or encrypt-all",
        400,
      );
    }
    const masterBytes = asMasterBytes(master);
    if (!masterBytes) throw new AppError("ENCRYPTION_KEY_UNAVAILABLE", "master secret unavailable", 500);
    const rows = this.sql.exec("SELECT path, body, frontmatter_json FROM private_notes").toArray() as
      { path: string; body: string; frontmatter_json: string }[];
    let encrypted = 0;
    for (const row of rows) {
      const frontmatter = JSON.parse(row.frontmatter_json) as Frontmatter;
      const ciphertext = await encryptBackup(masterBytes, row.path, buildFrontmatter(frontmatter, row.body));
      this.sql.exec("UPDATE private_notes SET ciphertext=?, updated_at=? WHERE path=?", ciphertext, nowISO(), row.path);
      encrypted++;
    }
    return { action: normalizedAction, root: PRIVATE_NOTE_ROOT, encrypted_count: encrypted, algorithm: "AES-GCM-256" };
  }

  /** Verify encrypted backups decrypt to the current plaintext (when master provided). */
  async privateNoteBackupStatus(master?: Uint8Array | number[]): Promise<Record<string, unknown>> {
    this.ensure();
    const masterBytes = asMasterBytes(master);
    const rows = this.sql.exec("SELECT path, body, ciphertext FROM private_notes").toArray() as
      { path: string; body: string; ciphertext: string | null }[];
    let ok = 0, stale = 0, missing = 0, invalid = 0;
    for (const r of rows) {
      if (!r.ciphertext) { missing++; continue; }
      if (!masterBytes) { ok++; continue; }
      try {
        const plain = await decryptBackup(masterBytes, r.path, r.ciphertext);
        const { body } = splitFrontmatter(plain);
        if (body === r.body) ok++;
        else stale++;
      } catch { invalid++; }
    }
    return { total: rows.length, ok, stale, missing, invalid, encrypted_backup_ok: missing === 0 && stale === 0 && invalid === 0 };
  }

  /** Single-scan combined status + backup verification for `/v1/private-notes/status`. */
  async privateNoteFullStatus(master?: Uint8Array | number[]): Promise<Record<string, unknown>> {
    this.ensure();
    const masterBytes = asMasterBytes(master);
    const rows = this.sql.exec("SELECT path, body, ciphertext FROM private_notes ORDER BY path").toArray() as
      { path: string; body: string; ciphertext: string | null }[];
    let ok = 0, stale = 0, missing = 0, invalid = 0;
    const missingEncrypted: string[] = [];
    for (const r of rows) {
      if (!r.ciphertext) {
        missing++;
        missingEncrypted.push(r.path);
        continue;
      }
      if (!masterBytes) { ok++; continue; }
      try {
        const plain = await decryptBackup(masterBytes, r.path, r.ciphertext);
        const { body } = splitFrontmatter(plain);
        if (body === r.body) ok++;
        else stale++;
      } catch { invalid++; }
    }
    return {
      total: rows.length,
      ok,
      stale,
      missing,
      invalid,
      action: "check",
      root: PRIVATE_NOTE_ROOT,
      notes_count: rows.length,
      encrypted_backup_ok: missing === 0 && stale === 0 && invalid === 0,
      plaintext_git_ignored: true,
      keys_git_ignored: true,
      missing_encrypted: missingEncrypted,
    };
  }

  async privateNoteDelete(path: string, confirmed: boolean): Promise<{ ok: true }> {
    this.ensure();
    if (!confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm delete", 400);
    this.sql.exec("DELETE FROM private_notes WHERE path=?", path);
    return { ok: true };
  }

  /** Metadata-only note summary; safe fields only, never the body. */
  private noteSummary(path: string, frontmatterJson: string, updatedAt: string): Record<string, unknown> {
    const fm = JSON.parse(frontmatterJson) as Frontmatter;
    return {
      path,
      category: fm.category,
      title: fm.title,
      summary: fm.summary,
      tags: fm.tags ? String(fm.tags).split(/[,，;；\s]+/).filter(Boolean) : undefined,
      updated_at: updatedAt,
      contains_secret: containsSecret(`${fm.title ?? ""} ${fm.summary ?? ""}`),
    };
  }

  // ---- Lifecycle -------------------------------------------------------------

  async lifecycleQuery(filter?: string | LifecycleQueryFilter): Promise<Record<string, unknown>[]> {
    this.ensure();
    const opts: LifecycleQueryFilter = typeof filter === "string"
      ? { evolution_id: filter }
      : (filter ?? {});
    if (opts.evolution_id) {
      const rows = this.sql.exec("SELECT data_json FROM lifecycle_records WHERE id=?", opts.evolution_id).toArray();
      return rows.map((r: any) => JSON.parse(r.data_json));
    }
    let records = this.sql.exec("SELECT data_json FROM lifecycle_records ORDER BY updated_at DESC").toArray()
      .map((r: any) => JSON.parse(r.data_json) as Record<string, unknown>);
    if (Array.isArray(opts.statuses) && opts.statuses.length > 0) {
      const allowed = new Set(opts.statuses);
      records = records.filter((r) => allowed.has(String(r.status ?? "")));
    }
    if (Array.isArray(opts.types) && opts.types.length > 0) {
      const allowed = new Set(opts.types);
      records = records.filter((r) => allowed.has(String(r.type ?? "")));
    }
    if (opts.scope) {
      records = records.filter((r) => String(r.scope ?? "") === opts.scope);
    }
    if (opts.project) {
      records = records.filter((r) => String(r.project ?? "") === opts.project);
    }
    if (opts.device) {
      records = records.filter((r) => String(r.device ?? "") === opts.device);
    }
    if (opts.query) {
      const q = opts.query.toLowerCase();
      records = records.filter((r) =>
        `${r.statement ?? ""} ${r.canonical_key ?? ""} ${r.title ?? ""}`.toLowerCase().includes(q),
      );
    }
    if (opts.limit && opts.limit > 0) {
      records = records.slice(0, opts.limit);
    }
    return records;
  }

  /**
   * Apply one lifecycle transition with optimistic concurrency.
   * Mirrors `Store.TransitionLifecycle`: operation idempotency is checked before
   * revision, and identity fields may never change once a record exists.
   */
  async lifecycleTransition(request: LifecycleTransition): Promise<LifecycleTransitionResult> {
    this.ensure();
    try {
      validateLifecycleTransition(request);
    } catch (err) { throw asLifecycleAppError(err); }

    const incoming = request.record;
    const digest = await lifecycleTransitionDigest(request);
    const existing = this.readLifecycle(incoming.evolution_id);

    if (existing) {
      const operation = findLifecycleOperation(existing.applied_operations, request.operation_id);
      if (operation) {
        if (operation.digest !== digest) {
          throw new AppError("LIFECYCLE_OPERATION_CONFLICT", "lifecycle operation conflict", 409);
        }
        return { record: existing, idempotent: true };
      }
      if (request.expected_revision !== existing.revision) {
        throw new AppError("LIFECYCLE_REVISION_CONFLICT", "lifecycle revision conflict", 409);
      }
      if (existing.policy_version !== request.policy_version) {
        throw new AppError("LIFECYCLE_POLICY_VERSION_CONFLICT", "lifecycle policy version conflict", 409);
      }
      try {
        validateLifecycleIdentity(existing, incoming);
      } catch (err) { throw asLifecycleAppError(err); }
    } else if (request.expected_revision !== 0) {
      throw new AppError("LIFECYCLE_REVISION_CONFLICT", "lifecycle revision conflict", 409);
    }

    const now = nowISO();
    const next: LifecycleRecord = {
      ...incoming,
      revision: request.expected_revision + 1,
      policy_version: request.policy_version,
      status: request.next_state,
      applied_operations: appendAppliedOperation(existing?.applied_operations, { id: request.operation_id, digest }),
      created_at: existing?.created_at || now,
      updated_at: now,
    };
    try {
      validateLifecycleRecord(next);
    } catch (err) { throw asLifecycleAppError(err); }

    this.sql.exec(
      `INSERT INTO lifecycle_records(id, data_json, updated_at) VALUES(?,?,?)
       ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at`,
      next.evolution_id, JSON.stringify(next), now,
    );
    return { record: next, idempotent: false };
  }

  private readLifecycle(evolutionId: string): LifecycleRecord | null {
    const rows = this.sql.exec("SELECT data_json FROM lifecycle_records WHERE id=?", evolutionId).toArray() as { data_json: string }[];
    if (!rows[0]) return null;
    const record = JSON.parse(rows[0].data_json) as LifecycleRecord;
    validateLifecycleRecord(record);
    return record;
  }
}

/** Full-text secret heuristic used for the safe `contains_secret` flag. */
function containsSecret(text: string): boolean {
  const lower = text.toLowerCase();
  return SECRET_MARKERS.some((marker) => lower.includes(marker));
}

interface PrivateNoteWriteInput {
  path?: string;
  category?: string;
  title?: string;
  summary?: string;
  tags?: string[];
  content?: string;
  confirmed?: boolean;
  overwrite?: boolean;
}

/** Resolve the stored path: explicit path wins, otherwise category/title derive one. */
function normalizeNotePath(input: PrivateNoteWriteInput): string {
  const raw = String(input.path ?? "").trim();
  let path = raw;
  if (!path) {
    const title = String(input.title ?? "").trim();
    if (!title) throw new AppError("VALIDATION", "path or title is required", 400);
    const category = safeSegment(String(input.category ?? "services")) || "services";
    path = `${category}/${safeSegment(title) || "note"}.md`;
  }
  const normalized = path.startsWith("private-notes/") ? path : "private-notes/" + path;
  if (!normalized.endsWith(".md") || normalized.includes("..")) {
    throw new AppError("VALIDATION", "invalid note path", 400);
  }
  return normalized;
}

function asMasterBytes(master?: Uint8Array | number[]): Uint8Array | null {
  if (!master || master.length === 0) return null;
  return master instanceof Uint8Array ? master : new Uint8Array(master);
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function makeSnippet(body: string, lowerBody: string, term: string): string {
  const idx = lowerBody.indexOf(term.toLowerCase());
  if (idx < 0) return body.slice(0, 160);
  const start = Math.max(0, idx - 60);
  return (start > 0 ? "…" : "") + body.slice(start, idx + term.length + 100);
}
