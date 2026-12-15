import type { StoreOptions } from "./playable-versions.mjs";
export type { StoreOptions };

export const JUDGMENT_KINDS: readonly ["keep", "prefer", "protect", "reject"];
export type JudgmentKind = typeof JUDGMENT_KINDS[number];
export type JudgmentScope = "local" | "broad";
export type JudgmentStatus = "active" | "superseded" | "revoked";

export interface JudgmentRecord {
  judgmentId: string;
  project: string;
  objectRef: string;
  versionId: string;
  kind: JudgmentKind;
  scope: JudgmentScope;
  status: JudgmentStatus;
  note: string | null;
  preferredOver: string[];
  evidenceRefs: string[];
  contextRef: string | null;
  createdAt: string;
  createdBy: string | null;
  supersededBy: string | null;
  revokedAt: string | null;
  meta: Record<string, unknown>;
}

export type RecordJudgmentInput = Pick<JudgmentRecord, "project" | "objectRef" | "versionId" | "kind">
  & Partial<Pick<JudgmentRecord, "note" | "preferredOver" | "evidenceRefs" | "contextRef" | "createdBy" | "meta">>
  & { scope?: "local" };

export type JudgmentFilters = Partial<Pick<JudgmentRecord, "objectRef" | "versionId" | "kind" | "status">>;

export interface ObjectJudgmentSummary {
  objectRef: string;
  active: Record<Exclude<JudgmentKind, "reject">, JudgmentRecord | null>;
  rejections: JudgmentRecord[];
  /** All judgments for this object, newest first. */
  history: JudgmentRecord[];
}

export function isValidJudgmentId(id: unknown): id is string;
export function isValidObjectRef(ref: unknown): ref is string;
export function parseObjectRef(ref: unknown): { kind: string; id: string } | null;
export function recordJudgment(input: RecordJudgmentInput, opts?: StoreOptions): Promise<JudgmentRecord>;
export function revokeJudgment(project: string, judgmentId: string, opts?: StoreOptions): Promise<JudgmentRecord>;
export function broadenJudgmentScope(project: string, judgmentId: string, opts?: StoreOptions): Promise<JudgmentRecord>;
export function setJudgmentScope(project: string, judgmentId: string, scope: JudgmentScope, opts?: StoreOptions): Promise<JudgmentRecord>;
/** Newest first, including superseded and revoked judgments unless filtered. */
export function listJudgments(project: string, filters?: JudgmentFilters, opts?: StoreOptions): JudgmentRecord[];
export function getJudgment(project: string, judgmentId: string, opts?: StoreOptions): JudgmentRecord | null;
export function getObjectJudgmentSummary(project: string, objectRef: string, opts?: StoreOptions): ObjectJudgmentSummary;
