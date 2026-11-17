/** OpenAI-compatible embedding client + vector math, with graceful degradation. */

export interface EmbeddingConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}

export function normalizeEmbeddingEndpoint(endpoint: string): string {
  const e = endpoint.trim().replace(/\/$/, "");
  if (!e) return e;
  // Recall-style: only append if path is empty; but for compatibility with
  // OpenAI-style endpoints, append /v1/embeddings when path is empty.
  try {
    const u = new URL(e);
    if (u.pathname === "/" || u.pathname === "") return e + "/v1/embeddings";
    return e;
  } catch { return e; }
}

/** Call an embedding endpoint. Returns vectors aligned to inputs. */
export async function embedTexts(cfg: EmbeddingConfig, inputs: string[]): Promise<number[][]> {
  if (!cfg.enabled || !cfg.endpoint || inputs.length === 0) return [];
  const endpoint = normalizeEmbeddingEndpoint(cfg.endpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 30_000);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: cfg.model || "BAAI/bge-m3", input: inputs }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`embedding endpoint returned ${res.status}`);
    const data = await res.json() as any;
    if (Array.isArray(data.embeddings)) return data.embeddings as number[][];
    if (Array.isArray(data.data)) {
      const out: number[][] = [];
      for (const item of data.data.sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0))) {
        if (Array.isArray(item.embedding)) out.push(item.embedding);
      }
      return out;
    }
    if (Array.isArray(data.embedding)) return [data.embedding];
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function cosine(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Reciprocal-rank fusion of two ranked lists. */
export function rrfFuse(rankA: string[], rankB: string[], k = 60): { id: string; score: number }[] {
  const scores = new Map<string, number>();
  rankA.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  rankB.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}
