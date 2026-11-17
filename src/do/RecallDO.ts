import { DurableObject } from "cloudflare:workers";
import type { Env } from "./ControlDO";
import { RECALL_SCHEMA, splitRecallStatements, isAllowedRecallPath, isPrivateNotePath, inferScope } from "../lib/recall-schema";
import { splitFrontmatter, buildFrontmatter, metadataFrom, type Frontmatter } from "../lib/frontmatter";
import { nowISO } from "../lib/util";
import { AppError } from "../lib/errors";
import { encryptBackup, decryptBackup } from "../lib/crypto";

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 512 * 1024;

/**
 * RecallDO — index + content for Recall / Workflow / private notes / lifecycle.
 * All content lives in DO SQLite (Workers has no filesystem); big vectors/blobs
 * would use R2 in a later enhancement. Single DO = simple strong consistency.
 */
export class RecallDO extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;

  private meta(key: string): string | undefined {
    if (!this.hasTable("recall_meta")) return undefined;
    const rows = this.sql.exec("SELECT value FROM recall_meta WHERE key=?", key).toArray() as { value: string }[];
    return rows[0]?.value;
  }
  private hasTable(name: string): boolean {
    return this.sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", name).toArray().length > 0;
  }
  private ensure(): void {
    if (this.meta("schema_version") === String(SCHEMA_VERSION)) return;
    for (const stmt of splitRecallStatements(RECALL_SCHEMA)) this.sql.exec(stmt);
    this.sql.exec("INSERT INTO recall_meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(SCHEMA_VERSION));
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
    const rows = this.sql.exec("SELECT path, body, frontmatter_json FROM recall_entries").toArray() as
      { path: string; body: string; frontmatter_json: string }[];

    const scored: { path: string; score: number; snippet: string; matched: string[] }[] = [];
    for (const row of rows) {
      if (opts.prefix && !row.path.startsWith(opts.prefix)) continue;
      if (opts.excludePrefix && row.path.startsWith(opts.excludePrefix)) continue;
      const fm = JSON.parse(row.frontmatter_json) as Frontmatter;
      const filename = row.path.split("/").pop() ?? "";
      const title = fm.title ?? "";
      const fmText = Object.values(fm).join(" ");
      const lowerBody = row.body.toLowerCase();
      let score = 0;
      const matched: string[] = [];
      for (const term of terms) {
        let hit = false;
        if (filename.toLowerCase().includes(term)) { score += 8; hit = true; }
        if (fmText.toLowerCase().includes(term)) { score += 7; hit = true; }
        if (title.toLowerCase().includes(term)) { score += 6; hit = true; }
        if (row.path.toLowerCase().includes(term)) { score += 5; hit = true; }
        const bodyHits = lowerBody.split(term).length - 1;
        if (bodyHits > 0) { score += bodyHits; hit = true; }
        if (hit) matched.push(term);
      }
      if (lowerBody.includes(query.toLowerCase()) || row.path.toLowerCase().includes(query.toLowerCase())) score += 20;
      if (score > 0) {
        scored.push({ path: row.path, score, snippet: makeSnippet(row.body, terms[0]), matched });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    return scored.slice(0, max).map((s) => ({ path: s.path, score: s.score, snippet: s.snippet, matched_terms: s.matched }));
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

  /** Workflow dispatcher used by the MCP workflow_template_manage tool. */
  async workflow(action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.ensure();
    if (action === "list") return { templates: await this.workflowList() };
    if (action === "publish") return this.workflowPublish(args);
    if (action === "retire") return this.workflowRetire(String(args.id ?? ""), String(args.version ?? ""));
    if (action === "match") return { candidates: await this.workflowMatch(String(args.goal ?? "")) };
    if (action === "get") return this.workflowGet(String(args.id ?? ""), String(args.version ?? ""));
    throw new AppError("VALIDATION", `unknown workflow action ${action}`, 400);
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

  async privateNoteStatus(): Promise<Record<string, unknown>> {
    this.ensure();
    const count = (this.sql.exec("SELECT COUNT(*) AS n FROM private_notes").toArray() as { n: number }[])[0]?.n ?? 0;
    return { count, note: "Workers edition uses AES-GCM encryption (WebCrypto)" };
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
        out.push({ path: r.path, title: fm.title, summary: fm.summary, tags: fm.tags, category: fm.category, updated_at: r.updated_at });
      }
    }
    return out;
  }

  async privateNoteRead(path: string): Promise<Record<string, unknown> | null> {
    this.ensure();
    const rows = this.sql.exec("SELECT body, frontmatter_json, updated_at FROM private_notes WHERE path=?", path).toArray();
    const r = rows[0] as { body: string; frontmatter_json: string; updated_at: string } | undefined;
    if (!r) return null;
    return { path, body: r.body, frontmatter: JSON.parse(r.frontmatter_json), updated_at: r.updated_at };
  }

  async privateNoteWrite(path: string, content: string, master?: number[]): Promise<{ ok: true; path: string; encrypted: boolean }> {
    this.ensure();
    const normalized = path.startsWith("private-notes/") ? path : "private-notes/" + path;
    if (!normalized.endsWith(".md") || normalized.includes("..")) throw new AppError("VALIDATION", "invalid note path", 400);
    const { frontmatter, body } = splitFrontmatter(content);
    const now = nowISO();
    let ciphertext: string | null = null;
    if (master && master.length > 0) {
      // Encrypt the full canonical content (frontmatter + body) with AES-GCM.
      ciphertext = await encryptBackup(new Uint8Array(master), normalized, buildFrontmatter(frontmatter, body));
    }
    this.sql.exec(
      `INSERT INTO private_notes(path, body, frontmatter_json, ciphertext, created_at, updated_at) VALUES(?,?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET body=excluded.body, frontmatter_json=excluded.frontmatter_json,
         ciphertext=excluded.ciphertext, updated_at=excluded.updated_at`,
      normalized, body, JSON.stringify(frontmatter), ciphertext, now, now,
    );
    return { ok: true, path: normalized, encrypted: !!ciphertext };
  }

  /** Verify encrypted backups decrypt to the current plaintext (when master provided). */
  async privateNoteBackupStatus(master?: number[]): Promise<Record<string, unknown>> {
    this.ensure();
    const rows = this.sql.exec("SELECT path, body, frontmatter_json, ciphertext FROM private_notes").toArray() as
      { path: string; body: string; frontmatter_json: string; ciphertext: string | null }[];
    let ok = 0, stale = 0, missing = 0, invalid = 0;
    for (const r of rows) {
      if (!r.ciphertext) { missing++; continue; }
      if (!master || master.length === 0) { ok++; continue; }
      try {
        const plain = await decryptBackup(new Uint8Array(master), r.path, r.ciphertext);
        const { body } = splitFrontmatter(plain);
        if (body === r.body) ok++;
        else stale++;
      } catch { invalid++; }
    }
    return { total: rows.length, ok, stale, missing, invalid, encrypted_backup_ok: missing === 0 && stale === 0 && invalid === 0 };
  }

  async privateNoteDelete(path: string, confirmed: boolean): Promise<{ ok: true }> {
    this.ensure();
    if (!confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm delete", 400);
    this.sql.exec("DELETE FROM private_notes WHERE path=?", path);
    return { ok: true };
  }

  // ---- Lifecycle -------------------------------------------------------------

  async lifecycleQuery(evolutionId?: string): Promise<Record<string, unknown>[]> {
    this.ensure();
    if (evolutionId) {
      const rows = this.sql.exec("SELECT data_json FROM lifecycle_records WHERE id=?", evolutionId).toArray();
      return rows.map((r: any) => JSON.parse(r.data_json));
    }
    return this.sql.exec("SELECT data_json FROM lifecycle_records").toArray().map((r: any) => JSON.parse(r.data_json));
  }
}

function makeSnippet(body: string, term: string): string {
  const idx = body.toLowerCase().indexOf(term.toLowerCase());
  if (idx < 0) return body.slice(0, 160);
  const start = Math.max(0, idx - 60);
  return (start > 0 ? "…" : "") + body.slice(start, idx + term.length + 100);
}
