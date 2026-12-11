import { json } from "../lib/errors";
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
    if (settings.stage3) delete settings.stage3.key_ciphertext;
    return json({ ok: true, ...settings });
  }
  if (path === "/v1/settings/ai" && method === "PUT") {
    const body = await request.json().catch(() => ({}));
    return json(await control.updateAiSettings(body));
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
  return null;
}
