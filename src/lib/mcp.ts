/** Minimal MCP (Model Context Protocol) JSON-RPC types — Streamable HTTP. */

import type { ToolProfileState } from "./tool-profiles";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** MCP Apps presentation binding (`_meta.ui.resourceUri`). */
  _meta?: Record<string, unknown>;
  /** Nexus-owned tools have a handler; node tools route via nodeId at call time. */
  handler?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
  nodeTool?: boolean;
}

export interface ToolContext {
  session?: { userId: string; username: string };
  requestId: string;
  env: any;
  control: any;
  /** Public origin used for citation URLs and MCP App resource metadata. */
  publicUrl: string;
  /** Whether the MCP Apps toggle is on; controls `_meta.ui` and resources. */
  appsEnabled: boolean;
  /**
   * Tool policy for this request. Batched into the auth RPC so the hot path
   * does not need a second round trip; absent means "read it from the DO".
   */
  toolProfiles?: ToolProfileState;
  /**
   * Public id of the default node. Batched into the auth RPC as well; absent
   * means "read it from the DO".
   */
  defaultNodeId?: string;
  /** Per-request W3C trace context & allow-listed upstream headers. */
  traceparent?: string;
  tracestate?: string;
  forwardHeaders?: Record<string, string>;
}

/** Per-request metadata carried from the HTTP layer into the MCP dispatcher. */
export interface McpRequestMeta {
  appsEnabled?: boolean;
  toolProfiles?: ToolProfileState;
  defaultNodeId?: string;
  traceparent?: string;
  tracestate?: string;
  forwardHeaders?: Record<string, string>;
}

/** MCP tool result: text/image content blocks + optional structured content. */
export type ToolContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | Record<string, unknown>;

export interface ToolResult {
  content?: ToolContentBlock[];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

export function toolTextResult(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
    structuredContent: data && typeof data === "object" ? data as Record<string, unknown> : { result: data },
  };
}

export function toolErrorResult(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function ok(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function fail(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

export const RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  RESOURCE_NOT_FOUND: -32002,
} as const;
