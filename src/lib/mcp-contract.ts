/**
 * Canonical MCP tool contract — ported from
 * agentdock-protocol v0.9.0 `mcpcontract/{contract,input,output}.go`.
 *
 * The protocol package is the single source of truth: schema names, enum values
 * and required fields must match it byte-for-byte or AgentDock nodes will
 * advertise a different contract hash than NexusDock publishes.
 *
 * This module is pure data + builders. No I/O, no MCP wiring.
 */

// ---- Canonical tool names ---------------------------------------------------

export const TOOL = {
  AGENTDOCK_CONTEXT: "agentdock_context",
  WORKSPACE_CONTEXT: "workspace_context",
} as const;

export type CanonicalToolName = (typeof TOOL)[keyof typeof TOOL];

export const CANONICAL_TOOL_NAMES: readonly CanonicalToolName[] = [
  TOOL.AGENTDOCK_CONTEXT,
  TOOL.WORKSPACE_CONTEXT,
];

export function isCanonicalTool(name: string): name is CanonicalToolName {
  return (CANONICAL_TOOL_NAMES as readonly string[]).includes(name);
}

// ---- Annotation contract ----------------------------------------------------

export interface ToolAnnotationsContract {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Go `AnnotationContract`: read-only tools are never destructive; nothing is open-world. */
export function annotationContract(name: string): ToolAnnotationsContract | null {
  switch (name) {
    case TOOL.AGENTDOCK_CONTEXT:
    case TOOL.WORKSPACE_CONTEXT:
      return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    default:
      return null;
  }
}

// ---- Schema builders -------------------------------------------------------

type Schema = Record<string, unknown>;

function stringProperty(description: string): Schema {
  return { type: "string", description };
}

function enumProperty(description: string, ...values: string[]): Schema {
  return { type: "string", description, enum: values };
}

function integerProperty(description: string): Schema {
  return { type: "integer", description };
}

function strictObject(properties: Record<string, Schema>, ...required: string[]): Schema {
  return { type: "object", properties, required, additionalProperties: false };
}

// ---- Input schemas (mcpcontract/input.go) ----------------------------------

const INPUT_SCHEMAS: Record<string, () => Schema> = {
  [TOOL.AGENTDOCK_CONTEXT]: () => strictObject({}),

  [TOOL.WORKSPACE_CONTEXT]: () => {
    const props: Record<string, Schema> = {
      workdir: stringProperty("Workspace directory to inspect for this request only. Omit it to use AgentDock's default working directory."),
    };
    return strictObject(props);
  },
};

export function inputSchema(name: string): Schema | null {
  const build = INPUT_SCHEMAS[name];
  return build ? build() : null;
}

/**
 * The Nexus-facing workspace_context profile: Nexus adds only node selection,
 * `workdir` keeps its request-local semantics and is forwarded unchanged.
 */
export function nodeWorkspaceContextInputSchema(nodeIds: string[]): Schema {
  const schema = inputSchema(TOOL.WORKSPACE_CONTEXT)!;
  const properties = { ...(schema.properties as Record<string, Schema>) };
  properties.node_id = {
    type: "string",
    enum: [...nodeIds],
    description: "Target AgentDock node ID from agentdock_context.",
  };
  return { ...schema, properties, required: ["node_id"] };
}

// ---- Output schemas (mcpcontract/output.go) --------------------------------

export function outputSchema(name: string): Schema | null {
  switch (name) {
    case TOOL.WORKSPACE_CONTEXT:
      return workspaceContextOutputSchema();
    case TOOL.AGENTDOCK_CONTEXT:
      return fleetAgentDockContextOutputSchema();
    default:
      return null;
  }
}

export function workspaceContextOutputSchema(): Schema {
  const instruction = strictObject({
    scope: enumProperty("Instruction scope.", "global", "workspace"),
    path: stringProperty("Host path to the AGENTS.md candidate."),
    status: enumProperty("Load status.", "loaded", "not_found", "empty", "duplicate", "skipped", "error"),
    content: stringProperty("Complete instruction text when status=loaded."),
    sha256: stringProperty("SHA-256 of the complete source bytes when status=loaded."),
    size_bytes: integerProperty("Source size in bytes when known."),
    reason: stringProperty("Machine-readable reason when the file was skipped or could not be loaded."),
    duplicate_of: stringProperty("Earlier physical file path when status=duplicate."),
  }, "scope", "path", "status");
  const skill = strictObject({
    name: stringProperty("Workspace Skill name."),
    description: stringProperty("Short workspace Skill capability description."),
    file: stringProperty("Exact skill:// resource URI for the workspace-local SKILL.md."),
    skill_ref: stringProperty("Exact host-issued Skill reference for runtime binding."),
    source_type: enumProperty("Skill source type.", "workspace"),
  }, "name", "description", "file", "skill_ref", "source_type");
  const warning = strictObject({
    source: stringProperty("Workspace context section identifier."),
    message: stringProperty("Safe warning message."),
  }, "source", "message");
  return strictObject({
    workdir: stringProperty("Resolved workspace directory inspected for this request."),
    workspace_root: stringProperty("Workspace inheritance root used for AGENTS.md and .agents/skills discovery."),
    instructions: { type: "array", items: instruction },
    workspace_skills: { type: "array", items: skill },
    warnings: { type: "array", items: warning },
  }, "workdir", "workspace_root", "instructions", "workspace_skills", "warnings");
}

export function fleetAgentDockContextOutputSchema(): Schema {
  const item = { type: "object", properties: {
    name: stringProperty("Capability name."),
    description: stringProperty("Short capability description."),
  }, required: ["name"], additionalProperties: false };
  const rules = { type: "array", items: { type: "string" } };
  const local = strictObject({ skills: { type: "array", items: item }, dynamic_mcp: { type: "array", items: item }, rules }, "skills", "dynamic_mcp", "rules");
  const warning = {
    type: "object", properties: {
      source: stringProperty("Context section identifier."), message: stringProperty("Safe warning message."),
    }, required: ["source", "message"], additionalProperties: false,
  };
  const shared = strictObject({ rules, warnings: { type: "array", items: warning } }, "rules");
  return strictObject({
    nodes: {
      type: "array", description: "Enabled AgentDock nodes and their node-local context.",
      items: strictObject({
        node_id: { type: "string" },
        name: { type: "string" },
        online: { type: "boolean" },
        version: { type: "string" },
        os: { type: "string" },
        arch: { type: "string" },
        capabilities: { type: "array", items: { type: "string" } },
        context: local,
        error: { type: "string" },
      }, "node_id", "name", "online", "capabilities"),
    },
    shared,
  }, "nodes", "shared");
}

// ---- Tool presentation (mcp_tools.go) --------------------------------------

export interface ToolPresentation {
  name: CanonicalToolName;
  title: string;
  description: string;
  uiURI?: string;
}

/** Nexus-owned MCP App URIs (agentdock-protocol protocol.go). */
export const UI_URI = {
  CONTEXT: "ui://agentdock/context",
  WORKSPACE: "ui://agentdock/workspace-context",
  TASK_PROGRESS_LEGACY: "ui://agentdock/task-progress",
  TASK_PROGRESS: "ui://agentdock/task-progress/v2",
  FILE_CHANGE: "ui://agentdock/file-change",
  DYNAMIC_MCP: "ui://agentdock/dynamic-mcp",
  ARTIFACT: "ui://agentdock/artifact",
  ACP_STATUS: "ui://agentdock/acp-status",
  ACP_PROMPT: "ui://agentdock/acp-prompt",
  IMAGE: "ui://agentdock/view-image/v1.html",
} as const;

export const MCP_APP_MIMETYPE = "text/html;profile=mcp-app";

export const UI_RESOURCE_CONTRACTS: Readonly<Record<string, string>> = {
  [UI_URI.IMAGE]: "agentdock.view-image.v1",
  [UI_URI.CONTEXT]: "agentdock.context.fleet.v1",
  [UI_URI.WORKSPACE]: "agentdock.workspace-context.v1",
  [UI_URI.TASK_PROGRESS_LEGACY]: "agentdock.task-progress.v1",
  [UI_URI.TASK_PROGRESS]: "agentdock.task-progress.v2",
  [UI_URI.FILE_CHANGE]: "agentdock.file-change.v1",
  [UI_URI.DYNAMIC_MCP]: "agentdock.dynamic-mcp.v1",
  [UI_URI.ARTIFACT]: "agentdock.artifact.v1",
  [UI_URI.ACP_STATUS]: "agentdock.acp-status.v1",
  [UI_URI.ACP_PROMPT]: "agentdock.acp-prompt.v1",
};

export function uiResourceContract(uri: string): string | null {
  return Object.prototype.hasOwnProperty.call(UI_RESOURCE_CONTRACTS, uri) ? UI_RESOURCE_CONTRACTS[uri] : null;
}

export const TOOL_PRESENTATIONS: readonly ToolPresentation[] = [
  {
    name: TOOL.AGENTDOCK_CONTEXT,
    title: "AgentDock fleet context",
    description: "Return one combined context for all enabled AgentDock nodes, including node-local capabilities and shared rules.",
    uiURI: UI_URI.CONTEXT,
  },
];

/** `_meta.ui.resourceUri` binding published on tool descriptors and results. */
export function toolUIResourceMeta(uri: string): Record<string, unknown> {
  return { ui: { resourceUri: uri } };
}
