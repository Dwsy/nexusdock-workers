import type { Env } from "../do/ControlDO";
import { AppError, json } from "../lib/errors";
import { requireFullSession } from "./auth";
import { lifecycleDetail, lifecycleStatusRank, lifecycleSummary, type LifecycleRecord } from "../lib/lifecycle";

const MAX_ENTRIES = 100;

/**
 * Admin evolution-lifecycle browser (`/v1/evolution/lifecycle`).
 * Reads the RecallDO record set and projects the Go summary/detail shapes the
 * shipped UI renders (`ui.evolution` panel).
 */
export async function handleEvolutionRoute(
  request: Request,
  env: Env,
  control: any,
  path: string,
): Promise<Response | null> {
  const method = request.method.toUpperCase();
  if (method !== "GET") return null;

  if (path === "/v1/evolution/lifecycle") {
    await requireFullSession(request, control);
    const records = await recallStub(env).lifecycleQuery() as LifecycleRecord[];
    const items = [...records]
      .sort((a, b) => lifecycleStatusRank(b.status) - lifecycleStatusRank(a.status)
        || String(b.updated_at).localeCompare(String(a.updated_at))
        || String(a.evolution_id).localeCompare(String(b.evolution_id)))
      .slice(0, MAX_ENTRIES)
      .map(lifecycleSummary);
    return json({ records: items, count: items.length });
  }

  const match = /^\/v1\/evolution\/lifecycle\/([^/]+)$/.exec(path);
  if (!match) return null;
  await requireFullSession(request, control);
  const evolutionId = decodeURIComponent(match[1]);
  const records = await recallStub(env).lifecycleQuery(evolutionId) as LifecycleRecord[];
  if (records.length === 0) throw new AppError("EVOLUTION_NOT_FOUND", "evolution record not found", 404);
  return json({ record: lifecycleDetail(records[0]) });
}

function recallStub(env: Env): any {
  return env.RECALL.get(env.RECALL.idFromName("global"));
}
