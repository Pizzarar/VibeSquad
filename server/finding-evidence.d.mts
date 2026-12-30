export const REVIEW_FINDING_EVIDENCE_TEXT: "review-finding-evidence:v1";
export const FINDING_EVIDENCE_FENCE: "vs:finding-evidence";
export const FINDING_EVIDENCE_VERSION: 1;
export const FINDING_EVIDENCE_MAX_ITEMS: 32;
export const FINDING_EVIDENCE_MAX_BYTES: 16384;
export const CANONICAL_TURN_ID_RE: RegExp;
export const FINDING_ID_RE: RegExp;
export const FULL_TIP_RE: RegExp;

export interface FindingEvidenceDispositionV1 {
  prior: {
    reviewer: string;
    turnId: string;
    findingId: string;
  };
  state: "fixed" | "false";
  evidence: {
    kind: "reviewed-tip-file-line";
    path: string;
    line: number;
  };
}

export interface FindingEvidenceBlockV1 {
  v: 1;
  findings: string[];
  dispositions: FindingEvidenceDispositionV1[];
}

export interface FindingEvidenceV1 extends FindingEvidenceBlockV1 {
  reviewer: string;
  turnId: string;
  repoId: string;
  branch: string;
  tip: string;
}

export interface ExtractedFindingEvidenceBlock {
  found: boolean;
  valid: boolean;
  block: FindingEvidenceBlockV1 | null;
  reason: string | null;
}

export function isValidOpaqueServerId(value: unknown): value is string;
export function isValidBranchName(value: unknown): value is string;
export function isValidRepoRelativePosixPath(value: unknown): value is string;
export function extractFindingEvidenceBlock(finalText: unknown): ExtractedFindingEvidenceBlock;
export function validateFindingEvidenceV1(record: unknown): FindingEvidenceV1 | null;
export function buildFindingEvidenceV1(args: {
  parsedBlock: FindingEvidenceBlockV1 | null | undefined;
  reviewer: string;
  turnId: string;
  repoId: string;
  branch: string;
  tip: string;
}): FindingEvidenceV1 | null;
export function repoToplevel(dir: string): string | null;
export function resolveRegisteredReviewRepo(args: {
  cwd: string | undefined;
  teams?: Array<{ paths?: string[]; lanes?: Array<{ id?: string; paths?: string[]; path?: string }> }>;
  primaryRoot?: string;
}): { repoRoot: string; repoId: string } | null;
export function resolveReviewTargetBinding(args: {
  labels?: Record<string, string> | null;
  freshLabels?: Record<string, string> | null;
  verdict?: { line?: string; branch?: string | null } | null;
  repoRoot: string | null | undefined;
  git?: (cwd: string, args: string[]) => Promise<string | null>;
}): Promise<{ branch: string; tip: string } | null>;
