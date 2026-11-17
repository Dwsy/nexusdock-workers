/** Wire protocol types — mirror agentdock-protocol v0.9.0 exactly. */
import { MSG, OP, PROTOCOL_VERSION } from "./constants";

export interface RemoteError {
  code: string;
  message: string;
  category?: string;
  retryable?: boolean;
  details?: Record<string, unknown>;
}

export interface Hello {
  device_id: string;
  version: string;
  protocol_version: string;
  os: string;
  arch: string;
  capabilities: string[];
  bridge_capabilities: string[];
  tool_contract_hash: string;
  tools: ToolDescriptor[];
  ui_resources: UIResourceCapability[];
}

export interface ToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface UIResourceCapability {
  uri: string;
  contract: string;
  mime_type: string;
}

/** WebSocket envelope. */
export interface Message {
  type: string;
  request_id?: string;
  traceparent?: string;
  tracestate?: string;
  operation?: string;
  arguments?: unknown;
  result?: unknown;
  error?: RemoteError;
  hello?: Hello;
  protocol_version?: string;
  heartbeat_ms?: number;
  public_url?: string;
}

export function isType(m: Message, t: string): boolean {
  return m.type === t;
}

export function nodeHello(): Message {
  return { type: MSG.NODE_HELLO };
}

export function nodeReady(heartbeatMs: number, publicUrl: string): Message {
  return { type: MSG.NODE_READY, protocol_version: PROTOCOL_VERSION, heartbeat_ms: heartbeatMs, public_url: publicUrl };
}

export function heartbeatAck(): Message {
  return { type: MSG.NODE_HEARTBEAT };
}

export const VALID_DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

export function validNodeName(name: string): boolean {
  const n = [...name.trim()];
  return n.length >= 1 && n.length <= 100;
}
