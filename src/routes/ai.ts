import { AppError, json } from "../lib/errors";
import { embedTexts, cosine, rrfFuse, type EmbeddingConfig } from "../lib/embedding";
import { requireFullSession } from "./auth";

interface Stage3Config {
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs: number;
}

/** Base URL, `/v1` or the full path all resolve to `/chat/completions`. */
function stage3ChatEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (trimmed === "") return "";
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  if (/\/v1$/.test(trimmed)) return trimmed + "/chat/completions";
  return trimmed + "/v1/chat/completions";
}

/** Minimal authenticated chat completion used only as a connection probe. */
async function probeStage3(cfg: Stage3Config): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs || 30_000);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(stage3ChatEndpoint(cfg.endpoint), {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "user", content: "Reply with OK." }],
        temperature: 0,
        max_tokens: 8,
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`chat completion returned ${res.status}`);
    const data = await res.json() as { choices?: { message?: { content?: unknown } }[] };
    const content = data.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  } finally {
    clearTimeout(timer);
  }
}

/** Keep upstream error text useful but never echo credentials. */
function redact(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/(sk-|Bearer\s+)[A-Za-z0-9._-]+/g, "$1***");
}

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
  if (path === "/v1/embeddings/reindex" && method === "POST") {
    // Workers embeds at query time and keeps no vector index (no filesystem, no
    // R2/Vectorize binding in scope). Answer with an explicit code instead of
    // reporting a fake reindex that touched nothing.
    throw new AppError(
      "EMBEDDING_REINDEX_UNSUPPORTED",
      "embedding reindex is not implemented in the Workers edition: vectors are computed per query and never persisted (no filesystem, no R2/Vectorize binding)",
      501,
    );
  }
  if (path === "/v1/settings/ai/test/embedding" && method === "POST") {
    const cfg = await control.embeddingConfig();
    const started = Date.now();
    const result: Record<string, unknown> = { ok: false, target: "embedding", model: cfg.model, latency_ms: 0 };
    if (!cfg.enabled || !cfg.endpoint) {
      return json({ ...result, message: "向量服务尚未配置。" });
    }
    try {
      const vectors = await embedTexts(cfg, ["ping"]);
      result.ok = vectors.length === 1 && vectors[0].length > 0;
      result.message = result.ok ? "向量服务连接正常，Embedding 请求可用。" : "向量服务返回空向量。";
    } catch (err) {
      result.message = "向量连接测试失败：" + redact(err);
    }
    result.latency_ms = Date.now() - started;
    return json(result);
  }
  if (path === "/v1/settings/ai/test/stage3" && method === "POST") {
    const cfg = await control.stage3Config();
    const started = Date.now();
    const result: Record<string, unknown> = { ok: false, target: "stage3", model: cfg.model, latency_ms: 0 };
    if (!cfg.endpoint || !cfg.model) {
      return json({ ...result, message: "Stage 3 模型尚未配置。" });
    }
    try {
      const content = await probeStage3(cfg);
      result.ok = content.trim() !== "";
      result.message = result.ok ? "模型连接正常，认证和模型名均可用。" : "Stage 3 模型返回空内容。";
    } catch (err) {
      result.message = "模型连接测试失败：" + redact(err);
    }
    result.latency_ms = Date.now() - started;
    return json(result);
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
