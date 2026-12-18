// Client-side mirrors of the server read/write shapes consumed by ProposalsDocView.
// Kept in src/ so the client bundle never pulls in server modules that touch node/fs.

export interface LessonEntry {
  id: string;
  category: string;
  title: string;
  cause: string;
  rule: string;
  refs?: string[];
  tags?: string[];
  createdAt: string;
}

export interface LineDiff {
  changed: boolean;
  firstRead?: boolean;
  addedLines: number;
  removedLines: number;
  hunks: Array<{ type: "context" | "add" | "remove"; line: string; oldLine?: number; newLine?: number }>;
}

export type ProposalActor = {
  kind: "owner" | "agent";
  id: string;
  role?: string;
};

export type ProposalStatus = "draft" | "open" | "accepted" | "rejected" | "superseded";
export type AssumptionStatus = "unverified" | "verified" | "invalidated";
export type DissentStatus = "open" | "addressed" | "overruled";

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

export interface ProposalChoiceSummary {
  id: string;
  summary: string;
  createdAt: string;
}

export interface ProposalRecord {
  targetSha?: string;
  corrections?: Array<{ type: "correction"; revision: number; ts: string; text: string }>;
  kind?: "explore" | "deliver";
  promise?: { kind: "explore" | "deliver" };
  sourceRefs?: Array<{ sourceRef: string; text: string }>;
  buildAuthorization?: BuildAuthorization;
  id: string;
  title: string;
  summary: string;
  status: ProposalStatus;
  revision: number;
  author: ProposalActor;
  createdAt: string;
  updatedAt: string;
  choices: ProposalChoiceSummary[];
  comparisons: ComparisonRecord[];
  assumptions: AssumptionRecord[];
  dissents: DissentRecord[];
  refs: string[];
}

export interface LaneProposals {
  schemaVersion: 1;
  laneId: string;
  updatedAt: string;
  proposals: ProposalRecord[];
}

export type ProposalSummary = Pick<ProposalRecord, "id" | "title" | "revision" | "status">;

export interface ProposalsDiff {
  changed: boolean;
  added: ProposalSummary[];
  removed: ProposalSummary[];
  updated: Array<{ id: string; title: string; beforeRevision: number; afterRevision: number; changes: string[] }>;
}

export interface DocDiff {
  firstRead: boolean;
  changed: boolean;
  readAt: string | null;
  currentHash: string;
  truncated: boolean;
  diff: LineDiff | (ProposalsDiff & { lineDiff: LineDiff });
}
