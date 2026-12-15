import type { LaneProposals, ProposalRecord } from "./proposals.mjs";

export const DOC_READ_KEYS: readonly ["brief", "spec", "proposals"];
export type DocReadKey = (typeof DOC_READ_KEYS)[number];
export const MAX_DOC_SNAPSHOT_BYTES: number;

export interface DocReadOptions {
  baseDir?: string;
}

export interface DocWatermark {
  readAt: string;
  contentHash: string;
  snapshot: string;
  truncated: boolean;
  revisionSummary?: Record<string, number>;
}

export interface LineDiff {
  changed: boolean;
  firstRead?: boolean;
  addedLines: number;
  removedLines: number;
  hunks: Array<{ type: "context" | "add" | "remove"; line: string; oldLine?: number; newLine?: number }>;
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

export function validateDocTarget(teamId: string, laneId: string, docKey: string): void;
export function readDocWatermark(teamId: string, laneId: string, docKey: DocReadKey, opts?: DocReadOptions): DocWatermark | null;
export function markDocRead(teamId: string, laneId: string, docKey: DocReadKey, content: string | LaneProposals, opts?: DocReadOptions): DocWatermark;
export function computeLineDiff(beforeText: string | null | undefined, afterText: string): LineDiff;
type ProposalList = Pick<LaneProposals, "proposals"> | null | undefined;
export function computeProposalsDiff(beforeDoc: ProposalList, afterDoc: ProposalList): ProposalsDiff;
export function diffSinceRead(docKey: DocReadKey, content: string | LaneProposals, watermark: DocWatermark | null): DocDiff;
