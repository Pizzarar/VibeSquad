import type { PruneOptions, PruneSummary, StoreOptions } from "./playable-versions.mjs";
export type { PruneOptions, PruneSummary, StoreOptions };

export const EVIDENCE_KINDS: readonly ["capture", "recording", "playable", "repro"];
export const EVIDENCE_DOMAINS: {
  readonly appearance: "capture";
  readonly motion: "recording";
  readonly interaction: "playable";
  readonly "technical-failure": "repro";
};
export const EVIDENCE_FIDELITY: readonly ["placeholder", "draft-sample", "production"];
export const ALTERNATIVE_MODES: readonly ["shared-parameterized", "dual-build"];
export const DUAL_BUILD_COST_THRESHOLD: number;

export type EvidenceKind = typeof EVIDENCE_KINDS[number];
export type EvidenceDomain = keyof typeof EVIDENCE_DOMAINS;
export type EvidenceFidelity = typeof EVIDENCE_FIDELITY[number];
export type AlternativeMode = typeof ALTERNATIVE_MODES[number];
export type EvidenceStatus = "active" | "pruned";

export interface DualBuildAuth {
  experiential: true;
  highReversalCost: true;
  authorizedBy: "owner";
  incrementalCostRatio: number;
  overrideReason?: string;
}

export interface EvidenceRecord {
  evidenceId: string;
  project: string;
  kind: EvidenceKind;
  domain: EvidenceDomain | null;
  domainMismatch?: { expected: EvidenceKind; actual: EvidenceKind; reason: string };
  objectRef: string | null;
  versionId: string | null;
  uri: string | null;
  summary: string | null;
  fidelity: EvidenceFidelity;
  draftSampleCap: number | null;
  promiseRef: string | null;
  artBudgetId: string | null;
  alternativeMode: AlternativeMode;
  dualBuildAuth: DualBuildAuth | null;
  contextRef: string | null;
  protectedBy: string[];
  status: EvidenceStatus;
  createdAt: string;
  createdBy: string | null;
  meta: Record<string, unknown>;
}

export type RegisterEvidenceInput = Pick<EvidenceRecord, "project" | "kind">
  & Partial<Omit<EvidenceRecord, "project" | "kind" | "domainMismatch" | "protectedBy" | "status" | "createdAt">>
  & { allowDomainMismatch?: boolean };

export type EvidenceFilters = Partial<Pick<EvidenceRecord,
  "kind" | "domain" | "objectRef" | "versionId" | "promiseRef" | "fidelity" | "status">>
  & { protectedOnly?: boolean };

export function isValidEvidenceId(id: unknown): id is string;
export function recommendedEvidenceKind(domain: unknown): EvidenceKind | null;
export function registerEvidence(input: RegisterEvidenceInput, opts?: StoreOptions): Promise<EvidenceRecord>;
export function getEvidence(project: string, evidenceId: string, opts?: StoreOptions): EvidenceRecord | null;
/** Newest registration first, including pruned records unless filtered. */
export function listEvidence(project: string, filters?: EvidenceFilters, opts?: StoreOptions): EvidenceRecord[];
export function isProtectedEvidence(record: EvidenceRecord): boolean;
export function protectEvidence(project: string, evidenceId: string, ref: string, opts?: StoreOptions): Promise<EvidenceRecord>;
export function unprotectEvidence(project: string, evidenceId: string, ref: string, opts?: StoreOptions): Promise<EvidenceRecord>;
export function pruneEvidence(project: string, options?: PruneOptions, opts?: StoreOptions): Promise<PruneSummary>;
