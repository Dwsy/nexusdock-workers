import type { Env } from "../do/ControlDO";
import { AppError, json } from "../lib/errors";
import { requireSession, requireFullSession, requireCsrf } from "./auth";
import { semanticRank } from "./ai";

async function recallStub(env: Env): Promise<any> {
  return env.RECALL.get(env.RECALL.idFromName("global"));
}

/** withDeviceOrAPIAccess: admin session OR enabled device token. */
async function authorize(request: Request, control: any): Promise<void> {
  const auth = request.headers.get("Authorization") ?? "";
  if (auth.startsWith("Bearer ")) {
    const identity = await control.authenticateDeviceToken(auth.slice(7).trim());
    if (identity?.enabled) return;
  }
  await requireSession(request, control);
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const b = await request.json();
    return b && typeof b === "object" ? b as Record<string, unknown> : {};
  } catch { throw new AppError("INVALID_JSON", "invalid JSON", 400); }
}

/**
 * Handle all shared-data routes. Returns null if the path isn't one of ours.
 */
export async function handleRecallRoute(
  request: Request,
  env: Env,
  control: any,
  path: string,
): Promise<Response | null> {
  const method = request.method.toUpperCase();
  const recall = await recallStub(env);

  // Recall CRUD + search
  if (path === "/v1/recall" && method === "GET") {
    await authorize(request, control);
    const url = new URL(request.url);
    const entries = await recall.recallList(url.searchParams.get("prefix") ?? undefined, Number(url.searchParams.get("max_entries")) || 200);
    return json({ ok: true, entries: (entries as Record<string, unknown>[]).map(asFileEntry) });
  }
  if (path === "/v1/recall" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    const written = await recall.recallWrite(String(b.path ?? ""), String(b.content ?? ""), { overwrite: !!b.overwrite, confirmed: !!b.confirmed });
    return json({ ok: true, recall: await requireEntry(recall, written.path) });
  }
  if (path === "/v1/recall/preview" && method === "POST") {
    await authorize(request, control);
    const b = await readJson(request);
    return json({ ok: true, preview: String(b.content ?? "").slice(0, 500) });
  }
  if (path === "/v1/recall/move" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    return json(await recall.recallMove(String(b.from_path ?? ""), String(b.to_path ?? "")));
  }
  if (path === "/v1/recall/search" && method === "POST") {
    await authorize(request, control);
    const b = await readJson(request);
    const query = String(b.query ?? "");
    const maxResults = b.max_results as number | undefined;
    const lexical = await recall.search(query, { prefix: b.prefix as string | undefined, excludePrefix: b.exclude_prefix as string | undefined, maxResults: Math.max(maxResults ?? 50, 50) });
    if (!b.semantic) return json({ ok: true, results: lexical });

    // P8 hybrid: fuse lexical ranking with embedding similarity (graceful degradation).
    const [cfg, semanticEntries] = await Promise.all([
      control.embeddingConfig(),
      recall.recallBatchForSemantic(b.prefix as string | undefined, 500) as Promise<{ id: string; text: string }[]>,
    ]);
    const ranked = await semanticRank(
      query, semanticEntries, (lexical as any[]).map((r) => r.path), cfg, maxResults ?? 20,
    );
    return json({ ok: true, results: ranked, mode: cfg.enabled && cfg.endpoint ? "hybrid-external" : "hybrid-local" });
  }
  if (path === "/v1/recall/context-index" && method === "POST") {
    await authorize(request, control);
    return json(Object.assign({ ok: true }, await recall.contextIndex()));
  }
  if (path === "/v1/recall/cards" && method === "GET") {
    await authorize(request, control);
    return json({ ok: true, cards: await recall.recallCards() });
  }
  if (path === "/v1/recall/cards" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    return json(await recall.recallWrite(String(b.path ?? ""), String(b.content ?? ""), { overwrite: true, confirmed: true }));
  }
  if (path === "/v1/recall/cards/capture" && method === "POST") {
    await authorize(request, control);
    return json(await recall.recallCardCapture(await readJson(request)));
  }
  if (path === "/v1/recall/cards/search" && method === "POST") {
    await authorize(request, control);
    const b = await readJson(request);
    return json({ ok: true, results: await recall.search(String(b.query ?? ""), { prefix: "recall/managed/cards/", maxResults: b.max_results as number | undefined }) });
  }
  if (path.startsWith("/v1/recall/") && ["GET", "PATCH", "DELETE"].includes(method)) {
    const p = decodeURIComponent(path.slice("/v1/recall/".length));
    if (method === "GET") {
      await authorize(request, control);
      const entry = await recall.recallRead(p);
      if (!entry) throw new AppError("NOT_FOUND", "recall not found", 404);
      return json({ ok: true, recall: asFileEntry(entry) });
    }
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    if (method === "PATCH") {
      const b = await readJson(request);
      await recall.recallWrite(p, String(b.content ?? ""), { overwrite: true, confirmed: true });
      return json({ ok: true, recall: await requireEntry(recall, p) });
    }
    return json(await recall.recallDelete(p, { confirmed: !!new URL(request.url).searchParams.get("confirmed") }));
  }

  // Workflow templates
  if (path === "/v1/workflow-templates" && method === "GET") {
    await authorize(request, control);
    const status = new URL(request.url).searchParams.get("status") ?? "active";
    return json({ ok: true, templates: await recall.workflowList(status) });
  }
  if (path === "/v1/workflow-templates/publish" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    return json(await recall.workflowPublish(await readJson(request)));
  }
  if (path === "/v1/workflow-templates/match" && method === "POST") {
    await authorize(request, control);
    const b = await readJson(request);
    return json({ ok: true, candidates: await recall.workflowMatch(String(b.goal ?? "")) });
  }
  const wfMatch = /^\/v1\/workflow-templates\/([^/]+)\/([^/]+)(\/retire)?$/.exec(path);
  if (wfMatch) {
    if (wfMatch[3] && method === "POST") {
      const ar = await requireFullSession(request, control);
      await requireCsrf(request, control, ar);
      return json(await recall.workflowRetire(decodeURIComponent(wfMatch[1]), decodeURIComponent(wfMatch[2])));
    }
    await authorize(request, control);
    return json({ ok: true, template: await recall.workflowGet(decodeURIComponent(wfMatch[1]), decodeURIComponent(wfMatch[2])) });
  }
  // Template vector search is not implemented on Workers (no persisted vector
  // store). Answer with an explicit structured code instead of an empty index.
  if (path === "/v1/workflow-templates/vector-index" && method === "GET") {
    await authorize(request, control);
    throw new AppError(
      "WORKFLOW_VECTOR_INDEX_UNSUPPORTED",
      "workflow template vector index is not implemented in the Workers edition: template vectors are never persisted (no filesystem, no R2/Vectorize binding)",
      501,
    );
  }
  if (path === "/v1/workflow-templates/reindex" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    throw new AppError(
      "WORKFLOW_VECTOR_INDEX_UNSUPPORTED",
      "workflow template vector reindex is not implemented in the Workers edition: template vectors are never persisted (no filesystem, no R2/Vectorize binding)",
      501,
    );
  }

  // Private notes
  if (path === "/v1/private-notes/status" && method === "POST") {
    await authorize(request, control);
    const master = await control.masterSecret();
    return json(Object.assign({ ok: true }, await recall.privateNoteFullStatus(master)));
  }
  if (path === "/v1/private-notes/search" && method === "POST") {
    await authorize(request, control);
    const b = await readJson(request);
    return json({ ok: true, results: await recall.privateNoteSearch(String(b.query ?? "")), policy: "metadata only" });
  }
  if (path === "/v1/private-notes/read" && method === "POST") {
    const ar = await requireFullSession(request, control);
    const b = await readJson(request);
    const note = await recall.privateNoteRead(String(b.path ?? ""), b.max_bytes as number | undefined);
    if (!note) throw new AppError("NOT_FOUND", "note not found", 404);
    return json(Object.assign({ ok: true }, note));
  }
  if (path === "/v1/private-notes/write" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    const master = await control.masterSecret();
    return json(Object.assign({ ok: true }, await recall.privateNoteUpsert({
      path: b.path as string | undefined,
      category: b.category as string | undefined,
      title: b.title as string | undefined,
      summary: b.summary as string | undefined,
      tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
      content: b.content as string | undefined,
      confirmed: !!b.confirmed,
      overwrite: !!b.overwrite,
    }, master)));
  }
  if (path === "/v1/private-notes/maintenance" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    const master = await control.masterSecret();
    return json(Object.assign({ ok: true }, await recall.privateNoteMaintain(String(b.action ?? ""), master)));
  }
  if (path === "/v1/private-notes/delete" && method === "POST") {
    const ar = await requireFullSession(request, control);
    await requireCsrf(request, control, ar);
    const b = await readJson(request);
    if (!b.confirmed) throw new AppError("CONFIRMATION_NEEDED", "confirm delete", 400);
    return json(await recall.privateNoteDelete(String(b.path ?? ""), true));
  }

  // Evolution lifecycle (device token only)
  if (path === "/internal/recall/lifecycle/query" && method === "POST") {
    await requireDeviceToken(request, control);
    const b = await readJson(request);
    const records = await recall.lifecycleQuery({
      evolution_id: b.evolution_id as string | undefined,
      query: b.query as string | undefined,
      statuses: Array.isArray(b.statuses) ? b.statuses.map(String) : undefined,
      types: Array.isArray(b.types) ? b.types.map(String) : undefined,
      scope: b.scope as string | undefined,
      project: b.project as string | undefined,
      device: b.device as string | undefined,
      limit: typeof b.limit === "number" ? b.limit : undefined,
    }) as unknown[];
    return json({ ok: true, records, count: records.length });
  }
  if (path === "/internal/recall/lifecycle/transition" && method === "POST") {
    await requireDeviceToken(request, control);
    const b = await readJson(request);
    const result = await recall.lifecycleTransition({
      operation_id: String(b.operation_id ?? ""),
      expected_revision: Number(b.expected_revision ?? 0),
      policy_version: String(b.policy_version ?? ""),
      next_state: String(b.next_state ?? ""),
      evidence_refs: Array.isArray(b.evidence_refs) ? b.evidence_refs.map(String) : undefined,
      record: b.record as never,
    });
    return json(result);
  }

  return null;
}

/** Evolution writes belong to paired, enabled AgentDock devices only. */
async function requireDeviceToken(request: Request, control: any): Promise<void> {
  const auth = request.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const identity = token ? await control.authenticateDeviceToken(token) : null;
  if (!identity?.enabled) throw new AppError("UNAUTHORIZED", "device token required", 401);
}

/**
 * The shipped UI renders entries from `{path, name, type:"file"}`, so the API
 * flattens the basename and a stable file type instead of leaking storage rows.
 */
function asFileEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const path = String(entry.path ?? "");
  return { ...entry, name: path.split("/").pop() || path, type: "file" };
}

/** Read an entry after a write so callers get the canonical stored shape. */
async function requireEntry(recall: any, path: string): Promise<Record<string, unknown>> {
  const entry = await recall.recallRead(path);
  if (!entry) throw new AppError("NOT_FOUND", "recall not found after write", 404);
  return asFileEntry(entry);
}
