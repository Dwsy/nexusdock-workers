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
  RECALL_SEARCH: "recall_search",
  RECALL_READ: "recall_read",
  RECALL_WRITE: "recall_write",
  RECALL_MAINTAIN: "recall_maintain",
  PRIVATE_NOTE_MANAGE: "private_note_manage",
  WORKFLOW_TEMPLATE_MANAGE: "workflow_template_manage",
} as const;

export type CanonicalToolName = (typeof TOOL)[keyof typeof TOOL];

export const CANONICAL_TOOL_NAMES: readonly CanonicalToolName[] = [
  TOOL.AGENTDOCK_CONTEXT,
  TOOL.WORKSPACE_CONTEXT,
  TOOL.RECALL_SEARCH,
  TOOL.RECALL_READ,
  TOOL.RECALL_WRITE,
  TOOL.RECALL_MAINTAIN,
  TOOL.PRIVATE_NOTE_MANAGE,
  TOOL.WORKFLOW_TEMPLATE_MANAGE,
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
    case TOOL.RECALL_SEARCH:
    case TOOL.RECALL_READ:
      return { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    case TOOL.RECALL_WRITE:
    case TOOL.RECALL_MAINTAIN:
    case TOOL.PRIVATE_NOTE_MANAGE:
    case TOOL.WORKFLOW_TEMPLATE_MANAGE:
      return { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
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

function boundedIntegerProperty(description: string, minimum: number, maximum: number): Schema {
  return { type: "integer", description, minimum, maximum };
}

function booleanProperty(description: string): Schema {
  return { type: "boolean", description };
}

function arrayStrings(description: string): Schema {
  return { type: "array", description, items: { type: "string" } };
}

function objectProperty(description: string): Schema {
  return { type: "object", description };
}

function arrayObjects(description: string): Schema {
  return { type: "array", description, items: { type: "object" } };
}

function openObject(description: string): Schema {
  return { type: "object", description, additionalProperties: true };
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

  [TOOL.RECALL_SEARCH]: () => strictObject({
    query: stringProperty("Text query to search in NexusDock Recall files and paths."),
    kind: enumProperty("Search kind. Defaults to all.", "all", "markdown", "card"),
    max_results: integerProperty("Maximum results to return."),
  }, "query"),

  [TOOL.RECALL_READ]: () => strictObject({
    path: stringProperty("NexusDock Recall-relative Markdown or card path."),
    include_raw: booleanProperty("Include raw Markdown as raw_content. Defaults to false to avoid duplicating body/content tokens."),
  }, "path"),

  [TOOL.RECALL_WRITE]: () => strictObject({
    target: enumProperty("Recall target selected by the model.", "card", "markdown"),
    action: enumProperty("Recall action selected by the model.", "plan", "create", "replace", "append", "patch", "update_fact", "diff", "delete"),
    confirmed: booleanProperty("Required for destructive or protected writes. Markdown inbox create may write without confirmation; card create and edit actions without confirmation return a review preview where supported."),
    path: stringProperty("NexusDock Recall-relative path when reading, updating, deleting, or writing a known entry."),
    content: stringProperty("Card or Markdown content, or proposed replacement content."),
    title: stringProperty("Short title for a card or Markdown entry."),
    summary: stringProperty("Short summary for a card."),
    overwrite: booleanProperty("Card only: replace an existing generated card path when explicitly supported. Markdown replace implies overwrite by its action semantics."),
    allow_warnings: booleanProperty("Card only: after reviewing warnings, allow writing a warned card. Do not use by default."),
    old: stringProperty("Patch only: literal text to replace."),
    new: stringProperty("Patch only: replacement text for old."),
    append: stringProperty("Append/patch only: text to append to the Recall document."),
    section: stringProperty("Patch/update_fact only: Markdown heading title whose section should be updated."),
    section_content: stringProperty("Patch only: new body for the selected Markdown section."),
    key: stringProperty("Update_fact only: fact key to update."),
    value: stringProperty("Update_fact only: new fact value."),
    facts: objectProperty("Update_fact only: multiple key/value facts to update; values are normalized to strings by the runtime."),
    append_if_missing: booleanProperty("Update_fact only: append missing keys to the selected section or document instead of failing."),
    max_bytes: integerProperty("Maximum diff/output bytes."),
  }, "target", "action"),

  [TOOL.RECALL_MAINTAIN]: () => strictObject({
    action: enumProperty("Maintenance action.", "list", "lint", "embedding_status", "reindex", "reindex_cards"),
    prefix: stringProperty("Optional NexusDock Recall-relative prefix."),
    terms: arrayStrings("Terms or regex patterns for lint."),
    regex: booleanProperty("Treat terms as regex patterns for lint."),
    max_entries: integerProperty("Maximum entries to list or scan."),
    max_findings: integerProperty("Maximum lint findings to return."),
    max_results: integerProperty("Maximum results where supported."),
  }),

  [TOOL.PRIVATE_NOTE_MANAGE]: () => strictObject({
    action: enumProperty("NexusDock private note action. Do not use by default; use only for explicit private note access or clearly sensitive secrets, credentials, or personal information.", "search", "read", "write", "delete", "status", "maintain"),
    query: stringProperty("Metadata-only query for action=search. Matches title, summary, tags, category, and path; never searches plaintext body."),
    max_results: boundedIntegerProperty("Maximum metadata search results to return. Defaults to 8 and is capped at 100.", 1, 100),
    path: stringProperty("Path under notes/ for action=read, action=write, or action=delete."),
    category: stringProperty("Optional category used with title when path is omitted. Defaults to services."),
    title: stringProperty("Title used for frontmatter or to derive the path when path is omitted."),
    summary: stringProperty("Optional human-maintained safe summary for metadata-only search."),
    tags: arrayStrings("Optional safe tags for metadata-only search."),
    content: stringProperty("Plaintext private note content for action=write."),
    confirmed: booleanProperty("Required for true action=write and action=delete mutations."),
    overwrite: booleanProperty("Replace an existing note for action=write."),
    max_bytes: boundedIntegerProperty("Maximum bytes to return for explicit action=read. Defaults to 256000 and is capped at 1048576.", 1, 1048576),
    status_action: enumProperty("Read-only status action when action=status.", "check", "list"),
    maintenance_action: enumProperty("NexusDock encryption maintenance operation when action=maintain.", "init", "init-encryption", "sync-encrypted", "encrypt-all"),
  }, "action"),

  [TOOL.WORKFLOW_TEMPLATE_MANAGE]: () => strictObject({
    action: enumProperty("Workflow template action. publish accepts a complete template; get_many returns full active templates that the model must compose before task creation.", "publish", "retire", "list", "get", "get_many", "match", "vector_index"),
    // The root tool contract is strict, but a complete template is an intentionally open domain payload.
    template: openObject("Complete workflow template for publish."),
    template_id: stringProperty("Workflow template id."),
    template_ids: {
      type: "array", minItems: 2, maxItems: 3, items: { type: "string" },
      description: "Two or three active template ids for get_many. The returned templates must be pruned, deduplicated, ordered, and combined by the model.",
    },
    template_version: stringProperty("Workflow template version for exact get or retire actions. Omit it for get to resolve the current active version."),
    template_status: enumProperty("Optional list status filter.", "active", "retired"),
    allow_long_template: booleanProperty("Allow a workflow template to exceed default guardrails. Provide long_template_reason when true."),
    long_template_reason: stringProperty("Reason required when allow_long_template=true."),
    goal: stringProperty("Goal text for match."),
    device: stringProperty("Optional device hint for match."),
    type: stringProperty("Optional workflow type hint for match. This maps to template match.type."),
  }, "action"),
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

function outputEnvelope(props: Record<string, Schema>): Schema {
  return { type: "object", properties: props, required: [], additionalProperties: true };
}

export function outputSchema(name: string): Schema | null {
  switch (name) {
    case TOOL.WORKSPACE_CONTEXT:
      return workspaceContextOutputSchema();
    case TOOL.AGENTDOCK_CONTEXT:
      return fleetAgentDockContextOutputSchema();
    case TOOL.RECALL_SEARCH:
      return outputEnvelope({
        recall_endpoint: stringProperty("NexusDock Recall endpoint."),
        recall_kind: stringProperty("Search kind used."),
        query: stringProperty("Search query."),
        recall_store: stringProperty("Recall store name."),
        results: {
          type: "array", description: "Recall search results with source identity fields.",
          items: {
            type: "object",
            properties: {
              frontmatter: objectProperty("Recall frontmatter metadata."),
              matched_fields: arrayStrings("Matched fields."),
              matched_terms: arrayStrings("Matched terms."),
              path: stringProperty("Recall-relative document path."),
              snippet: stringProperty("Matched content snippet."),
              id: stringProperty("Stable Recall document id."),
              title: stringProperty("Human-readable document title."),
              url: stringProperty("Absolute source URL."),
            },
            required: ["id", "title", "url"],
            additionalProperties: true,
          },
        },
        count: integerProperty("Search result count."),
      });
    case TOOL.RECALL_READ:
      return outputEnvelope({
        recall_endpoint: stringProperty("NexusDock Recall endpoint."),
        recall: objectProperty("NexusDock Recall document. Raw Markdown is returned only when include_raw=true."),
      });
    case TOOL.RECALL_WRITE:
      return outputEnvelope({
        recall_endpoint: stringProperty("NexusDock Recall endpoint."),
        recall_target: stringProperty("Recall target used."),
        recall_action: stringProperty("Recall action used."),
        recall: objectProperty("NexusDock Recall document returned when a write occurs."),
        card: objectProperty("Normalized card candidate or written card when target=card."),
        warnings: arrayStrings("Review warnings before writing."),
        capture_plan: objectProperty("Reviewable write plan for card captures."),
        similar_results: arrayObjects("Similar existing card search results."),
        path: stringProperty("NexusDock Recall-relative path."),
        changed: booleanProperty("Whether the proposed edit changes content."),
        dry_run: booleanProperty("Whether the operation only previewed changes."),
        confirmed: booleanProperty("Whether write confirmation was supplied."),
        written: booleanProperty("Whether the entry was written."),
        diff: stringProperty("Unified diff preview."),
        updates: arrayObjects("Fact update results."),
      });
    case TOOL.RECALL_MAINTAIN:
      return outputEnvelope({
        recall_endpoint: stringProperty("NexusDock Recall endpoint."),
        recall_action: stringProperty("Maintenance action performed."),
        entries: arrayObjects("NexusDock Recall entries for action=list."),
        count: integerProperty("Entry count where applicable."),
        terms: arrayStrings("Terms used for action=lint."),
        files_scanned: integerProperty("Files scanned for action=lint."),
        finding_count: integerProperty("Finding count for action=lint."),
        findings: arrayObjects("Lint findings."),
      });
    case TOOL.PRIVATE_NOTE_MANAGE:
      return outputEnvelope({
        root: stringProperty("NexusDock private notes root path."),
        private_note_store: stringProperty("Private note store name, fixed to NexusDock Private Notes."),
        action: stringProperty("Action performed."),
        query: stringProperty("Metadata-only query for action=search."),
        results: arrayObjects("Metadata-only private-note search results; never plaintext snippets."),
        metadata_only: booleanProperty("Whether search was restricted to safe metadata."),
        path: stringProperty("Plain note path for read/write/delete results."),
        encrypted_path: stringProperty("Age encrypted backup path."),
        content: stringProperty("Plaintext content returned only by explicit action=read."),
        truncated: booleanProperty("Whether returned content was truncated."),
        contains_secret: booleanProperty("Whether the note content is marked as containing secrets."),
        written: booleanProperty("Whether plaintext was written."),
        encrypted: booleanProperty("Whether encrypted backup was written."),
        deleted_plaintext: booleanProperty("Whether plaintext was deleted."),
        deleted_encrypted: booleanProperty("Whether encrypted backup was deleted."),
        notes: arrayObjects("Metadata-only private note summaries for status/list."),
        count: integerProperty("Result or note count."),
        notes_count: integerProperty("Private note count for status checks."),
        encrypted_count: integerProperty("Encrypted backup count for maintenance actions."),
        recipient: stringProperty("Age public recipient generated or used."),
        identity_created: booleanProperty("Whether a new local age identity was created."),
        algorithm: stringProperty("Encryption algorithm."),
        missing_encrypted: arrayStrings("Missing encrypted backup paths."),
        encrypted_backup_ok: booleanProperty("Whether every private note has its required encrypted backup."),
        plaintext_git_ignored: booleanProperty("Whether private note plaintext is Git-ignored."),
        keys_git_ignored: booleanProperty("Whether private note keys are Git-ignored."),
      });
    case TOOL.WORKFLOW_TEMPLATE_MANAGE:
      return outputEnvelope({
        action: stringProperty("Completed workflow template action."),
        template: objectProperty("Full workflow template returned by get."),
        templates: arrayObjects("Compact summaries from list or full active templates from get_many."),
        composition_required: booleanProperty("Whether the returned templates must be combined by the model before task creation."),
        next_required_action: stringProperty("Required model action after get_many."),
        template_id: stringProperty("Workflow template id returned by publish or retire."),
        template_summary: objectProperty("Compact workflow template summary returned by publish, retire, and list items."),
        count: integerProperty("Returned item count."),
        workflow_dir: stringProperty("Workflow template registry directory."),
        candidates: arrayObjects("Matched workflow template candidates with scores and reasons."),
        vector_search_enabled: booleanProperty("Whether optional embedding-backed template vector search is enabled for match."),
        vector_index_status: stringProperty("Template vector index status: disabled, ready, or degraded."),
        vector_index_items: integerProperty("Number of persisted template vectors for the current embedding model."),
        vector_index_available: booleanProperty("Whether workflow vector index content is available for export."),
        content: stringProperty("Raw workflow vector index JSON returned by vector_index."),
        embedding_model: stringProperty("Embedding model configured for template vector search."),
        recommended: stringProperty("Template recommendation: use_template, consider_template, or plain_task."),
        recommendation_reason: stringProperty("Reason for recommendation."),
        best_candidate_score: integerProperty("Highest template match score."),
        score_thresholds: objectProperty("Template match score thresholds."),
      });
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
  const warning = {
    type: "object", properties: {
      source: stringProperty("Context section identifier."), message: stringProperty("Safe warning message."),
    }, required: ["source", "message"], additionalProperties: false,
  };
  const rules = { type: "array", items: { type: "string" } };
  const local = strictObject({ skills: { type: "array", items: item }, dynamic_mcp: { type: "array", items: item }, rules }, "skills", "dynamic_mcp", "rules");
  const shared = strictObject({
    workflow_templates: { type: "array", items: item },
    recall: strictObject({
      enabled: booleanProperty("Whether NexusDock Recall is available."),
      items: { type: "array", items: item },
    }, "enabled", "items"),
    rules,
    warnings: { type: "array", items: warning },
  }, "workflow_templates", "recall", "rules");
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
  RECALL: "ui://agentdock/recall",
  WORKFLOW: "ui://agentdock/workflow",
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
  [UI_URI.RECALL]: "agentdock.recall.v1",
  [UI_URI.WORKFLOW]: "agentdock.workflow.v1",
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
    description: "Return one combined context for all enabled AgentDock nodes, including node-local capabilities and Nexus-owned shared Workflow and Recall context.",
    uiURI: UI_URI.CONTEXT,
  },
  {
    name: TOOL.RECALL_SEARCH,
    title: "Search NexusDock Recall",
    description: "Search Markdown documents and cards with lexical retrieval and optional semantic enhancement when embeddings are available.",
  },
  {
    name: TOOL.RECALL_READ,
    title: "Read NexusDock Recall entry",
    description: "Read one central Recall entry by path.",
  },
  {
    name: TOOL.RECALL_WRITE,
    title: "Write NexusDock Recall entry",
    description: "Plan, create, replace, append, patch, update facts, diff, or delete central Recall content. The model must choose target and action explicitly.",
    uiURI: UI_URI.RECALL,
  },
  {
    name: TOOL.RECALL_MAINTAIN,
    title: "Maintain NexusDock Recall",
    description: "Inspect sync/index state or rebuild the central Recall index.",
  },
  {
    name: TOOL.PRIVATE_NOTE_MANAGE,
    title: "Manage private notes",
    description: "Explicit low-frequency entrypoint for sensitive private notes.",
  },
  {
    name: TOOL.WORKFLOW_TEMPLATE_MANAGE,
    title: "Manage workflow templates",
    description: "List, get, get multiple, publish, retire, or match NexusDock workflow templates. get_many requires the model to compose the returned templates before task creation.",
  },
];

/** `_meta.ui.resourceUri` binding published on tool descriptors and results. */
export function toolUIResourceMeta(uri: string): Record<string, unknown> {
  return { ui: { resourceUri: uri } };
}
