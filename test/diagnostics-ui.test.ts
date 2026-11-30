import { expect, it } from "vitest";
import { parseDiagnosticCalls } from "../web/src/api/diagnostics";

const failedCall = {
  id: "12",
  tool: "example_tool",
  source: "mcp",
  started_at: "2026-01-01T00:00:00Z",
  duration_ms: 1.25,
  success: false,
  error_code: "EXAMPLE_ERROR",
  stages: [{ name: "dispatch", started_offset_ms: 0, duration_ms: 1.25, success: false }],
};

it("preserves failure and zero offset from the AgentDock diagnostic projection", () => {
  expect(parseDiagnosticCalls({ items: [failedCall], recent_calls: [] })).toEqual([{
    tool: "example_tool",
    source: "mcp",
    startedAt: "2026-01-01T00:00:00Z",
    duration: 1.25,
    success: false,
    errorCode: "EXAMPLE_ERROR",
    errorCategory: undefined,
    stages: [{ name: "dispatch", offset: 0, duration: 1.25, success: false }],
    raw: failedCall,
  }]);
});

it("accepts recent_calls and keeps missing status distinct from failure", () => {
  const [call] = parseDiagnosticCalls({ recent_calls: [null, { tool: "example", stages: null }] });
  expect(call).toMatchObject({ tool: "example", success: undefined, stages: [] });
  expect(parseDiagnosticCalls({ items: [] })).toEqual([]);
});
