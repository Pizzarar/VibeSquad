export const PROPOSAL_SCHEMA_VERSION: 1;
export const PROPOSAL_STATUSES: readonly ["draft", "open", "accepted", "rejected", "superseded"];
export const ASSUMPTION_STATUSES: readonly ["unverified", "verified", "invalidated"];
export const DISSENT_STATUSES: readonly ["open", "addressed", "overruled"];
export const OWNER_ONLY_PROPOSAL_STATUSES: readonly ["accepted", "rejected"];
export const OWNER_ONLY_DISSENT_STATUSES: readonly ["overruled"];
export const PROPOSAL_ID_RE: RegExp;
export const MAX_PROPOSALS_PER_LANE: 100;
export const MAX_ITEMS_PER_PROPOSAL: 50;

export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export type AssumptionStatus = (typeof ASSUMPTION_STATUSES)[number];
export type DissentStatus = (typeof DISSENT_STATUSES)[number];

export interface ProposalActor {
  kind: "owner" | "agent";
  id: string;
  role?: string;
}

export interface ComparisonRecord {
  id: string;
  label: string;
  today: string;
  proposed: string;
  impact?: string;
  todayVersionId?: string;
  proposedVersionId?: string;
}

export interface AssumptionRecord {
  id: string;
  text: string;
  status: AssumptionStatus;
  evidence?: string;
  versionId?: string;
  updatedAt: string;
}

export interface DissentRecord {
  id: string;
  author: ProposalActor;
  position: string;
  rationale: string;
  status: DissentStatus;
  resolution?: string;
  createdAt: string;
  updatedAt: string;
}

export type ProposalOwner = { kind: "owner"; id: string };
export type ProposalBuildAuthState = "authorized" | "stale" | "revoked" | "none";
export type LaneProposalStage = "captured" | "exploring" | "authorized";

export interface BuildAuthorization {
  targetSha?: string;
  revision: number;
  authorizedAt: string;
  authorizedBy: ProposalOwner;
  note?: string;
  revokedAt?: string;
  revokedBy?: ProposalOwner;
}

export interface SpendingLimit {
  maxUnits?: number;
  maxTokens?: number;
  maxUsd?: number;
  maxMinutes?: number;
}

export type ProposalPromise = { spendingLimit: SpendingLimit; deadlineAt?: string } & (
  | { kind: "explore"; curiosity: string; experiment: string; acceptanceScene?: string }
  | { kind: "deliver"; direction: string; accountableLead: string; acceptanceScene: string; completionCondition: string }
);

export interface ChoiceRecord {
  id: string;
  summary: string;
  rationale: string;
  reversible: boolean;
  category?: string;
  withinBudget: boolean;
  author: ProposalActor;
  createdAt: string;
}

export const LANDING_KINDS: readonly ["landed", "part-landed"];
export type LandingKind = (typeof LANDING_KINDS)[number];
export interface ProposalLanding { kind: LandingKind; sha: string; revision: number; landedAt: string; landedBy: ProposalActor }
export interface ProposalLandingLogEntry {
  action: "land" | "unland"; kind: LandingKind; sha: string; revision: number; at: string; by: ProposalActor;
}

export interface ProposalRecord {
  targetSha?: string;
  corrections?: Array<{ type: "correction"; revision: number; ts: string; text: string }>;
  kind?: "explore" | "deliver";
  sourceRefs?: Array<{ sourceRef: string; text: string }>;
  promise?: ProposalPromise;
  choices: ChoiceRecord[];
  buildAuthorization?: BuildAuthorization;
  landing?: ProposalLanding;
  landingLog?: ProposalLandingLogEntry[];
  id: string;
  title: string;
  summary: string;
  status: ProposalStatus;
  revision: number;
  author: ProposalActor;
  createdAt: string;
  updatedAt: string;
  comparisons: ComparisonRecord[];
  assumptions: AssumptionRecord[];
  dissents: DissentRecord[];
  refs: string[];
}

export function isTargetSha(value: unknown): value is string;
export interface ApplyReceipt {
  proposalId: string;
  sourceIndex: number;
  revision: number;
  targetSha?: string;
}

export interface LaneProposals {
  applies?: ApplyReceipt[];
  schemaVersion: 1;
  laneId: string;
  updatedAt: string;
  proposals: ProposalRecord[];
}

export type ProposalPatch = Partial<Pick<ProposalRecord, "id" | "title" | "summary" | "status" | "refs" | "promise">>;
export type ComparisonPatch = Partial<ComparisonRecord>;
export type AssumptionPatch = Partial<Omit<AssumptionRecord, "updatedAt">>;
export type DissentPatch = Partial<Omit<DissentRecord, "author" | "createdAt" | "updatedAt">>;

