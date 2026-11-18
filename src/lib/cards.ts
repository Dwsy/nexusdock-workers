/**
 * Experience-card normalization for `POST /v1/recall/cards` and the MCP
 * recall_write target=card path. Ported from `internal/recall/cards.go` so both
 * entrypoints share one candidate/warning/rendering contract.
 */

export const CARD_TYPES = [
  "preference", "runbook", "bug_pattern", "deploy_note",
  "project_trap", "architecture", "decision", "anti_pattern",
] as const;

export type CardType = (typeof CARD_TYPES)[number];

const CARD_SCOPES = ["global", "project"] as const;
const CARD_STATUSES = ["inbox", "active", "verified", "quarantine", "retired"] as const;
const CARD_CONFIDENCE = ["low", "medium", "high"] as const;

export interface CardRequest {
  title?: string;
  content?: string;
  summary?: string;
  type?: string;
  scope?: string;
  project?: string;
  status?: string;
  confidence?: string;
  tags?: string[];
  source?: string;
  evidence?: string;
  boundary?: string;
  path?: string;
}

export interface Card {
  title: string;
  content: string;
  type: CardType;
  scope: string;
  project: string;
  status: string;
  confidence: string;
  tags?: string[];
  source: string;
  evidence?: string;
  boundary?: string;
  path: string;
}

/** Lowercased `[a-z0-9_-]` slug, trimmed of separators (Go `SafeSegment`). */
export function safeSegment(value: string): string {
  return value.trim().toLowerCase().replace(/ /g, "-").replace(/[^a-z0-9_-]/g, "").replace(/^[-_]+|[-_]+$/g, "");
}

function normalizeCardTags(tags: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags ?? []) {
    const tag = raw.trim().replace(/^#+|^[，,;；\s]+|[，,;；\s]+$/g, "").toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out.sort();
}

function oneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

/**
 * Normalize a card request. Rejects invalid enums and out-of-tree paths, and
 * returns reviewer warnings (never silently accepted).
 */
export function normalizeCard(req: CardRequest): { card: Card; warnings: string[] } {
  const rawProject = (req.project ?? "").trim();
  const content = (req.content ?? "").trim() || (req.summary ?? "").trim();
  const card: Card = {
    title: (req.title ?? "").trim(),
    content,
    type: (req.type ?? "") as CardType,
    scope: (req.scope ?? "").trim(),
    project: safeSegment(rawProject),
    status: (req.status ?? "").trim(),
    confidence: (req.confidence ?? "").trim().toLowerCase(),
    tags: normalizeCardTags(req.tags),
    source: (req.source ?? "").trim(),
    evidence: (req.evidence ?? "").trim(),
    boundary: (req.boundary ?? "").trim(),
    path: (req.path ?? "").trim(),
  };

  if (!card.title) throw new Error("title is required");
  if (!card.content) throw new Error("content or summary is required");
  if (!card.type) card.type = "runbook";
  if (!oneOf(CARD_TYPES, card.type)) throw new Error(`invalid card type "${card.type}"`);
  if (!card.project) card.project = "global";
  if (!card.scope) card.scope = rawProject === "" || card.project === "global" ? "global" : "project";
  if (!oneOf(CARD_SCOPES, card.scope)) throw new Error(`invalid card scope "${card.scope}"`);
  if (!card.status) card.status = "inbox";
  if (!oneOf(CARD_STATUSES, card.status)) throw new Error(`invalid card status "${card.status}"`);
  if (!card.confidence) card.confidence = "medium";
  if (!oneOf(CARD_CONFIDENCE, card.confidence)) throw new Error(`invalid card confidence "${card.confidence}"`);
  if (!card.source) card.source = "current conversation";
  if (!card.path) card.path = defaultCardPath(card);
  if (!card.path.startsWith("recall/managed/cards/") || card.path.includes("..")) {
    throw new Error("card path must live under recall/managed/cards/");
  }
  const warnings = [...new Set(cardWarnings(card))].sort();
  return { card, warnings };
}

export function cardWarnings(card: Card): string[] {
  const warnings: string[] = [];
  const contentRunes = [...card.content].length;
  if (contentRunes > 500) warnings.push("content is longer than 500 runes; split it into smaller cards");
  if (contentRunes < 20) warnings.push("content is very short; make the reusable action explicit");
  if ((card.status === "active" || card.status === "verified") && !card.evidence) {
    warnings.push("active/verified cards should include evidence");
  }
  const combined = `${card.title}\n${card.content}\n${card.evidence ?? ""}`.toLowerCase();
  for (const marker of ["private key", "access token", "password", "cookie", "credential"]) {
    if (combined.includes(marker)) {
      warnings.push("content may contain credential material");
      break;
    }
  }
  for (const marker of ["当前端口", "现在运行", "刚才日志", "临时", "一次性", "today", "now running"]) {
    if (combined.includes(marker.toLowerCase())) {
      warnings.push("content may describe temporary fact-layer state instead of reusable experience");
      break;
    }
  }
  return warnings;
}

export function defaultCardPath(card: Card): string {
  const slug = safeSegment(card.title) || new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  return `recall/managed/cards/${card.project}/${card.status}/${card.type}/${slug}.md`;
}

/** Frontmatter + body document stored in Recall for a card. */
export function renderCardMarkdown(card: Card, nowISO: string): string {
  const yaml = (value: string) => JSON.stringify(value.trim().replace(/[\r\n]+/g, " "));
  const lines = [
    "---",
    "type: recall-card",
    `card_type: ${card.type}`,
    `scope: ${card.scope}`,
    `project: ${card.project}`,
    `status: ${card.status}`,
    `confidence: ${card.confidence}`,
    `source: ${yaml(card.source)}`,
    `created_at: ${nowISO}`,
    `updated_at: ${nowISO}`,
  ];
  if (card.tags && card.tags.length > 0) lines.push(`tags: ${card.tags.join(",")}`);
  if (card.evidence) lines.push(`evidence: ${yaml(card.evidence)}`);
  lines.push("---", "", `# ${card.title}`, "", card.content);
  if (card.boundary) lines.push("", "## 使用边界", "", card.boundary);
  return lines.join("\n") + "\n";
}
