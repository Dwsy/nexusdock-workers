function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : undefined;
}

function milliseconds(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function outcome(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}

// AgentDock returns recent_calls; the Workers proxy also exposes them as items.
export function parseDiagnosticCalls(payload: unknown) {
  if (!isRecord(payload)) return [];
  const entries: unknown[] = Array.isArray(payload.items)
    ? payload.items
    : Array.isArray(payload.recent_calls) ? payload.recent_calls : [];

  return entries.filter(isRecord).map((raw) => ({
    tool: text(raw.tool),
    source: text(raw.source),
    startedAt: text(raw.started_at),
    duration: milliseconds(raw.duration_ms),
    success: outcome(raw.success),
    errorCode: text(raw.error_code),
    errorCategory: text(raw.error_category),
    stages: parseStages(raw.stages),
    raw,
  }));
}

function parseStages(value: unknown) {
  const entries: unknown[] = Array.isArray(value) ? value : [];
  return entries.filter(isRecord).map((stage) => ({
    name: text(stage.name),
    offset: milliseconds(stage.started_offset_ms),
    duration: milliseconds(stage.duration_ms),
    success: outcome(stage.success),
  }));
}
