export const CROSS_LABEL: "vs.claude-cross";
export type CrossStamp = {
  family: string;
  reviewer: string;
  mode: "cross" | "self" | "waived" | "pair";
  model: string;
  writers: string[];
  scope: string;
  branch: string;
  tip: string;
};
export function parseCrossStamp(raw: unknown): CrossStamp | null;
export const VERDICT_LINE_RE: RegExp;
export const VERDICT_PREFIX_SRC: string;
export const EMPHASIS_CHARS: readonly string[];
export const VERDICT_WRITER_CAPABILITY: "attested-verdict";
export function reviewTurnText(timeline: unknown): string | null;
export function lastTurnAssistantText(timeline: unknown): string;
export function extractVerdictLine(text: unknown): string | null;
export function parseContinueSignal(text: unknown): string | null;
export function reportsFailure(text: unknown): boolean;
export function failureVerdictLine(text: unknown): string | null;
export const UNTYPED_FAIL_TAG: string;
export const CONTRADICTORY_PASS_TAG: string;
export const BLOCKED_ENV_TAG: string;
export function reviewEnvStopReason(text: unknown): string | null;
export function untypedFailLine(text: unknown): string | null;
export function contradictoryPass(line: unknown): boolean;
export function stripUnverifiedPrefix(text: unknown): string;
export function failureDigestLabel(line: unknown): string;
export function parseVerdictLine(line: unknown): { verdict: "PASS" | "FAIL"; high: number | null; medium: number | null; low: number | null; severity: "H" | "M" | "L" | null; hash: string; base?: string } | null;
export type ReviewVerdict = {
  line: string;
  verdict: "PASS" | "FAIL";
  high: number;
  medium: number;
  low: number;
  sha: string;
} & ({ kind: "code"; base: string | null } | { kind: "plan"; base: null });
export function reviewVerdict(text: unknown): ReviewVerdict | null;
export type ChainProvenance = {
  createdRespawnOf?: string | null;
  respawnOfMalformed?: boolean;
  respawnOfMutated?: boolean;
  createdRespawnedAs?: boolean;
  respawnedAsMutated?: boolean;
  targetStampSeen?: boolean;
};
export function isTargetStamp(agent: { labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null | undefined): boolean;
export function isTargetVerdictRecord(record: unknown): boolean;
export type ReviewerChainScope =
  | { ok: true; reason: "ordinary" }
  | { ok: false; reason: "target-scoped" | "incomplete" | "ambiguous"; detail: string };
export function verifyReviewerChainScope(args?: {
  agent?: { id?: string; team?: string | null; lane?: string | null; labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null;
  id?: string;
  loadAgent?: (id: string) => unknown;
  maxHops?: number;
  knownAgents?: Map<string, unknown> | null;
  extraRoots?: Array<{ id?: string; agent?: { id?: string; team?: string | null; lane?: string | null; labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null }> | null;
  requireProvenance?: boolean;
}): Promise<ReviewerChainScope>;
export function verifyReviewerChainScopeSync(args?: {
  agent?: { id?: string; team?: string | null; lane?: string | null; labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null;
  id?: string;
  loadAgent?: (id: string) => unknown;
  maxHops?: number;
  knownAgents?: Map<string, unknown> | null;
  extraRoots?: Array<{ id?: string; agent?: { id?: string; team?: string | null; lane?: string | null; labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null }> | null;
  requireProvenance?: boolean;
}): ReviewerChainScope;
export function formatIsolatedReviewerDigest(summary: unknown, opts?: {
  agent?: { labels?: Record<string, unknown>; chainProvenance?: ChainProvenance | null } | null;
  chainScope?: ReviewerChainScope | null;
}): string | null;
export function isDocsTarget(token: unknown): boolean;
export function firstLine(text: unknown): string;
export function nonReviewerVerdictText(text: unknown): string;
export function isReviewerAgent(agent: { id?: string; title?: string | null; profile?: string | null; role?: string | null; labels?: Record<string, unknown> } | null | undefined): boolean;
export function digestVerdictText(args: { workerText: unknown; digestText: unknown; reviewer?: boolean; profile?: string | null }): {
  text: string;
  verdictLine: string | null;
  mismatch: boolean;
  noVerdict: boolean;
  blocked?: boolean;
};
export type AttestedVerdict = {
  reviewer: string;
  profile: string | null;
  line: string;
  branch: string | null;
  writer_family: string | null;
  chain_scope?: "ordinary";
  unit?: string;
  assigned_tip?: string;
  attempt?: string;
  started_at?: string;
  mode?: "pair";
  reviewer_family?: string | null;
  review_base?: string | null;
  review_tip?: string | null;
  review_writers?: string | null;
  findings: Array<{
    severity: "H" | "M";
    category: typeof import("./review-rule.mjs").FINDING_CATEGORIES[number];
    /** Defaults to one. Multiple missing rows of the same severity share an other entry. */
    count?: number;
  }>;
};
export function attestedVerdict(args: {
  worker: { id?: string; provider?: string | null; model?: string | null; title?: string | null; profile?: string | null; role?: string | null; createdAt?: string | number | null; labels?: Record<string, unknown> } | null | undefined;
  workerText: unknown;
  chainScope?: ReviewerChainScope | null;
}): AttestedVerdict | null;
export function entryVerdict(entry: unknown): {
  verdict: "PASS" | "FAIL";
  hash: string;
  line: string;
  reviewer: string;
  v: NonNullable<ReturnType<typeof parseVerdictLine>>;
  branch?: string;
  unit?: string;
  assignedTip?: string;
  attempt?: string;
  startedAt?: string;
  mode?: "pair";
  reviewerFamily?: string;
  writers?: string[];
  reviewBase?: string;
  reviewTip?: string;
  reviewTarget?: string;
  targetOnly?: boolean;
  chainScope?: "ordinary";
} | null;
export function recordedVerdictsForTip(entries: unknown, tip: unknown, opts?: { resolve?: (hash: string, base?: string) => string }): unknown[];
export function resolveTipVerdict(records: unknown, targetTip?: unknown): { verdict: "PASS" | "FAIL"; line: string; ts: string | null; agent: string | null; reviewer: string; source?: string; mode?: "pair"; reviewers?: string[]; families?: string[]; coveredFrom?: string } | null;
export const GATE_EXIT: { pass: 0; fail: 1; noVerdict: 2; staleHash: 3; notReviewer: 4; noBranch: 5 };
export function evaluateVerdictGate(args: {
  agent: { id?: string; title?: string | null; profile?: string | null; role?: string | null; labels?: Record<string, unknown> } | null | undefined;
  lastMessage: unknown;
  tip?: unknown;
  branch?: string;
  planSha?: string;
  chainScope?: ReviewerChainScope | null;
}): { code: number; ok: boolean; line: string; reason: string; review: ReviewVerdict | null };
export const VERDICT_STATUS: readonly ["pass", "fail", "unreadable", "stale", "unchecked"];
export type VerdictStatus = (typeof VERDICT_STATUS)[number];
export type VerdictBinding = { commit?: string | null; artifactHash?: string | null };
export function classifyVerdict(args?: {
  text?: unknown;
  reviewed?: VerdictBinding | null;
  current?: (VerdictBinding & { kind?: string | null }) | null;
  resolve?: (sha: string, base?: string) => string | null | undefined;
}): {
  status: VerdictStatus;
  commit: string | null;
  artifactHash: string | null;
  line: string;
  reason: string;
  review: ReviewVerdict | null;
};