export function readLaneProposals(
  teamId: string, laneId: string, rootDir?: string, baseDir?: string,
): LaneProposals & ({ unreadable?: false; error?: never } | { unreadable: true; error: string });

export interface ProposalMutation {
  proposal: ProposalRecord;
  doc: LaneProposals;
}

export function applyToProposal(
  teamId: string, laneId: string,
  input: { proposalId?: string; revision?: number; targetSha?: string; correction?: boolean; title?: string; kind: "explore" | "deliver"; sourceRef: string; text: string },
  actor: ProposalActor, rootDir?: string, baseDir?: string,
): ProposalMutation & { receipt: ApplyReceipt };

/** Each successful mutation returns the saved document and the proposal at its new revision. */
export function upsertProposal(
  teamId: string, laneId: string, patch: ProposalPatch, actor: ProposalActor, rootDir?: string, baseDir?: string,
): ProposalMutation;

export function upsertComparison(
  teamId: string, laneId: string, proposalId: string, patch: ComparisonPatch, actor: ProposalActor,
  rootDir?: string, baseDir?: string,
): ProposalMutation & { comparison: ComparisonRecord };

export function upsertAssumption(
  teamId: string, laneId: string, proposalId: string, patch: AssumptionPatch, actor: ProposalActor,
  rootDir?: string, baseDir?: string,
): ProposalMutation & { assumption: AssumptionRecord };

export function upsertDissent(
  teamId: string, laneId: string, proposalId: string, patch: DissentPatch, actor: ProposalActor,
  rootDir?: string, baseDir?: string,
): ProposalMutation & { dissent: DissentRecord };

export function proposalHasAuthorizedPromise(proposal: ProposalRecord): boolean;
export function proposalBuildAuthState(proposal?: ProposalRecord | null): ProposalBuildAuthState;
export function summarizeLaneProposalStage(doc?: LaneProposals | null, opts?: { hasSpec?: boolean }): LaneProposalStage;

export interface ProposalAuthorizationMutation extends ProposalMutation {
  authorizationState: ProposalBuildAuthState;
}

export function setProposalPromise(
  teamId: string, laneId: string, proposalId: string, promiseInput: ProposalPromise,
  actor: ProposalActor, rootDir?: string, baseDir?: string,
): ProposalAuthorizationMutation;

export function recordProposalChoice(
  teamId: string, laneId: string, proposalId: string, input: Omit<ChoiceRecord, "id" | "author" | "createdAt">,
  actor: ProposalActor, rootDir?: string, baseDir?: string,
): ProposalAuthorizationMutation & { choice: ChoiceRecord };

interface PromiseDetails {
  targetSha?: string;
  revision: number;
  kind: ProposalPromise["kind"];
  spendingLimit: SpendingLimit;
  proposal: ProposalRecord;
  promise: ProposalPromise;
}

export function assertAuthorizedPromise(
  teamId: string, laneId: string, proposalId: string, rootDir?: string, baseDir?: string,
): { promiseId: string; deadlineAt: string | null } & (
  | ({ authorized: true; reason?: never } & PromiseDetails)
  | ({ authorized: false; reason: string } & { [K in keyof PromiseDetails]: PromiseDetails[K] | null })
);

export function authorizeProposalBuild(
  teamId: string, laneId: string, input: { proposalId: string; revision: number; targetSha?: string; note?: string },
  actor: ProposalOwner, rootDir?: string, baseDir?: string,
): ProposalAuthorizationMutation;

export function revokeProposalBuild(
  teamId: string, laneId: string, input: { proposalId: string; note?: string },
  actor: ProposalOwner, rootDir?: string, baseDir?: string,
): ProposalAuthorizationMutation;
export function draftWavePromise(
  teamId: string, laneId: string,
  input: { id: string; title: string; summary?: string; targetSha: string; refs?: string[];
    promise: { direction: string; accountableLead: string; acceptanceScene: string; completionCondition: string;
      spendingLimit: SpendingLimit; deadlineAt?: string } },
  actor: ProposalActor, rootDir?: string, baseDir?: string,
): { proposal: ProposalRecord; created: boolean };

export function shaOnOriginMaster(repoDir: string, sha: string): string | null;
export function landProposal(
  teamId: string, laneId: string, input: { proposalId: string; sha: string; part?: boolean },
  actor: ProposalActor, rootDir?: string, baseDir?: string,
  opts?: { verifyShaFn?: (repoDir: string, sha: string) => string | null },
): { proposal: ProposalRecord; landing: ProposalLanding; doc: LaneProposals };
export function unlandProposal(
  teamId: string, laneId: string, input: { proposalId: string },
  actor: ProposalActor, rootDir?: string, baseDir?: string,
): { proposal: ProposalRecord; landing: null; doc: LaneProposals };
export function currentLanding(proposal?: ProposalRecord | null): ProposalLanding | null;
