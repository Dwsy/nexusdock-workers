import { json } from "../lib/errors";
import { embedTexts, cosine, rrfFuse, type EmbeddingConfig } from "../lib/embedding";
import { requireFullSession } from "./auth";

/** Deterministic local fallback embedding (character bigrams hashed into 64 dims). */
function localEmbed(text: string): number[] {
  const dims = 64;
  const v = new Array(dims).fill(0);
  const s = text.toLowerCase().replace(/\s+/g, " ");
  for (let i = 0; i < s.length - 1; i++) {
    const gram = s.slice(i, i + 2);
    let h = 0;
    for (let j = 0; j < gram.length; j++) h = (h * 31 + gram.charCodeAt(j)) >>> 0;
    v[h % dims] += 1;
  }
  // normalize
  const norm = Math.sqrt(v.reduce((n, x) => n + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** AI settings routes (admin). */
export async function handleAiRoute(
  request: Request,
  control: any,
  path: string,
): Promise<Response | null> {
  const method = request.method.toUpperCase();
  await requireFullSession(request, control);

  if (path === "/v1/settings/ai" && method === "GET") {
    const settings = await control.getAiSettings();
    // Strip ciphertext from the response.
    for (const k of ["embedding", "stage3"]) {
      if (settings[k]) delete settings[k].key_ciphertext;
    }
    return json({ ok: true, ...settings });
  }
  if (path === "/v1/settings/ai" && method === "PUT") {
    const body = await request.json().catch(() => ({}));
    return json(await control.updateAiSettings(body));
  }
  if (path === "/v1/embeddings/status" && method === "GET") {
    const cfg = await control.embeddingConfig();
    return json({ ok: true, enabled: cfg.enabled, endpoint: cfg.endpoint, model: cfg.model, mode: cfg.enabled && cfg.endpoint ? "external" : "local-fallback" });
  }
  if (path === "/v1/embeddings/search" && method === "POST") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const query = String(body.query ?? "");
    return json({ ok: true, note: "use /v1/recall/search with semantic=true", query });
  }
  return null;
}

export interface SemanticEntry { id: string; text: string }

/** Hybrid search orchestration: external embedding if configured, else local fallback. */
export async function semanticRank(
  query: string,
  entries: SemanticEntry[],
  lexicalIds: string[],
  cfg: EmbeddingConfig,
  maxResults = 20,
): Promise<{ id: string; score: number; vector_score?: number }[]> {
  let qVec: number[];
  let docVecs: number[][];
  try {
    if (cfg.enabled && cfg.endpoint) {
      const vectors = await embedTexts(cfg, [query, ...entries.map((e) => e.text)]);
      if (vectors.length !== entries.length + 1) throw new Error("dimension mismatch");
      qVec = vectors[0];
      docVecs = vectors.slice(1);
    } else {
      qVec = localEmbed(query);
      docVecs = entries.map((e) => localEmbed(e.text));
    }
  } catch {
    // Graceful degradation: pure lexical.
    return lexicalIds.map((id, i) => ({ id, score: 1 / (60 + i + 1) }));
  }
  const semantic = entries
    .map((e, i) => ({ id: e.id, score: cosine(qVec, docVecs[i]) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.id);
  return rrfFuse(lexicalIds, semantic).slice(0, maxResults).map((x) => ({ ...x }));
}
