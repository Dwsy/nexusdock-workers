import { it, expect } from "vitest";
import { normalizeDiagnosticsPayload } from "../src/routes/runtime";

const NODE = "node_abc123";

it("maps recent_calls to items so the bundled UI can render diagnostics", () => {
  const raw = {
    ok: true,
    recent_calls: [{ id: "call_1", name: "exec", status: "ok" }],
    source: "agentdock-api",
  };
  const out = normalizeDiagnosticsPayload(raw, NODE) as {
    ok: boolean;
    items: { id: string }[];
    recent_calls: { id: string }[];
    node_id: string;
    count: number;
    source: string;
  };
  expect(out.items).toEqual(raw.recent_calls);
  expect(out.recent_calls).toEqual(raw.recent_calls); // original preserved
  expect(out.node_id).toBe(NODE);
  expect(out.count).toBe(1);
  expect(out.source).toBe("agentdock-api");
});

it("keeps an existing items array and does not clobber explicit node_id/count", () => {
  const raw = {
    ok: true,
    items: [{ id: "call_x" }],
    recent_calls: [{ id: "different" }],
    node_id: "node_explicit",
    count: 99,
  };
  const out = normalizeDiagnosticsPayload(raw, NODE) as {
    items: { id: string }[];
    node_id: string;
    count: number;
  };
  expect(out.items).toEqual([{ id: "call_x" }]);
  expect(out.node_id).toBe("node_explicit");
  expect(out.count).toBe(99);
});

it("returns an empty items array for a payload with neither field (the crash case)", () => {
  const out = normalizeDiagnosticsPayload({ ok: true, source: "agentdock-api" }, NODE) as {
    items: unknown[];
    count: number;
    node_id: string;
  };
  expect(out.items).toEqual([]);
  expect(out.count).toBe(0);
  expect(out.node_id).toBe(NODE);
});

it("is defensive against null/non-object payloads", () => {
  expect(normalizeDiagnosticsPayload(null, NODE)).toMatchObject({ items: [], node_id: NODE, count: 0 });
  expect(normalizeDiagnosticsPayload(undefined, NODE)).toMatchObject({ items: [], node_id: NODE, count: 0 });
  expect(normalizeDiagnosticsPayload("oops", NODE)).toMatchObject({ items: [], node_id: NODE, count: 0 });
});
