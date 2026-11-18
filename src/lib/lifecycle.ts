/**
 * Evolution lifecycle record rules — ported from `internal/recall/lifecycle.go`.
 *
 * The Workers edition stores records in RecallDO SQLite instead of
 * `recall/managed/lifecycle/*.json`, but the transition contract is identical:
 * optimistic concurrency on `expected_revision`, policy-version pinning,
 * idempotent operation ids, and immutable identity fields.
 */

import { AppError } from "./errors";

export interface LifecycleEvidence {
  ref: string;
  relation: string;
  task_id?: string;
  review_revision?: string;
  rationale?: string;
  recorded_at?: string;
}

export interface LifecycleOperation {
  id: string;
  digest: string;
}

export interface LifecycleRecord {
  evolution_id: string;
  title: string;
  statement: string;
  type: string;
  scope: string;
  project: string;
  device?: string;
  canonical_key?: string;
  status: string;
  policy_version: string;
  revision: number;
  support_count: number;
  contradict_count: number;
  source?: string;
  tags?: string[];
  evidence?: LifecycleEvidence[];
  superseded_by?: string;
  applied_operations?: LifecycleOperation[];
  created_at: string;
  updated_at: string;
}

export interface LifecycleTransition {
  operation_id: string;
  expected_revision: number;
  policy_version: string;
  next_state: string;
  evidence_refs?: string[];
  record: LifecycleRecord;
}

export interface LifecycleTransitionResult {
  record: LifecycleRecord;
  idempotent: boolean;
}

const LIFECYCLE_ID = /^evo_[a-f0-9]{16,64}$/;
const OPERATION_ID = /^op_[A-Za-z0-9_-]{8,128}$/;
const VALID_STATUSES = ["provisional", "active", "verified", "quarantine", "retired"];
const VALID_RELATIONS = ["support", "contradict"];
const MAX_APPLIED_OPERATIONS = 256;

export class LifecycleValidationError extends Error {}

/** Ported domain errors surface as the same structured failure the Go handler writes. */
export function asLifecycleAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  return new AppError("LIFECYCLE_TRANSITION_FAILED", err instanceof Error ? err.message : String(err), 400);
}

function fail(message: string): never {
  throw new LifecycleValidationError(message);
}

function normalize(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function validateLifecycleTransition(request: LifecycleTransition): void {
  if (!OPERATION_ID.test(normalize(request.operation_id))) fail("invalid operation_id");
  if (!Number.isInteger(request.expected_revision) || request.expected_revision < 0) {
    fail("expected_revision must not be negative");
  }
  if (normalize(request.policy_version) === "") fail("policy_version is required");
  if (!VALID_STATUSES.includes(normalize(request.next_state).toLowerCase())) fail("invalid next_state");

  const record = request.record ?? ({} as LifecycleRecord);
  if (normalize(record.policy_version) !== "" && record.policy_version !== request.policy_version) {
    fail("record policy_version does not match transition");
  }
  if (normalize(record.status) !== "" && record.status !== request.next_state) {
    fail("record status does not match next_state");
  }
  const refs = request.evidence_refs ?? [];
  if (refs.length > 128) fail("too many evidence_refs");
  for (const ref of refs) {
    if (normalize(ref) === "" || ref.length > 512) fail("invalid evidence_ref");
  }
  validateLifecycleRecordIdentity(record);
}

export function validateLifecycleRecordIdentity(record: LifecycleRecord): void {
  if (!LIFECYCLE_ID.test(normalize(record.evolution_id))) fail("invalid evolution_id");
  if (normalize(record.type) === "" || normalize(record.statement) === ""
    || normalize(record.scope) === "" || normalize(record.project) === "") {
    fail("lifecycle record identity is incomplete");
  }
  if ([...record.statement].length > 2000 || (record.tags?.length ?? 0) > 64) {
    fail("lifecycle record exceeds bounded identity fields");
  }
}

export function validateLifecycleRecord(record: LifecycleRecord): void {
  validateLifecycleRecordIdentity(record);
  if (!VALID_STATUSES.includes(normalize(record.status).toLowerCase())) fail("invalid lifecycle status");
  if (normalize(record.policy_version) === "") fail("lifecycle policy_version is required");
  if (!(record.revision > 0) || record.support_count < 0 || record.contradict_count < 0) {
    fail("invalid lifecycle counters or revision");
  }
  const evidence = record.evidence ?? [];
  if (evidence.length > 1024) fail("too many lifecycle evidence entries");
  for (const item of evidence) {
    if (normalize(item.ref) === "" || !VALID_RELATIONS.includes(normalize(item.relation).toLowerCase())) {
      fail("invalid lifecycle evidence");
    }
  }
  for (const operation of record.applied_operations ?? []) {
    if (!OPERATION_ID.test(operation.id) || !/^[0-9a-f]{64}$/.test(operation.digest)) {
      fail("invalid lifecycle operation metadata");
    }
  }
}

export function validateLifecycleIdentity(existing: LifecycleRecord, incoming: LifecycleRecord): void {
  const identity = (r: LifecycleRecord) => [r.evolution_id, r.type, r.statement, r.scope, r.project, r.device ?? "", r.canonical_key ?? ""];
  const before = identity(existing);
  const after = identity(incoming);
  if (before.some((value, index) => value !== after[index])) fail("lifecycle identity fields are immutable");
}

export function findLifecycleOperation(
  values: LifecycleOperation[] | undefined,
  operationId: string,
): LifecycleOperation | undefined {
  const list = values ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].id === operationId) return list[i];
  }
  return undefined;
}

