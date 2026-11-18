/** Protocol constants — must match agentdock-protocol v0.9.0 byte-for-byte. */
export const PROTOCOL_VERSION = "2";
export const CONTRACT_VERSION = "0.9.0";
export const SERVER_EDITION = "workers";
export const SERVER_VERSION = "0.1.0-workers";

export const NEXUS_HEADERS = {
  EDITION: "X-Nexus-Edition",
  VERSION: "X-Nexus-Version",
  PROTOCOL: "X-Nexus-Protocol-Version",
  CONTRACT: "X-Nexus-Contract-Version",
} as const;

export const MSG = {
  NODE_HELLO: "node.hello",
  NODE_READY: "node.ready",
  NODE_HEARTBEAT: "node.heartbeat",
  TOOL_INVOKE: "tool.invoke",
  TOOL_RESULT: "tool.result",
  TOOL_ERROR: "tool.error",
  TOOL_CANCEL: "tool.cancel",
} as const;

export const OP = {
  RUNTIME_REQUEST: "runtime.request",
  CONTEXT_LOCAL: "context.local",
  TOOL_CALL: "tool.call",
  RESOURCE_READ: "resource.read",
  ARTIFACT_READ: "artifact.read",
} as const;

export const CAP = {
  NEGOTIATION: "bridge.capabilities.v1",
  CONTEXT_LOCAL: "bridge.context.local.v1",
  RUNTIME_REQUEST: "bridge.runtime.request.v1",
  RESOURCE_READ: "bridge.resource.read.v1",
  ARTIFACT_READ: "bridge.artifact.read.v1",
} as const;

export const HEARTBEAT_MS = 30_000;
export const READ_TIMEOUT_MS = 60_000;
export const INVOKE_TIMEOUT_MS = 8_000;
export const MAX_MESSAGE_BYTES = 8 << 20;
export const MAX_ARTIFACT_CHUNK = 512 << 10;

export const PAIRING_TTL_MS = 10 * 60_000;
export const DEVICE_TOKEN_PREFIX = "nx_";
export const PAIRING_PREFIX = "pair_";

export const SESSION_IDLE_MS = 12 * 3600_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 3600_000;
export const SESSION_REMEMBER_IDLE_MS = 7 * 24 * 3600_000;
export const SESSION_REMEMBER_ABSOLUTE_MS = 30 * 24 * 3600_000;

export const SCHEMA_VERSION = 3;
