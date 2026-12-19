// Types for server/storybook/path.mjs (the shared B7 path model used by the CLI, the API and the Studio simulator).

export type FlagValue = boolean | number | string | null;
export type FlagPreset = Record<string, FlagValue>;

/** Index fields the model reads; the Studio API and loadStudioIndex both provide them. */
export interface PathIndex {
  symbols: Record<string, { id: string; kind: string; parent?: string | null; deleted?: boolean; data: Record<string, any>; location: { file: string; pointer: string } }>;
  flags: Record<string, { id: string; data: { type?: string; default?: FlagValue; [key: string]: unknown }; location: { file: string; pointer: string } }>;
  edges: Array<{
    source: { kind: string; id: string };
    target?: { kind: string; id: string } | null;
    ref: string;
    relation: string;
    status: string;
    value?: FlagValue;
    location: { file: string; pointer: string };
  }>;
  records?: Array<{ kind: string; valid?: boolean; data?: Record<string, any> | null }>;
}

export const PATH_STATE_LIMIT: number;

export type PathErrorCode =
  | "unknown-flag" | "ambiguous-flag" | "bad-flag-value" | "bad-flag-preset"
  | "bad-start" | "no-start" | "ambiguous-start"
  | "bad-target" | "missing-target" | "deleted-target" | "locked";

export class PathError extends Error {
  constructor(code: PathErrorCode, message: string, extra?: Record<string, unknown>);
  code: PathErrorCode;
  candidates?: string[];
  referencedBy?: string[];
}

export interface Missing {
  kind: "flag" | "quest";
  flag?: string | null;
  quest?: string | null;
  ref: string;
  need: FlagValue | "completed";
  have?: FlagValue;
  unknown?: boolean;
  cycle?: string[];
}

export interface PathModel {
  index: PathIndex;
  defaults: FlagPreset;
  nodes: Map<string, { id: string; parent: string | null; text: string; speaker: string | null; end: boolean }>;
  quests: Map<string, { id: string; title: string; open: boolean }>;
  triggers: Map<string, string[]>;
}

export interface PathStart { id: string; node: string | null; quest?: string; source: "from" | "gameStart" | "inferred" }

export interface WalkState { node: string | null; flags: FlagPreset; active: string[]; done: string[] }

export interface WalkAction {
  kind: "choice" | "goto" | "leave" | "outcome" | "talk";
  text: string;
  to?: string | null;
  ref?: string;
  index?: number;
  quest?: string;
  outcome?: string;
  step?: string;
  ending?: boolean;
  broken?: boolean;
  missing: Missing[];
  available: boolean;
}

export interface PathStep {
  kind: WalkAction["kind"];
  at: string | null;
  to: string | null;
  text: string;
  index?: number;
  outcome?: string;
  quest?: string;
  sets?: FlagPreset;
}

export interface Blocker extends Partial<Missing> {
  kind: "flag" | "quest" | "broken" | "not-started" | "unreachable";
  at?: string | null;
}

export interface PathResult {
  supported: true;
  start: { id: string; node: string | null; source: PathStart["source"] };
  target: { id: string; kind: "node" | "quest" | "outcome" | "step" };
  preset: FlagPreset;
  found: boolean;
  steps: PathStep[];
  needs?: FlagPreset;
  blockers?: Blocker[];
  explored: number;
  limited?: true;
}

export interface LedgerRow {
  id: string;
  type?: string;
  default?: FlagValue;
  location: { file: string; pointer: string };
  reads: PathIndex["edges"];
  sets: PathIndex["edges"];
  [key: string]: unknown;
}

export function resolveFlag(index: PathIndex, key: string): string;
export function parseFlagPreset(index: PathIndex, preset?: string | Record<string, unknown> | null): FlagPreset;
export function buildPathModel(index: PathIndex): PathModel;
export function missingFor(model: PathModel, state: WalkState, requires: unknown[]): Missing[];
export function resolveStart(model: PathModel, from?: string | null): PathStart;
export function initialState(model: PathModel, start: PathStart, preset?: FlagPreset): WalkState;
export function actionsFor(model: PathModel, state: WalkState): WalkAction[];
export function applyAction(model: PathModel, state: WalkState, action: WalkAction): WalkState;
export function describeMissing(missing: Missing[]): string;
export function describeState(model: PathModel, state: WalkState): {
  node: { id: string; text: string; speaker: string | null } | null;
  actions: WalkAction[];
  flags: FlagPreset;
  active: string[];
  done: string[];
};
export function resolveTarget(model: PathModel, to: string): { id: string; kind: PathResult["target"]["kind"] };
export function findPath(index: PathIndex, options: {
  to?: string;
  from?: string | null;
  flags?: string | Record<string, unknown> | null;
  limit?: number;
  model?: PathModel;
}): PathResult;
export function describeStep(step: PathStep): string;
export function describeBlocker(item: Blocker): string;
export function flagLedger(index: PathIndex, id?: string): LedgerRow[];
export function ledgerSources(edges: PathIndex["edges"]): string[];
export interface LedgerFinding { subject: { kind: string; id: string }; location: { file: string; pointer: string } | null }
export function flagFindings<F extends LedgerFinding>(row: LedgerRow, findings: F[]): F[];