/** Append one operation, keeping only the most recent window (Go maxAppliedOperationIDs). */
export function appendAppliedOperation(values: LifecycleOperation[] | undefined, operation: LifecycleOperation): LifecycleOperation[] {
  const next = [...(values ?? []), operation];
  return next.length > MAX_APPLIED_OPERATIONS ? next.slice(next.length - MAX_APPLIED_OPERATIONS) : next;
}

/**
 * Deterministic digest of one transition request. Revision/status/policy and
 * the derived timestamps/operation log are normalized away so a retried
 * identical request reproduces the same digest.
 */
export async function lifecycleTransitionDigest(request: LifecycleTransition): Promise<string> {
  const record: Partial<LifecycleRecord> = { ...request.record };
  record.revision = 0;
  record.status = request.next_state;
  record.policy_version = request.policy_version;
  delete record.applied_operations;
  record.created_at = "";
  record.updated_at = "";
  const normalized = {
    expected_revision: request.expected_revision,
    policy_version: request.policy_version,
    next_state: request.next_state,
    ...(request.evidence_refs && request.evidence_refs.length > 0 ? { evidence_refs: [...request.evidence_refs] } : {}),
    record,
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(normalized)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function lifecycleStatusRank(status: string): number {
  switch (normalize(status).toLowerCase()) {
    case "verified": return 5;
    case "active": return 4;
    case "provisional": return 3;
    case "quarantine": return 2;
    case "retired": return 1;
    default: return 0;
  }
}

export interface LifecycleSummary {
  evolution_id: string;
  title: string;
  statement: string;
  type: string;
  scope: string;
  project: string;
  device?: string;
  status: string;
  revision: number;
  support_count: number;
  contradict_count: number;
  evidence_count: number;
  tags?: string[];
  updated_at: string;
}

export interface LifecycleDetail extends LifecycleSummary {
  canonical_key?: string;
  policy_version: string;
  source?: string;
  evidence?: LifecycleEvidence[];
  superseded_by?: string;
  created_at: string;
}

export function lifecycleSummary(record: LifecycleRecord): LifecycleSummary {
  return {
    evolution_id: record.evolution_id, title: record.title, statement: record.statement,
    type: record.type, scope: record.scope, project: record.project, device: record.device,
    status: record.status, revision: record.revision, support_count: record.support_count,
    contradict_count: record.contradict_count, evidence_count: record.evidence?.length ?? 0,
    tags: record.tags, updated_at: record.updated_at,
  };
}

export function lifecycleDetail(record: LifecycleRecord): LifecycleDetail {
  return {
    ...lifecycleSummary(record),
    canonical_key: record.canonical_key, policy_version: record.policy_version, source: record.source,
    evidence: record.evidence, superseded_by: record.superseded_by, created_at: record.created_at,
  };
}
