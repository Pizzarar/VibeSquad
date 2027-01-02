// Pure helpers for UsageDashboard (.ts so node tests can import them).

// @ts-expect-error The shared JS module has no declarations.
import { canonicalFamily, customProviders, lineageOfModel, modelRows, modelLineOf, poolOfKey, PROVIDERS, ROUTE_POOLS } from "../server/provider-registry.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { priceFor } from "../runner/adapters/pricing.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { deriveWfArm } from "../server/wf-label.mjs";
import { registryLabel } from "../server/coordinator-profiles.mjs";
import type { InboxCard } from "./types";
import { etDateTime } from "./etTime.ts";

export type CreditRow = {
  provider: string;
  balance: number | null;
  currency: string | null;
  checkedAt: string | null;
  status: string;
  capped?: boolean;
};

export type LimitRow = {
  provider: string;
  window: string;
  usedPct: number;
  resetsAt: string | null;
  source?: string;
  at?: string;
  checkedAt?: string | null;
  burnPctPerHour: number;
  etaToCap: string | null;
  poolAgents?: { count: number; agentIds: string[]; text: string };
};

const routePool = (key: string) => ROUTE_POOLS[poolOfKey(key)];
const isPoolLimit = (l: { provider: string; pool?: string }) => Boolean(l.pool || routePool(l.provider)) || l.provider.includes("/");

function sharedPoolFamilies(key: string): string {
  return key.split("/").at(-1)!.split("-").map((name) => registryLabel(lineageOfModel(name), true) ?? name).join("/");
}

function poolLabel(key: string): string | undefined {
  const pool = routePool(key);
  if (!pool) return undefined;
  if (pool.direct) return `3rd-party pool (${sharedPoolFamilies(pool.keys[0])})`;
  return registryLabel(key) ?? registryLabel(pool.runner);
}

/** Usage can supply custom labels. */
export const providerLabel = (p: string, providers?: ProviderRow[] | null): string => {
  const pool = routePool(p);
  const label = pool?.direct ? `${registryLabel(PROVIDERS[pool.runner].family, true)} plan · 3rd-party models (${sharedPoolFamilies(pool.keys[0])})` : poolLabel(p);
  return providers?.find(r => r.id === p)?.label || label || registryLabel(p) || p;
};

function poolTitle(key: string): string | undefined {
  const pool = routePool(key);
  if (!pool) return undefined;
  const runner = registryLabel(pool.runner);
  return pool.direct
    ? `${runner}'s built-in 3rd-party model pool (${sharedPoolFamilies(pool.keys[0])}), separate from the ${registryLabel(pool.direct)} subscription.`
    : `${poolLabel(key)} has its own quota on ${runner}.`;
}

export function limitTooltip(l: Pick<LimitRow, "provider" | "poolAgents">): string | undefined {
  const title = poolTitle(l.provider);
  if (!title || !routePool(l.provider)?.direct) return title;
  return `${title} Used here by: ${l.poolAgents?.text ?? "0 VibeSquad agents (used outside VibeSquad)"}.`;
}
export type Stats = { turns: number; costUsd: number; inputTokens: number; outputTokens: number; avgTokensPerTurn: number };
export type LaneRow = Stats & {
  lane: string;
  agents: number;
  restarts: number;
  handoffs: number;
  coordinationShare: number;
  // v2 (usa-5): all optional so an older payload still renders.
  workingMs?: number;
  idleMs?: number;
  workPct?: number;
  avgUnitCycleMs?: number | null;
  planCycleMs?: number | null;
  planCycles?: number[];
  fixAfterMergeCount?: number;
  fixAfterMergeRate?: number;
};
export type RoleRow = Stats & { role: string };
export type PerLane = {
  lane: string;
  mergedUnits: number;
  reviewRounds: number;
  avgReviewRounds: number;
  costPerMergedUnit: number;
  // v2 (usa-5)
  avgUnitCycleMs?: number | null;
  fixAfterMergeCount?: number;
  fixAfterMergeRate?: number;
};
export type LoopRow = { agentId: string; lane: string; role: string; title?: string; turns: number };
export type SpawnStorm = {
  lane: string;
  role: string;
  count: number;
  windowMs: number;
  firstAt: string;
  lastAt: string;
  zeroTurnExits: number;
  countExclRespawns?: number;
  kind?: "fail" | "fan-out";
};
export type LongTurnBucket = { turns: number; costUsd: number };
export type LongTurnSplit = { productive: LongTurnBucket; waiting?: LongTurnBucket; loop: LongTurnBucket; other: LongTurnBucket };
export type LaneRoleLongTurns = Partial<LongTurnSplit> & { teamId: string; lane: string; role: string };
export type LeadLongTurns = { threshold: number; pooled: LongTurnSplit; bySquad?: (Partial<LongTurnSplit> & { teamId: string })[]; byLaneRole?: LaneRoleLongTurns[] };

export type FamilySplitRow = {
  family: string;
  runs?: number;
  units: number;
  turns: number;
  costUsd: number;
  /** Implementer-run spend only. Includes runs whose unit never merged, so costPerUnit is an upper bound. */
  implementerCostUsd?: number;
  costPerUnit: number | null;
  firstTryPassCount: number;
  firstTryKnown: number;
  firstTryPassRate: number | null;
};

/** Compact family suffix for workflow/profile tables; empty when only pre-R10 unlabeled data is present. */
export function formatFamilySuffix(byFamily?: FamilySplitRow[]): string {
  if (!byFamily?.length || !byFamily.some((f) => f.family !== "unlabeled")) return "";
  return byFamily.map((f) => `${f.family} ${f.units > 0 ? f.units : (f.runs ?? 0)}`).join(" · ");
}

type ReviewerFailCounts = { failsConfirmed: number; failsFalse: number; failsUnknown: number };

export type ProfileRow = Partial<ReviewerFailCounts> & {
  provider: string;
  profile: string;
  role: string;
  /** v0.4: model / stakes / jobKind (absent on older servers) */
  model?: string;
  stakes?: string;
  jobKind?: string;
  runs: number;
  turns: number;
  avgTurnsPerRun: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  workingMs: number;
  idleMs: number;
  passCount: number;
  passRate: number;
  successRate?: number | null;
  successBasis?: string;
  loopCount: number;
  mergedUnits: number;
  reviewRounds: number;
  avgReviewRounds: number;
  costPerMergedUnit: number | null;
  /** usa-36 (absent on older servers) */
  costPerRun?: number | null;
  fixAfterMergeCount: number;
  fixAfterMergeRate: number;
  avgUnitCycleMs: number | null;
  byFamily?: FamilySplitRow[];
};
export type MergedUnit = {
  implementerModel?: string | null;
  implementerProfile?: string | null;
  implementerArm?: string | null;
  implementerArmReason?: string | null;
  firstReviewVerdict?: string | null;
  reviewSource?: string | null;
  reviewRounds?: number | null;
  fixRounds?: number | null;
  fixAfterMerge?: boolean | null;
  implementerShared?: boolean | null;
  /** usa-68: pre-first-FAIL implementer runs of a multi-profile unit (share sums to 1) */
  implementerShares?: { agentId?: string; model?: string | null; profile?: string | null; family?: string | null; costUsd?: number | null; share: number }[] | null;
  costUsd?: number | null;
};
export type RouteChangedAt = {
  "server/stakes-ladder.mjs": string | null;
  "server/role-route.mjs": string | null;
  "server/exp6-arm.mjs": string | null;
  "server/provider-failover.mjs": string | null;
  latest: string | null;
  [file: string]: string | null;
};

/** GET USAGE_LIMITS_URL: provider rows whose limits are real and whose run figures (spend, units, live agents) are still empty. */
export type UsageLimits = { costsPending: true; providers: ProviderRow[]; creditThresholdUsd?: number };

export type UsageData = {
  limits: LimitRow[];
  credits?: CreditRow[];
  creditThresholdUsd?: number;
  lanes: LaneRow[];
  byRole: RoleRow[];
  coordination?: { coordinationTokens: number; executionTokens: number; coordinationShare: number };
  merged?: { perLane: PerLane[]; units?: MergedUnit[] };
  ledgerCoverage?: LedgerCoverage;
  loops?: { threshold: number; flagged: LoopRow[] };
  byProfile?: ProfileRow[];
  spawnStorms?: SpawnStorm[];
  spawnFanOut?: SpawnStorm[];
  leadLongTurns?: LeadLongTurns;
  usageReview?: UsageReview;
  cohorts?: Cohorts;
  floor?: Floor;
  savings?: Savings;
  byWorkflow?: WorkflowRow[];
  cheapPool?: CheapPool | null;
  squad?: string | null;
  squads?: string[];
  autonomy?: Autonomy;
  planScores?: PlanScores;
  burstCohorts?: BurstCohorts;
  readyTime?: ReadyTime | null;
  compaction?: CompactionStats | null;
  routing?: { routeChangedAt: RouteChangedAt; roleProvider7d?: RoleProviderRow[]; failovers?: FailoverRow[]; failoverTotals?: FailoverTotals; shadowMismatch?: ShadowMismatch; reviewMatrix?: ReviewMatrix; reviewMatrix7d?: ReviewMatrix };
  /** usa-80: one row per registry + custom provider (server/providers-catalog.mjs buildProviderOverview). */
  providers?: ProviderRow[];
};

/** usa-81 routing health rows (server/providers-catalog.mjs buildRoutingHealth). */
export type RoleProviderRow = { role: string; provider: string; runs: number; costUsd: number; turns: number };
export type FailoverRow = { at: string; agentId?: string; lane?: string | null; role: string; why: string; from: string | null; to: string; tier?: string | null };
export type FailoverTotals = { total7d: number; byWhy: Record<string, number>; byMove: { from: string | null; to: string; why: string; n: number }[] };
/** idea-2743: legacy-name spawns whose walk disagreed with resolveRoute's replay (`shadow=` on vs.route), 7d. */
export type ShadowMismatch = { count7d: number; recent: { at: string; agentId?: string; profile: string; shadow: string }[] };
export type ReviewMatrix = Record<string, Record<string, number>>;

/** usa-80 provider row. Spend/units follow the squad filter; limits, credits and status are global. */
export type ProviderStatus = "ok" | "capped" | "off" | "stale" | "not installed";
export type ProviderLimit = { provider: string; pool?: string; window: string; usedPct: number; resetsAt?: string | null; burnPctPerHour?: number; etaToCap?: string | null; checkedAt?: string | null };
type ProviderDay = { day: string; costUsd: number; tokens?: number };

/** usa-93 (server buildSubAccounts): one billing account under a provider row, picked by the run's model route prefix. */
export type ProviderSubAccount = {
  id: string; prefix: string; label: string; billing: "api" | "plan";
  status: "ok" | "capped" | "no data"; statusDetail?: string;
  limits: ProviderLimit[]; credits?: CreditRow[];
  /** Last Go usage poll outcome (ok | rate-limited | no-key | not-found | bad-shape | http-error | timeout | error); null = never polled. */
  limitStatus?: string | null; limitCheckedAt?: string | null;
  agents?: { live: number; byRole: Record<string, number> };
  spendTodayUsd: number; spend7dUsd: number; spendUsd?: number;
  spendByDay?: ProviderDay[];
  tokensToday?: number; tokens7d?: number; tokens?: number;
};
export type ProviderRow = {
  id: string; label: string; family?: string; custom?: boolean; status: ProviderStatus; statusDetail?: string;
  limits: ProviderLimit[]; credits?: CreditRow[]; planType?: string;
  /** usa-87 f1: pool caps of this provider (opencode-qwen / opencode-llama); never part of its status. */
  subCaps?: { id: string; sub: string; reason: string }[];
  /** usa-93: billing sub-accounts keyed by route prefix (OpenCode: DeepSeek API vs OpenCode Go), each with its own chip. */
  subAccounts?: ProviderSubAccount[];
  agents: { live: number; byRole: Record<string, number> };
  spendTodayUsd: number; spend7dUsd: number; spendUsd: number; units?: number;
  /** usa-83 r1: last 7 days, oldest first, zero days kept. */
  spendByDay?: ProviderDay[];
  tokensToday?: number; tokens7d?: number; tokens?: number;
  costPerUnit: number | null; firstTryPassRate: number | null;
  reviews: { given: number; received: number };
  failovers: { in: number; out: number; allCapped: number; windowDays: number };
  readyTime: { count: number; medianFirstResponseExclQueueMs: number | null; p90FirstResponseExclQueueMs: number | null; medianQueuedMs: number | null } | null;
};

/** usa-24 autonomy block (server/providers-catalog.mjs getUsage). Ratios are null when their denominator is 0. */
export type SquadAutonomyRow = {
  squad: string; mergedUnits: number; turns: number; costUsd: number; firstTryPassRate: number | null; avgReviewRounds: number | null;
  costPerUnit: number | null; /** merges inside log coverage (idea-192); ratios use this */ mergedInCoverage?: number; ownerTouches: number; unitsPerOwnerTouch: number | null; longestUnassistedStreak: number; stalls: number; medianUnblockMs: number | null;
};
export type Autonomy = {
  ownerTouches: { total: number; needsYou: number; you: number; xsquadInput: number; perMergedUnit: number | null; unitsPerOwnerTouch: number | null; perHandoff: number | null };
  unassistedStreak: { current: number; longest: number };
  stalls: { total: number; blockers: number; failRuns: number; medianUnblockMs: number | null; p90UnblockMs: number | null };
  planAutonomy: { handoffs: number; mergedUnits: number; unitsPerHandoff: number | null; avgPlanCycleMs: number | null };
  bySquad: SquadAutonomyRow[];
};

export function relTime(ms: number, now: number): string {
  const d = ms - now;
  const a = Math.abs(d);
  const m = Math.round(a / 60_000);
  const txt = m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m / 1440)}d`;
  return d >= 0 ? `in ${txt}` : `${txt} ago`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function dayTime(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function capEtaBeforeReset(l: Pick<ProviderLimit, "etaToCap" | "resetsAt">): number | null {
  const eta = Date.parse(l.etaToCap ?? "");
  const reset = Date.parse(l.resetsAt ?? "");
  return Number.isFinite(eta) && (!Number.isFinite(reset) || eta < reset) ? eta : null;
}

export function etaText(l: LimitRow): string {
  const eta = capEtaBeforeReset(l);
  if (eta !== null) return "hits cap ~" + dayTime(eta);
  if (l.etaToCap) return "";
  return l.burnPctPerHour > 0 ? "won't cap before reset" : "idle · no burn";
}

// ---- usa-45: limit sample age (last *check*, not last *change*)

/** "sampled Xh ago" line from the last check time; "" when unknown. */
export function limitSampledText(checkedAt: string | null | undefined, now: number): string {
  const t = checkedAt ? Date.parse(checkedAt) : NaN;
  if (!Number.isFinite(t)) return "";
  return `sampled ${relTime(Math.min(t, now - 1), now)}`;
}

/** Format a prepaid credit balance with leading sign before currency symbol (e.g. "-$0.06", "$14.50", "-CNY 0.06"). */
export function formatCreditBalance(amount: number, currency?: string | null): string {
  const cur = (currency ?? "USD").toUpperCase();
  const sym = cur === "USD" ? "$" : `${cur} `;
  const sign = amount < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(amount).toFixed(2)}`;
}

/** Format a credit threshold using the row's currency (e.g. "$10", "CNY 10"). */
export function formatCreditThreshold(threshold: number, currency?: string | null): string {
  const cur = (currency ?? "USD").toUpperCase();
  const sym = cur === "USD" ? "$" : `${cur} `;
  const sign = threshold < 0 ? "-" : "";
  const abs = Math.abs(threshold);
  const formatted = Number.isInteger(abs) ? String(abs) : abs.toFixed(2);
  return `${sign}${sym}${formatted}`;
}

/** Human duration from ms: `42m`, `3.1h`, `1.2d`, or `—` for missing/negative. */
export function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const m = ms / 60_000;
  if (m < 60) return `${Math.round(m)}m`;
  if (m < 48 * 60) return `${(m / 60).toFixed(1)}h`;
  return `${(m / 1440).toFixed(1)}d`;
}

/** Fraction (0..1) -> `NN%`, or `—` for missing. */
export function pctText(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${Math.round(n * 100)}%`;
}

/** Work fraction (0..1) -> `NN% / NN%` work/idle split, or `—` for missing. */
export function workIdlePct(workPct: number | null | undefined): string {
  if (workPct === null || workPct === undefined || !Number.isFinite(workPct)) return "—";
  const w = Math.round(workPct * 100);
  return `${w}% / ${100 - w}%`;
}

/** One-line spawn-retry storm text: `lane · role · N spawns in Xm` (or `N zero-turn exits`). */
export function stormText(s: SpawnStorm): string {
  const mins = Math.max(1, Math.round((s.windowMs ?? 0) / 60_000));
  const m = s.countExclRespawns;
  const spawns = typeof m === "number" && m !== s.count ? `${s.count} (${m} excl. respawns)` : `${s.count}`; // parenthetical only when it differs
  const tail = s.zeroTurnExits > 0 ? `${s.zeroTurnExits} zero-turn exits` : `${spawns} spawns in ${mins}m`;
  return `${s.lane} · ${s.role} · ${tail}`;
}

export type SortKey = "lane" | "tokens" | "costUsd" | "turns" | "avg" | "coord" | "restarts" | "handoffs" | "merged" | "rounds" | "costUnit" | "workPct" | "cycle" | "fixRate";
export type Row = {
  lane: string; tokens: number; costUsd: number; turns: number; avg: number; coord: number; restarts: number; handoffs: number;
  merged: number; rounds: number | null; costUnit: number | null; looped: number;
  workPct: number | null; unitCycleMs: number | null; planCycleMs: number | null; fixRate: number | null;
};
export function buildRows(d: UsageData): Row[] {
  const per = new Map((d.merged?.perLane ?? []).map((p) => [p.lane, p]));
  const loops = new Map<string, number>();
  for (const f of d.loops?.flagged ?? []) loops.set(f.lane, (loops.get(f.lane) ?? 0) + 1);
  return (d.lanes ?? []).map((l) => {
    const p = per.get(l.lane);
    return {
      lane: l.lane, tokens: l.inputTokens + l.outputTokens, costUsd: l.costUsd, turns: l.turns, avg: l.avgTokensPerTurn,
      coord: l.coordinationShare, restarts: l.restarts, handoffs: l.handoffs, merged: p?.mergedUnits ?? 0,
      rounds: p ? p.avgReviewRounds : null, costUnit: p ? p.costPerMergedUnit : null, looped: loops.get(l.lane) ?? 0,
      workPct: typeof l.workPct === "number" ? l.workPct : null,
      unitCycleMs: l.avgUnitCycleMs ?? p?.avgUnitCycleMs ?? null,
      planCycleMs: l.planCycleMs ?? null,
      fixRate: l.fixAfterMergeRate ?? p?.fixAfterMergeRate ?? null,
    };
  });
}

const SORT_FIELD: Record<SortKey, keyof Row> = {
  lane: "lane", tokens: "tokens", costUsd: "costUsd", turns: "turns", avg: "avg", coord: "coord",
  restarts: "restarts", handoffs: "handoffs", merged: "merged", rounds: "rounds", costUnit: "costUnit",
  workPct: "workPct", cycle: "unitCycleMs", fixRate: "fixRate",
};

export function sortRows(rows: Row[], key: SortKey, dir: 1 | -1): Row[] {
  const field = SORT_FIELD[key];
  return [...rows].sort((a, b) => {
    const x = a[field] as string | number | null;
    const y = b[field] as string | number | null;
    if (x === null && y === null) return a.lane.localeCompare(b.lane);
    if (x === null) return 1; // nulls always last
    if (y === null) return -1;
    const c = typeof x === "string" ? x.localeCompare(y as string) : (x as number) - (y as number);
    return c * dir || a.lane.localeCompare(b.lane);
  });
}

/** Fold "former-*" (replaced) roles into their live role so the split stays brainstorm/lead/worker. Order: brainstorm, lead, worker, then others. */
export function foldRoles(roles: RoleRow[]): RoleRow[] {
  const m = new Map<string, RoleRow>();
  for (const r of roles) {
    const role = (r.role || "unknown").toLowerCase().replace(/^former[-_ ]/, "");
    const t = m.get(role);
    if (!t) { m.set(role, { ...r, role }); continue; }
    t.turns += r.turns; t.costUsd += r.costUsd; t.inputTokens += r.inputTokens; t.outputTokens += r.outputTokens;
  }
  const order = ["brainstorm", "lead", "worker"];
  return [...m.values()]
    .map((r) => ({ ...r, avgTokensPerTurn: r.turns ? Math.round((r.inputTokens + r.outputTokens) / r.turns) : 0 }))
    .sort((x, y) => (order.indexOf(x.role) + 1 || 99) - (order.indexOf(y.role) + 1 || 99));
}

// ---- v2: implementer / profile comparison (usa-6)

/** One display row of the profile comparison table, with work% and fix rate normalised to fractions. */
export type ProfileView = {
  key: string;
  profile: string;
  provider: string;
  role: string;
  model: string | null;
  stakes: string | null;
  jobKind: string | null;
  runs: number;
  turns: number;
  avgTurnsPerRun: number;
  passRate: number;
  successRate: number | null;
  successBasis: string;
  reviewerFails?: ReviewerFailCounts;
  mergedUnits: number;
  avgReviewRounds: number;
  costPerMergedUnit: number | null;
  costPerRun: number | null;
  fixRate: number;
  workPct: number | null;
  byFamily?: FamilySplitRow[];
};

const IMPLEMENTER_ROLES = new Set(["worker", "implementer"]);

const RAW_PROFILE_ID = /^agent_profile_/i;
export const ORPHAN_PROFILE_LABEL = "(unlabelled profile)";

/** Raw `agent_profile_*` ids (profile deleted or never named) collapse to one readable label. */
export function humanizeProfile(profile: string): string {
  return RAW_PROFILE_ID.test(profile || "") ? ORPHAN_PROFILE_LABEL : profile;
}

/** Fold reviewer evidence by count and implementer success by merged units. */
function mergeSuccess(a: ProfileView, b: ProfileView): Pick<ProfileView, "successRate" | "successBasis" | "reviewerFails"> {
  if (a.reviewerFails || b.reviewerFails) {
    const reviewerFails = {
      failsConfirmed: (a.reviewerFails?.failsConfirmed ?? 0) + (b.reviewerFails?.failsConfirmed ?? 0),
      failsFalse: (a.reviewerFails?.failsFalse ?? 0) + (b.reviewerFails?.failsFalse ?? 0),
      failsUnknown: (a.reviewerFails?.failsUnknown ?? 0) + (b.reviewerFails?.failsUnknown ?? 0),
    };
    const judged = reviewerFails.failsConfirmed + reviewerFails.failsFalse;
    return { reviewerFails, successRate: judged ? reviewerFails.failsConfirmed / judged : null, successBasis: judged ? "reviewer-fail-precision" : "no-signal" };
  }
  if (a.successRate === null || b.successRate === null) {
    const keep = a.successRate !== null ? a : b;
    return { successRate: keep.successRate, successBasis: keep.successRate === null ? a.successBasis : keep.successBasis };
  }
  const byUnits = a.successBasis === "implementer-first-try-pass";
  const wa = byUnits ? a.mergedUnits : a.runs;
  const wb = byUnits ? b.mergedUnits : b.runs;
  return { successRate: wa + wb > 0 ? (a.successRate * wa + b.successRate * wb) / (wa + wb) : a.successRate, successBasis: a.successBasis };
}

const SUCCESS_BASIS_LABEL: Record<string, string> = {
  "implementer-first-try-pass": "Implementer: merged units that passed review on the first try",
  "reviewer-fail-precision": "Reviewer FAIL precision",
  "no-signal": "No reliable log signal for this role (plan done / handoff accepted are not recorded)",
};
/** Success cell text: percent, or `—` when the role has no signal. */
export const successText = (p: Pick<ProfileView, "successRate">): string => pctText(p.successRate);
export function successTooltip(p: Pick<ProfileView, "successBasis" | "reviewerFails">): string {
  const counts = p.reviewerFails;
  if (counts) {
    const n = counts.failsConfirmed + counts.failsFalse;
    return `Reviewer FAIL precision (n = ${n}, ${counts.failsConfirmed} confirmed, ${counts.failsFalse} false). Unknown FAILs = ${counts.failsUnknown}`;
  }
  return SUCCESS_BASIS_LABEL[p.successBasis] ?? p.successBasis;
}

export function buildProfiles(d: UsageData): ProfileView[] {
  const out = new Map<string, ProfileView>();
  const msByKey = new Map<string, { work: number; idle: number }>();
  for (const p of d.byProfile ?? []) {
    const total = (p.workingMs ?? 0) + (p.idleMs ?? 0);
    const successBasis = !p.successBasis || p.successBasis === "reviewer-pass-lines" ? "no-signal" : p.successBasis;
    const view: ProfileView = {
      key: p.model ? `${p.provider}|${p.model}|${p.stakes ?? ""}|${p.jobKind ?? ""}` : `${p.provider}|${humanizeProfile(p.profile)}|${p.role}`,
      profile: humanizeProfile(p.profile),
      provider: p.provider,
      role: p.role,
      model: p.model ?? null,
      stakes: p.stakes ?? null,
      jobKind: p.jobKind ?? null,
      runs: p.runs ?? 0,
      turns: p.turns ?? 0,
      avgTurnsPerRun: p.avgTurnsPerRun ?? 0,
      passRate: p.passRate ?? 0,
      successRate: successBasis === "no-signal" ? null : (p.successRate ?? null),
      successBasis,
      reviewerFails: p.failsConfirmed === undefined ? undefined : {
        failsConfirmed: p.failsConfirmed, failsFalse: p.failsFalse ?? 0, failsUnknown: p.failsUnknown ?? 0,
      },
      mergedUnits: p.mergedUnits ?? 0,
      avgReviewRounds: p.avgReviewRounds ?? 0,
      costPerMergedUnit: p.costPerMergedUnit ?? null,
      costPerRun: typeof p.costPerRun === "number" && Number.isFinite(p.costPerRun) ? p.costPerRun : null,
      fixRate: p.fixAfterMergeRate ?? 0,
      workPct: total > 0 ? (p.workingMs ?? 0) / total : null,
      byFamily: p.byFamily,
    };
    const ms = msByKey.get(view.key) ?? { work: 0, idle: 0 };
    ms.work += p.workingMs ?? 0;
    ms.idle += p.idleMs ?? 0;
    msByKey.set(view.key, ms);
    const prev = out.get(view.key);
    if (!prev) {
      out.set(view.key, view);
      continue;
    }
    // Folded orphan ids: combine with run/unit weights so the merged row stays honest.
    const runs = prev.runs + view.runs;
    const units = prev.mergedUnits + view.mergedUnits;
    const wRun = (a: number, b: number) => (runs > 0 ? (a * prev.runs + b * view.runs) / runs : 0);
    const wUnit = (a: number, b: number) => (units > 0 ? (a * prev.mergedUnits + b * view.mergedUnits) / units : 0);
    const cost = prev.costPerMergedUnit === null && view.costPerMergedUnit === null ? null : wUnit(prev.costPerMergedUnit ?? 0, view.costPerMergedUnit ?? 0);
    const cpr = prev.costPerRun === null && view.costPerRun === null ? null : wRun(prev.costPerRun ?? 0, view.costPerRun ?? 0);
    out.set(view.key, {
      ...prev,
      costPerRun: cpr,
      runs,
      turns: prev.turns + view.turns,
      avgTurnsPerRun: runs > 0 ? (prev.turns + view.turns) / runs : 0,
      passRate: wRun(prev.passRate, view.passRate),
      ...mergeSuccess(prev, view),
      mergedUnits: units,
      avgReviewRounds: wUnit(prev.avgReviewRounds, view.avgReviewRounds),
      costPerMergedUnit: cost,
      fixRate: wUnit(prev.fixRate, view.fixRate),
      workPct: ms.work + ms.idle > 0 ? ms.work / (ms.work + ms.idle) : null,
    });
  }
  return [...out.values()];
}

// ---- usa-16: Bug Chaser inbox view (pure; cards come from IdeaInbox's useInboxCards)

export type InboxFilter = "all" | "queue" | "accepted" | "closed";
export const INBOX_FILTERS: { key: InboxFilter; label: string }[] = [
  { key: "all", label: "ALL" },
  { key: "queue", label: "IN QUEUE" },
  { key: "accepted", label: "ACCEPTED" },
  { key: "closed", label: "REJECTED" },
];
export const BUG_CHASER_LANE = "bug-chaser";
export const PERFECTION_LANE = "perfection";

/** Bucket a card for the filter pills. Closed wins over accepted; accepted wins over queue. */
export function inboxBucket(c: Pick<InboxCard, "status" | "topicAgentId"> & { deliveredAt?: string | null }): Exclude<InboxFilter, "all"> {
  if (c.status === "rejected" || c.status === "archived") return "closed";
  if (c.status === "accepted" || c.status === "handed-off" || c.topicAgentId || c.deliveredAt) return "accepted";
  return "queue";
}

/** Triage inbox scope: bug-chaser or perfection lane cards, plus any card a usage review sent. */
export function isTriageCard(c: Pick<InboxCard, "laneId" | "source">): boolean {
  const lane = String(c.laneId ?? "").toLowerCase();
  return lane === BUG_CHASER_LANE || lane === PERFECTION_LANE || Boolean(c.source?.startsWith("usage-review"));
}

export function bugInboxCards(cards: InboxCard[]): InboxCard[] {
  return cards.filter(isTriageCard).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export type LaneBadge = { key: string; label: string };
export function inboxLaneBadge(laneId: string | undefined): LaneBadge {
  const lane = String(laneId ?? "").toLowerCase();
  if (lane === BUG_CHASER_LANE) return { key: "bug", label: "Bug" };
  if (lane === PERFECTION_LANE) return { key: "perfection", label: "Perfection" };
  return { key: "other", label: lane || "other" };
}

export function inboxCounts(cards: InboxCard[]): Record<InboxFilter, number> {
  const n: Record<InboxFilter, number> = { all: cards.length, queue: 0, accepted: 0, closed: 0 };
  for (const c of cards) n[inboxBucket(c)] += 1;
  return n;
}

export function filterInbox(cards: InboxCard[], f: InboxFilter): InboxCard[] {
  return f === "all" ? cards : cards.filter((c) => inboxBucket(c) === f);
}

/** Mail-style sender for the CRT row: usage-review cards name the reviewing model, the rest name their lane. */
export function inboxFrom(c: Pick<InboxCard, "laneId" | "source">): { key: string; label: string } {
  const source = (c.source ?? "").toLowerCase();
  if (source.startsWith("usage-review:")) {
    const key = source.slice("usage-review:".length).trim();
    if (/^[a-z0-9_-]+$/.test(key)) {
      const family = canonicalFamily(key) || lineageOfModel(key);
      const line = family && modelLineOf(family, key);
      const label = customProviders().get(key)?.label ?? (line || registryLabel(family, true)?.slice(0, 3) || key);
      return { key, label: label.toUpperCase() };
    }
  }
  const lane = inboxLaneBadge(c.laneId);
  if (lane.key === "bug") return { key: "bug", label: "BUG" };
  if (lane.key === "perfection") return { key: "perfection", label: "PERF" };
  return { key: "other", label: lane.label.toUpperCase() };
}

export function inboxStatusLabel(c: Pick<InboxCard, "status" | "topicAgentId">): string {
  const b = inboxBucket(c);
  return b === "closed" ? (c.status === "rejected" ? "Rejected" : "Closed") : b === "accepted" ? "In flight" : "Queued";
}

export function inboxIdLabel(id: string): string {
  return `#${id}`;
}

const money = (n: number) => `$${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;

export function profileSummary(profiles: unknown[]): string {
  return `Implementer / Profile comparison · ${profiles.length} profile${profiles.length === 1 ? "" : "s"}`;
}

export function workflowSummary(savings: { routingSavingsUsd: number; parallelSpeedup: number | null } | null | undefined, modes: number): string {
  const parts = ["Savings & Workflow Era"];
  if (savings) parts.push(`saved ${usdText(savings.routingSavingsUsd)} vs Opus (API-equivalent)`, `${speedupText(savings.parallelSpeedup)} speedup`);
  parts.push(`${modes} mode${modes === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

const coordSplit = (coordShare: number | null | undefined): string => (typeof coordShare === "number" && Number.isFinite(coordShare) ? `coord ${pctText(coordShare)} / exec ${pctText(1 - coordShare)}` : "coord — / exec —");
export function rolesSummary(coordShare: number | null | undefined, loops: number, storms: number): string {
  return `Roles, Loops & Storms · ${coordSplit(coordShare)} · ${loops} loop${loops === 1 ? "" : "s"} · ${storms} storm${storms === 1 ? "" : "s"}`;
}
/** usa-82 r1: the Cost tab's Roles panel shows only the split (loops and storms live on Routing), so its header names only the split. */
export const rolesPanelSummary = (coordShare: number | null | undefined): string => `Roles · ${coordSplit(coordShare)}`;

export function efficiencySummary(cohorts: { recent: { firstTryPassRate?: number | null } } | null | undefined, floor: { cleanShare: number | null; cleanCostPerUnit: number | null } | null | undefined): string {
  const parts = ["Efficiency & Clean-Run Floor"];
  if (cohorts) parts.push(`1st-try PASS ${pctText(cohorts.recent.firstTryPassRate)}`);
  if (floor) parts.push(`clean ${pctText(floor.cleanShare)} (${usdText(floor.cleanCostPerUnit)}/unit)`);
  return parts.join(" · ");
}

/** usa-127: cheapPool export block (server/providers-catalog.mjs buildCheapPool). Every number may be null = unknown, never 0. */
export type CheapPoolWeek = { week: string; partial?: boolean; coverage?: { daysMissingPoolSplit?: number } | null; pricing?: string | null; runs?: number | null; tokens?: number | null; actualUsd?: number | null; claudeEquivUsd?: number | null; gptEquivUsd?: number | null; savedUsd?: number | null; firstTryPassRate?: number | null; reviewedUnits?: number | null; n?: number | null; smallSample?: boolean };
export type CheapPool = { scope?: { activity?: string; passRate?: string } | null; pools?: string[]; baseline?: string; weeks?: CheapPoolWeek[]; poolLimits?: { pool: string; window: string; usedPct: number }[]; note?: string };
export type CheapPoolRow = { week: string; partial: boolean; pricing: string; runs: string; tokens: string; claudeEquiv: string; gptEquiv: string; passRate: string; smallSample: boolean; gaps: number };

/** One display row per ISO week, newest first. Null/undefined renders as an em dash, never 0. */
export function cheapPoolRows(cp: CheapPool | null | undefined): CheapPoolRow[] {
  const num = (v: number | null | undefined, f: (n: number) => string) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : f(v));
  return (cp?.weeks ?? []).map((w) => ({
    week: w.week,
    partial: !!w.partial,
    pricing: w.pricing ?? "—",
    runs: num(w.runs, (n) => String(Math.round(n))),
    tokens: tokText(w.tokens),
    claudeEquiv: usdText(w.claudeEquivUsd),
    gptEquiv: usdText(w.gptEquivUsd),
    passRate: pctText(w.firstTryPassRate),
    smallSample: w.firstTryPassRate !== null && w.firstTryPassRate !== undefined && (w.smallSample === true || (w.n ?? 0) < 5) && (w.n ?? 0) > 0,
    gaps: w.coverage?.daysMissingPoolSplit ?? 0,
  })).reverse();
}

export function cheapPoolLimitsText(cp: CheapPool | null | undefined): string {
  const l = cp?.poolLimits ?? [];
  return l.length ? l.map((x) => `${x.pool} ${x.window} ${Math.round(x.usedPct)}%`).join(" · ") : "";
}

/** Collapsed-header summary: newest week with data. */
export function cheapPoolSummary(cp: CheapPool | null | undefined): string {
  const rows = cheapPoolRows(cp);
  if (!rows.length) return "no data";
  const r = rows.find((x) => x.runs !== "—") ?? rows[0];
  return `${r.week}: ${r.runs} runs · Claude-equiv ${r.claudeEquiv}`;
}

/** Persistence key for a collapsible dashboard section. */
export const usageOpenKey = (id: string): string => `vs.usage.open.${id}`;

/** One-line rollups for the collapsed detail tables. */
export function laneSummary(rows: { costUsd: number; merged: number; looped?: number }[]): string {
  const cost = rows.reduce((s, r) => s + r.costUsd, 0);
  const merged = rows.reduce((s, r) => s + r.merged, 0);
  const loops = rows.reduce((s, r) => s + (r.looped ?? 0), 0);
  return `Lane breakdown · ${rows.length} lane${rows.length === 1 ? "" : "s"} · ${money(cost)} · ${merged} merged · ${loops} loop${loops === 1 ? "" : "s"}`;
}

function isImplementerView(p: Pick<ProfileView, "role" | "jobKind">): boolean {
  return p.jobKind ? p.jobKind === "implementer" : IMPLEMENTER_ROLES.has((p.role || "").toLowerCase());
}

/** Model cell: the v0.4 model id, else the legacy profile name. */
export const profileModelLabel = (p: Pick<ProfileView, "model" | "profile">): string => p.model || p.profile;
/** Kind cell: v0.4 jobKind, else the legacy role. */
export const profileKindLabel = (p: Pick<ProfileView, "jobKind" | "role">): string => p.jobKind || p.role || "–";

/** Tooltip + text for the squad "Merged" cell; shows "(in-cov N)" only when coverage differs from the total (idea-192). */
export function mergedCoverageNote(r: { mergedUnits: number; mergedInCoverage?: number }): { text: string; title: string } | null {
  if (r.mergedInCoverage === undefined || r.mergedInCoverage === null || r.mergedInCoverage === r.mergedUnits) return null;
  return { text: `(in-cov ${r.mergedInCoverage})`, title: "merges inside log coverage; ratios use this" };
}

/** Non-implementer reading order: the jobs that act on units first, unlabelled/legacy rows last. */
const JOB_KIND_ORDER = ["reviewer", "lead", "brainstorm", "digest", "scout"];

const jobKindRank = (p: Pick<ProfileView, "jobKind">): number => {
  const i = JOB_KIND_ORDER.indexOf((p.jobKind ?? "").toLowerCase());
  return i === -1 ? JOB_KIND_ORDER.length : i;
};

/** Implementers first (merged units desc, then name); the rest grouped by jobKind, runs desc, then name. */
export function sortProfiles(rows: ProfileView[]): ProfileView[] {
  return [...rows].sort((a, b) => {
    const ai = isImplementerView(a) ? 0 : 1;
    const bi = isImplementerView(b) ? 0 : 1;
    if (ai !== bi) return ai - bi;
    if (ai === 0) {
      if (b.mergedUnits !== a.mergedUnits) return b.mergedUnits - a.mergedUnits;
      return a.profile.localeCompare(b.profile) || a.provider.localeCompare(b.provider);
    }
    const ar = jobKindRank(a);
    const br = jobKindRank(b);
    if (ar !== br) return ar - br;
    if (b.runs !== a.runs) return b.runs - a.runs;
    return a.profile.localeCompare(b.profile) || a.provider.localeCompare(b.provider);
  });
}

// ---- usa-8: Opus & Gemini usage review section

export type ReviewResult = { ok: boolean; text?: string; error?: string; ms?: number };
export type UsageReviewRecord = {
  at: string;
  trigger: string;
  interval: string;
  turnsAtRun: number;
  opus: ReviewResult;
  gemini: ReviewResult;
};
export type UsageReview = {
  interval: string;
  inFlight: boolean;
  last: UsageReviewRecord | null;
  nextAt: string | null;
  waitingForTurns: boolean;
  history: UsageReviewRecord[];
};

export const USAGE_REVIEW_INTERVALS = ["off", "6h", "12h", "1d", "3d", "5d", "2w"] as const;
export type UsageReviewInterval = (typeof USAGE_REVIEW_INTERVALS)[number];
export const USAGE_REVIEW_LABELS: Record<UsageReviewInterval, string> = {
  off: "Off", "6h": "6h", "12h": "12h", "1d": "1d", "3d": "3d", "5d": "5d", "2w": "2w",
};

/** Status line for the review section: `off`, `waiting for new turns`, `never reviewed`, or `last reviewed … · next in …` / `… · due`. */
export function usageReviewStatus(r: UsageReview | null | undefined, now: number): string {
  if (!r) return "";
  if (r.interval === "off") return "off";
  if (r.waitingForTurns) return "waiting for new turns";
  if (!r.last) return "never reviewed";
  const parts = [`last reviewed ${relTime(Date.parse(r.last.at), now)}`];
  if (r.nextAt) {
    const next = Date.parse(r.nextAt);
    if (Number.isFinite(next)) parts.push(next <= now ? "due" : `next in ${dur(next - now)}`);
  }
  return parts.join(" · ");
}

/** Split a model's free-text brief into display lines, stripping common bullet markers and blank lines. */
export function splitBullets(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•·]\s*|\d+[.)]\s*)/, "").trim())
    .filter(Boolean);
}

/** Lines to render for one model's last review: `[]` empty, `["error: …"]` when it failed, else the split bullets. */
export function reviewBullets(result: ReviewResult | null | undefined): string[] {
  if (!result) return [];
  if (!result.ok) return [result.error ? `error: ${result.error}` : "error: review failed"];
  return splitBullets(result.text);
}

/** Optimistically apply a fresh usageReview payload onto an existing usage snapshot (after a POST). */
export function withUsageReview(data: UsageData, review: UsageReview | null | undefined): UsageData {
  if (!review) return data;
  return { ...data, usageReview: review };
}

// ---- usa-11: efficiency trend, clean-run floor, savings & A/B workflow era

export type CohortStats = {
  units: number;
  firstTryPassRate: number | null;
  avgReviewRounds: number | null;
  costPerUnit: number | null;
  tokensPerUnit: number | null;
  avgUnitCycleMs: number | null;
  fixAfterMergeRate: number | null;
};
export type CohortKey = "firstTryPassRate" | "avgReviewRounds" | "costPerUnit" | "avgUnitCycleMs" | "fixAfterMergeRate";
export type LedgerCoverageGapDay = {
  day: string;
  status: "incomplete";
  reasons: string[];
  archivedUnits: number | null;
  effectiveUnits: number;
  locIncompleteUnits: number;
};
export type LedgerCoverage = {
  status: "complete" | "incomplete";
  hasGap: boolean;
  hasUnitGap: boolean;
  hasLocGap: boolean;
  gapDays: LedgerCoverageGapDay[];
  note: string | null;
};
export type Cohorts = {
  recent: CohortStats;
  prior: CohortStats;
  delta: Partial<Record<CohortKey | "tokensPerUnit", number | null>>;
  comparisonHeld?: boolean;
  gapDays?: string[];
};
export type Floor = {
  cleanCostUsd: number;
  cleanShare: number | null;
  wasteShare: number | null;
  cleanCostPerUnit: number | null;
  cleanTokensPerUnit: number | null;
  reworkCostUsd: number;
  loopAndAbandonedCostUsd: number;
  fixAfterMergeCostUsd: number;
  restartOverheadCostUsd: number;
};
export type Savings = {
  routingSavingsUsd: number;
  soloOpusBaselineUsd: number;
  actualCostUsd: number;
  routingSavingsPct: number | null;
  contextSavingsTokens: number;
  monolithicBaselineTokens: number;
  parallelSpeedup: number | null;
  totalLocChanged: number;
  costPer100Loc: number | null;
  costPerMergedUnit: number | null;
  coverageGap?: boolean;
  ratioNote?: string;
};
export type WorkflowRow = {
  workflowMode: string;
  units: number;
  firstTryPassRate: number | null;
  unknownReviewUnits?: number;
  avgReviewRounds: number;
  costUsd: number;
  costPerUnit: number | null;
  costPer100Loc: number | null;
  tokensPerUnit: number;
  avgUnitCycleMs: number | null;
  fixAfterMergeRate: number;
  costCoverage: number;
  byFamily?: FamilySplitRow[];
};

/** Metrics shown as cohort tiles, in display order. `higherIsBetter` drives the good/bad colouring. */
export const COHORT_METRICS: { key: CohortKey; label: string; higherIsBetter: boolean; kind: "pct" | "rounds" | "usd" | "dur" }[] = [
  { key: "firstTryPassRate", label: "1st-try PASS %", higherIsBetter: true, kind: "pct" },
  { key: "avgReviewRounds", label: "Rev rounds/unit", higherIsBetter: false, kind: "rounds" },
  { key: "costPerUnit", label: "Cost/unit", higherIsBetter: false, kind: "usd" },
  { key: "avgUnitCycleMs", label: "Cycle/unit", higherIsBetter: false, kind: "dur" },
  { key: "fixAfterMergeRate", label: "Fix rate", higherIsBetter: false, kind: "pct" },
];

/** Dollar text from a raw float: `—` for null/NaN, 2 decimals (3 below 10 cents so small costs stay visible). */
export function usdText(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n > 0 && n < 0.1) return `$${n.toFixed(3)}`;
  return `$${n >= 100 ? n.toFixed(0) : n.toFixed(2)}`;
}

/** Token count: `—` for missing, `1.2k` / `3.4M` otherwise. */
export function tokText(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  return a >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
}

export type DeltaDir = "up" | "down" | "flat" | "none";
export type Trend = "good" | "bad" | "flat" | "none";

/** Direction arrow + whether the change is an improvement. null/NaN delta -> `none`; |delta| < eps -> `flat`. */
export function deltaTrend(delta: number | null | undefined, higherIsBetter: boolean, eps = 1e-9): { dir: DeltaDir; trend: Trend } {
  if (delta === null || delta === undefined || !Number.isFinite(delta)) return { dir: "none", trend: "none" };
  if (Math.abs(delta) < eps) return { dir: "flat", trend: "flat" };
  const up = delta > 0;
  return { dir: up ? "up" : "down", trend: up === higherIsBetter ? "good" : "bad" };
}

/** Format a metric value by kind (`pct` fraction, `rounds` 1dp, `usd`, `dur` ms). */
export function cohortValueText(kind: "pct" | "rounds" | "usd" | "dur", v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (kind === "pct") return pctText(v);
  if (kind === "rounds") return v.toFixed(1);
  if (kind === "usd") return usdText(v);
  return dur(v);
}

/** Signed delta text with arrow, e.g. `▲ +12%`, `▼ -$0.40`, `— no prior` when missing, `• 0` when flat. */
export function deltaText(kind: "pct" | "rounds" | "usd" | "dur", delta: number | null | undefined): string {
  const { dir } = deltaTrend(delta, true);
  if (dir === "none") return "— no prior";
  if (dir === "flat") return "• no change";
  const d = delta as number;
  const sign = d > 0 ? "+" : "-";
  const a = Math.abs(d);
  const body = kind === "pct" ? `${Math.round(a * 100)}%` : kind === "rounds" ? a.toFixed(1) : kind === "usd" ? usdText(a) : dur(a);
  return `${dir === "up" ? "▲" : "▼"} ${sign}${body}`;
}

export type FloorSegment = { key: "clean" | "rework" | "loops" | "fixes" | "restarts"; label: string; usd: number; share: number };

/** Stacked-bar segments (clean + 4 waste buckets) with share of the segment total (so widths sum to 100% even if clean was clamped). */
export function floorSegments(f: Floor | null | undefined): FloorSegment[] {
  if (!f) return [];
  const raw: [FloorSegment["key"], string, number][] = [
    ["clean", "Clean shipping", f.cleanCostUsd],
    ["rework", "Rework (extra rounds)", f.reworkCostUsd],
    ["loops", "Loops/Abandoned", f.loopAndAbandonedCostUsd],
    ["fixes", "Post-merge fixes", f.fixAfterMergeCostUsd],
    ["restarts", "Restart overhead", f.restartOverheadCostUsd],
  ];
  const vals = raw.map(([, , v]) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = vals.reduce((s, v) => s + v, 0);
  return raw.map(([key, label], i) => ({ key, label, usd: vals[i], share: total > 0 ? vals[i] / total : 0 }));
}

/** Parallel speedup as `1.8x`, `—` when missing. */
export function speedupText(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return `${n.toFixed(1)}x`;
}

export const LOW_COST_COVERAGE = 0.8;
/** True when under 80% of a workflow's units have a known (non-zero) cost. */
export function lowCostCoverage(coverage: number | null | undefined): boolean {
  return typeof coverage === "number" && Number.isFinite(coverage) && coverage < LOW_COST_COVERAGE;
}

/** Registry providers with selectable models lacking a usable price reference. */
export function providersWithPricingGaps(): string[] {
  return Object.entries<{ models: { status: string; priceRef: string | null }[] }>(PROVIDERS).flatMap(([id, provider]) =>
    provider.models.some((model) =>
      (model.status === "active" || model.status === "trial") &&
      model.priceRef !== "plan" && (!model.priceRef || !priceFor(model.priceRef)))
      ? [registryLabel(id) ?? id] : []);
}

/** Workflow rows sorted by units desc then mode; tolerates a missing array. */
export function sortWorkflows(rows: WorkflowRow[] | null | undefined): WorkflowRow[] {
  return [...(rows ?? [])].sort((a, b) => b.units - a.units || a.workflowMode.localeCompare(b.workflowMode));
}

export const USAGE_EXPORT_MD_URL = "/__vibesquad/providers/usage-export?format=md";

/** Squad filter persistence + URLs (usa-25). */
export const USAGE_SQUAD_KEY = "vs.usage.squad";
export const USAGE_URL = "/__vibesquad/providers/usage";
/** Limits only, with no log scan behind it: answers at once while USAGE_URL is still adding up costs. */
export const USAGE_LIMITS_URL = "/__vibesquad/providers/usage-limits";
export const QUOTA_ALERTS_URL = "/__vibesquad/providers/quota-alerts";
export const squadQuery = (squad: string | null | undefined): string => (squad ? `squad=${encodeURIComponent(squad)}` : "");
export const usageUrl = (squad: string | null | undefined): string => (squad ? `${USAGE_URL}?${squadQuery(squad)}` : USAGE_URL);
export const usageExportMdUrl = (squad: string | null | undefined): string => (squad ? `${USAGE_EXPORT_MD_URL}&${squadQuery(squad)}` : USAGE_EXPORT_MD_URL);

/** Pill label: `efi` -> `EFI` (short ids), `vibesquad` -> `Vibesquad`; the server id stays the filter value. */
export function squadLabel(id: string): string {
  if (!id) return id;
  return id.length <= 3 ? id.toUpperCase() : id.charAt(0).toUpperCase() + id.slice(1);
}

/** A stored/clicked squad only counts while the server still lists it (or before the list arrives). */
export function validSquad(squad: string | null | undefined, squads: string[] | null | undefined): string | null {
  if (!squad) return null;
  return !squads || squads.length === 0 || squads.includes(squad) ? squad : null;
}

const ratioText = (n: number | null | undefined): string => (typeof n === "number" && Number.isFinite(n) ? (Number.isInteger(n) ? String(n) : n.toFixed(2)) : "—");

/** One-line collapsed header for the Autonomy section. */
export function autonomySummary(a: Autonomy | null | undefined, squad: string | null | undefined): string {
  const scope = squad ? squadLabel(squad) : "All Squads";
  if (!a) return `Autonomy & Dogfood · ${scope} · no data`;
  return `Autonomy & Dogfood · ${scope} · ${ratioText(a.ownerTouches.unitsPerOwnerTouch)} units/touch · streak ${a.unassistedStreak.current} (best ${a.unassistedStreak.longest}) · ${a.stalls.total} stall${a.stalls.total === 1 ? "" : "s"}`;
}

export type AutonomyTile = { key: string; label: string; value: string; sub: string; sub2?: string };

/** The five KPI tiles of the scorecard strip. */
export function autonomyTiles(a: Autonomy): AutonomyTile[] {
  const o = a.ownerTouches;
  return [
    { key: "units-per-touch", label: "Units / Owner Touch", value: ratioText(o.unitsPerOwnerTouch), sub: `${o.total} touches (needs-you ${o.needsYou}, you ${o.you}, xsquad ${o.xsquadInput})` },
    { key: "streak", label: "Unassisted Merge Streak", value: String(a.unassistedStreak.current), sub: `longest ${a.unassistedStreak.longest}` },
    { key: "needs-you-per-unit", label: "Needs-You / Unit", value: ratioText(o.perMergedUnit), sub: `${ratioText(o.perHandoff)} touches / handoff` },
    { key: "stalls", label: "Stalls & Median Unblock", value: dur(a.stalls.medianUnblockMs), sub: `${a.stalls.total} stalls (${a.stalls.blockers} blocker, ${a.stalls.failRuns} FAIL) · p90 ${dur(a.stalls.p90UnblockMs)}` },
    { key: "units-per-handoff", label: "Units / Plan Handoff", value: ratioText(a.planAutonomy.unitsPerHandoff), sub: `${a.planAutonomy.handoffs} handoffs -> ${a.planAutonomy.mergedUnits} units` },
  ];
}

/** usa-26 ready-time + compaction blocks (server/providers-catalog.mjs buildReadyTime/buildCompaction). All ms; null = no data. */
export type ReadyGroup = {
  provider: string; count: number; queuedCount: number; queuedShare: number | null;
  medianFirstResponseMs: number | null; p90FirstResponseMs: number | null;
  medianFirstResponseExclQueueMs: number | null; p90FirstResponseExclQueueMs: number | null;
  medianReadyMs: number | null; p90ReadyMs: number | null;
  medianReadyExclQueueMs: number | null; p90ReadyExclQueueMs: number | null;
  medianQueuedMs: number | null; p90QueuedMs: number | null;
};
export type ReadyTime = { overall: ReadyGroup | null; byProvider: ReadyGroup[]; baseline: { paseoSpawnMedianMs: number; runnerSpawnMedianMs: number } };
export type CompactionStats = {
  runs: number; totalCostUsd: number; avgCostUsd: number | null; totalTokens: number; avgTokens: number | null;
  tokensSaved: number; handoffRuns: number; restartOverheadCostUsd: number; avgHandoffCostUsd: number | null;
  /** usa-38 (absent on older servers) */
  okRate?: number | null; meanOkCostUsd?: number | null; meanSuccessorFirstTurnCostUsd?: number | null;
};

const isNum = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Sub-minute-friendly latency: `450ms`, `3.2s`, then dur() (`2m`, `1.1h`); `—` for missing. */
export function msText(ms: number | null | undefined): string {
  if (!isNum(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  return dur(ms);
}

/** `med / p90` pair, `—` when both missing. */
export const medP90Text = (med: number | null | undefined, p90: number | null | undefined): string => (isNum(med) || isNum(p90) ? `${msText(med)} / ${msText(p90)}` : "—");

/** Spawn speedup pill: `Spawn: 0.45s vs 165s · ~367x faster`; `—` when the baseline is unusable. */
export function readyPillText(r: ReadyTime | null | undefined): string {
  const b = r?.baseline;
  if (!b || !isNum(b.paseoSpawnMedianMs) || !isNum(b.runnerSpawnMedianMs) || b.runnerSpawnMedianMs <= 0) return "—";
  const secs = (ms: number) => (ms < 10_000 ? parseFloat((ms / 1000).toFixed(2)).toString() : String(Math.round(ms / 1000)));
  return `Spawn: ${secs(b.runnerSpawnMedianMs)}s vs ${secs(b.paseoSpawnMedianMs)}s · ~${Math.round(b.paseoSpawnMedianMs / b.runnerSpawnMedianMs)}x faster`;
}

/** Collapsed header for the Ready-Time section. */
export function readyTimeSummary(r: ReadyTime | null | undefined, c?: CompactionStats | null): string {
  const o = r?.overall;
  if (!o || !o.count) return "Ready Time & Compaction · no data";
  const comp = c && c.runs ? ` · ${c.runs} compaction${c.runs === 1 ? "" : "s"}` : "";
  return `Ready Time & Compaction · ${o.count} run${o.count === 1 ? "" : "s"} · 1st response ${msText(o.medianFirstResponseExclQueueMs)} med (excl queue) · queue ${pctText(o.queuedShare)}${comp}`;
}

export type ReadyTile = { key: string; label: string; value: string; sub: string; sub2?: string };

/** KPI tiles: First Response excl/incl queue, Queue Share, Compaction vs Handoff cost. Missing data renders `—`. */
/** `ok 80% · ok $0.25 vs successor 1st turn $1.50`; each missing value renders `—`. */
export function compactionOkText(c: Pick<CompactionStats, "okRate" | "meanOkCostUsd" | "meanSuccessorFirstTurnCostUsd">): string | undefined {
  if (!isNum(c.okRate) && !isNum(c.meanOkCostUsd) && !isNum(c.meanSuccessorFirstTurnCostUsd)) return undefined;
  const usd = (n: number | null | undefined) => (isNum(n) ? usdText(n) : "—");
  return `ok ${pctText(isNum(c.okRate) ? c.okRate : null)} · ok ${usd(c.meanOkCostUsd)} vs successor 1st turn ${usd(c.meanSuccessorFirstTurnCostUsd)}`;
}

export function readyTimeTiles(r: ReadyTime | null | undefined, c: CompactionStats | null | undefined): ReadyTile[] {
  const o = r?.overall ?? null;
  const usdOrDash = (n: number | null | undefined) => (isNum(n) ? usdText(n) : "—");
  return [
    { key: "first-response-excl", label: "1st Response (excl queue)", value: msText(o?.medianFirstResponseExclQueueMs), sub: `p90 ${msText(o?.p90FirstResponseExclQueueMs)}` },
    { key: "first-response-incl", label: "1st Response (incl queue)", value: msText(o?.medianFirstResponseMs), sub: `p90 ${msText(o?.p90FirstResponseMs)}` },
    { key: "queue-share", label: "Queue Share", value: pctText(o?.queuedShare), sub: o ? `${o.queuedCount} of ${o.count} runs · wait med ${msText(o.medianQueuedMs)}` : "no runs" },
    {
      key: "compaction-vs-handoff", label: "Compaction vs Handoff",
      value: c ? `${usdOrDash(c.avgCostUsd)} vs ${usdOrDash(c.avgHandoffCostUsd)}` : "—",
      sub: c ? `${c.runs} compaction${c.runs === 1 ? "" : "s"} · ${tokText(c.tokensSaved)} tok saved · ${c.handoffRuns} handoff${c.handoffRuns === 1 ? "" : "s"}` : "no data",
      sub2: c ? compactionOkText(c) : undefined,
    },
  ];
}

// ---- usa-39: jobKind filter pills for the profile table

export type ProfileKindFilter = "all" | "implementers" | "reviewers" | "digests" | "coord";
export const PROFILE_KIND_KEY = "vs.usage.profileKind";
export const PROFILE_KIND_FILTERS: { key: ProfileKindFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "implementers", label: "Implementers" },
  { key: "reviewers", label: "Reviewers" },
  { key: "digests", label: "Digests & Scouts" },
  { key: "coord", label: "Coord" },
];
/** Stored value -> a valid filter; anything unknown falls back to `all`. */
export const parseProfileKind = (v: string | null | undefined): ProfileKindFilter =>
  PROFILE_KIND_FILTERS.some((f) => f.key === v) ? (v as ProfileKindFilter) : "all";

/** Kind bucket for a row: v0.4 jobKind, else the legacy role. Unknown kinds only show under All. */
function profileKindBucket(p: Pick<ProfileView, "jobKind" | "role">): ProfileKindFilter | null {
  const k = (p.jobKind || p.role || "").toLowerCase();
  if (k === "implementer" || k === "worker") return "implementers";
  if (k === "reviewer") return "reviewers";
  if (k === "digest" || k === "scout") return "digests";
  if (k === "lead" || k === "brainstorm") return "coord";
  return null;
}
export function filterProfilesByKind<T extends Pick<ProfileView, "jobKind" | "role">>(rows: T[], f: ProfileKindFilter): T[] {
  return f === "all" ? rows : rows.filter((p) => profileKindBucket(p) === f);
}
/** Cost/unit for rows that merge units, else `$/run` (— when absent). */
export function costCellText(p: Pick<ProfileView, "mergedUnits" | "costPerMergedUnit" | "costPerRun">): string {
  if (p.costPerMergedUnit !== null && p.mergedUnits > 0) return usdText(p.costPerMergedUnit);
  return p.costPerRun !== null && p.costPerRun !== undefined ? `${usdText(p.costPerRun)}/run` : "—";
}

export type LongTurnRow = { key: "productive" | "waiting" | "loop" | "other"; label: string; turns: number; costUsd: number; pct: number | null };

/** Pick the squad row when a squad filter is set (zeros if absent), else pooled. Missing data -> null (tile hidden). */
export function leadLongTurnRows(l: LeadLongTurns | undefined, squad: string | null): LongTurnRow[] | null {
  if (!l || !l.pooled) return null;
  // Pooled only when no squad filter; a filtered squad with no row shows zero buckets (never another scope's numbers).
  const src: Partial<LongTurnSplit> = squad ? (l.bySquad?.find((b) => b.teamId === squad) ?? {}) : l.pooled;
  const keys = [["productive", "Productive"], ["waiting", "Waiting"], ["loop", "Loop"], ["other", "Other"]] as const;
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
  const total = keys.reduce((a, [k]) => a + num(src[k]?.costUsd), 0);
  return keys.map(([key, label]) => ({ key, label, turns: num(src[key]?.turns), costUsd: num(src[key]?.costUsd), pct: total > 0 ? num(src[key]?.costUsd) / total : null }));
}

export type LaneRoleRow = { key: string; lane: string; role: string; productive: LongTurnBucket; waiting: LongTurnBucket; loop: LongTurnBucket; other: LongTurnBucket };

/** usa-52: lane x role long-turn rows (usa-49 byLaneRole), squad-filtered, summed across teams, sorted by loop $ desc (then lane/role). Missing/empty -> null (tile hidden). */
export function laneRoleRows(l: LeadLongTurns | undefined, squad: string | null): LaneRoleRow[] | null {
  const src = l?.byLaneRole;
  if (!Array.isArray(src) || src.length === 0) return null;
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
  const b = (x?: LongTurnBucket): LongTurnBucket => ({ turns: num(x?.turns), costUsd: num(x?.costUsd) });
  const map = new Map<string, LaneRoleRow>();
  for (const r of src) {
    if (!r || (squad && r.teamId !== squad)) continue;
    const key = `${r.lane}\u0000${r.role}`;
    const row = map.get(key) ?? { key, lane: r.lane, role: r.role, productive: b(), waiting: b(), loop: b(), other: b() };
    for (const k of ["productive", "waiting", "loop", "other"] as const) {
      const v = b(r[k]);
      row[k] = { turns: row[k].turns + v.turns, costUsd: row[k].costUsd + v.costUsd };
    }
    map.set(key, row);
  }
  return [...map.values()].sort((a, b2) => b2.loop.costUsd - a.loop.costUsd || a.lane.localeCompare(b2.lane) || a.role.localeCompare(b2.role));
}

/** usa-48: quota alert banner. Active alerts come from usage payload `quotaAlerts` (usa-47). */
export type QuotaAlert = {
  provider: string;
  window: string;
  usedPct: number;
  resetsAt: string | null;
  firedAt?: string;
  level?: string;
  status?: string;
  blocked?: boolean;
  capped?: boolean;
};
export type TripwireAlert = {
  key: string;
  kind: string;
  text: string;
  firedAt?: string;
  provider?: string;
  window?: string;
  resetsAt?: string | null;
  level?: string;
  status?: string;
  blocked?: boolean;
  capped?: boolean;
};
export type QuotaAlertLevel = "warning" | "stopped";
export const QUOTA_DISMISS_KEY = "vs.quotaAlert.dismissed";
export const PHONE_QUOTA_DISMISS_KEY = "vs.phoneQuotaAlert.dismissed";
export const PHONE_QUOTA_DISMISS_TTL_MS = 24 * 60 * 60_000;
export type PhoneQuotaDismissals = Record<string, number>;
export const quotaAlertKey = (a: Pick<QuotaAlert, "provider" | "window" | "resetsAt">): string => `${a.provider}|${a.window}|${a.resetsAt ?? ""}`;
const isStoppedToken = (v: unknown): boolean => {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  return s === "blocked" || s === "capped" || s === "stopped";
};
/** Level for phone UI/dismissal: `stopped` only when work hit a hard cap/block; everything else is a non-blocking `warning`. */
export function quotaAlertLevel(a: Pick<QuotaAlert, "usedPct" | "level" | "status" | "blocked" | "capped">): QuotaAlertLevel {
  if (a.blocked === true || a.capped === true || isStoppedToken(a.level) || isStoppedToken(a.status)) return "stopped";
  return a.usedPct >= 100 ? "stopped" : "warning";
}
export function tripwireAlertLevel(w: Pick<TripwireAlert, "kind" | "level" | "status" | "blocked" | "capped">): QuotaAlertLevel {
  if (w.blocked === true || w.capped === true || isStoppedToken(w.level) || isStoppedToken(w.status) || isStoppedToken(w.kind)) return "stopped";
  return "warning";
}
/** Phone dismiss key: provider/window/level only (no %, rate, or timestamp), so percentage updates don't bring a dismissed alert back, while warning -> stopped or a new provider does. */
export function phoneQuotaDismissKey(a: Pick<QuotaAlert, "provider" | "window" | "usedPct" | "level" | "status" | "blocked" | "capped">): string {
  return `${a.provider}|${a.window}|${quotaAlertLevel(a)}`;
}
/** Phone dismiss key for tripwires: burn keys drop resetsAt/numbers -> provider|window|level; wow keys drop week -> wow|metric|level. */
export function phoneTripwireDismissKey(w: TripwireAlert): string {
  const level = tripwireAlertLevel(w);
  if (typeof w.provider === "string" && w.provider && typeof w.window === "string" && w.window) {
    return `${w.provider}|${w.window}|${level}`;
  }
  const parts = w.key.split("|");
  if (w.kind === "burn" && parts.length >= 4 && parts[0] && parts[1]) {
    return `${parts[0]}|${parts[1]}|${level}`;
  }
  if (w.kind === "wow" && parts.length >= 3 && parts[0] === "wow" && parts[2]) {
    return `wow|${parts[2]}|${level}`;
  }
  const stable = w.key.replace(/\d+(?:\.\d+)?%?(?:\/hr)?/g, "").replace(/\s+/g, " ").trim();
  return `trip|${w.kind}|${stable}|${level}`;
}
/** Extract resetsAt from a tripwire alert or its `provider|window|resetsAt|burn` server key. */
export function tripwireResetsAt(w: Pick<TripwireAlert, "kind" | "key" | "resetsAt">): string | null {
  if (typeof w.resetsAt === "string" && w.resetsAt) return w.resetsAt;
  if (w.kind === "burn") {
    const parts = w.key.split("|");
    if (parts.length >= 4 && parts[2] && Number.isFinite(Date.parse(parts[2]))) return parts[2];
  }
  return null;
}
/** Phone dismissal expiry: until window reset when known & future, otherwise 24h. */
export function phoneDismissExpiry(resetsAt: string | null | undefined, now: number): number {
  const t = resetsAt ? Date.parse(resetsAt) : NaN;
  return Number.isFinite(t) && t > now ? t : now + PHONE_QUOTA_DISMISS_TTL_MS;
}
/** Drop expired or malformed phone dismissal entries. */
export function prunePhoneDismissed(map: unknown, now: number): PhoneQuotaDismissals {
  if (!map || typeof map !== "object" || Array.isArray(map)) return {};
  const out: PhoneQuotaDismissals = {};
  for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
    if (typeof k === "string" && typeof v === "number" && Number.isFinite(v) && v > now) out[k] = v;
  }
  return out;
}
/** Active alerts on the phone minus phone-dismissed (keyed on provider|window|level) minus expired/malformed. */
export function visiblePhoneQuotaAlerts(alerts: unknown, dismissed: PhoneQuotaDismissals, now: number): QuotaAlert[] {
  return visibleQuotaAlerts(alerts, [], now).filter((a) => {
    const exp = dismissed[phoneQuotaDismissKey(a)];
    return !(typeof exp === "number" && exp > now);
  });
}
/** Active tripwire alerts on the phone minus phone-dismissed minus expired/malformed. */
export function visiblePhoneTripwireAlerts(tripwires: unknown, dismissed: PhoneQuotaDismissals, now: number): TripwireAlert[] {
  if (!Array.isArray(tripwires)) return [];
  return tripwires.filter((w): w is TripwireAlert => {
    if (!w || typeof w.key !== "string" || typeof w.text !== "string") return false;
    const resetsAt = tripwireResetsAt(w);
    if (resetsAt) {
      const t = Date.parse(resetsAt);
      if (Number.isFinite(t) && t <= now) return false;
    }
    const exp = dismissed[phoneTripwireDismissKey(w)];
    return !(typeof exp === "number" && exp > now);
  });
}
/** Active alerts minus dismissed minus expired (resetsAt passed even if the payload is stale). Malformed rows are dropped. */
export function visibleQuotaAlerts(alerts: unknown, dismissed: readonly string[], now: number): QuotaAlert[] {
  if (!Array.isArray(alerts)) return [];
  const gone = new Set(dismissed);
  return alerts.filter((a): a is QuotaAlert => {
    if (!a || typeof a.provider !== "string" || typeof a.window !== "string" || typeof a.usedPct !== "number") return false;
    if (a.resetsAt != null) {
      const t = Date.parse(a.resetsAt);
      if (Number.isFinite(t) && t <= now) return false;
    }
    return !gone.has(quotaAlertKey(a));
  });
}
/** Dismissed keys for storage; drops keys whose resetsAt already passed so the list can't grow forever. */
export function pruneDismissed(keys: readonly string[], now: number): string[] {
  return keys.filter((k) => {
    const t = Date.parse(k.split("|")[2] ?? "");
    return !Number.isFinite(t) || t > now;
  });
}
export function quotaAlertText(a: QuotaAlert, now: number): string {
  const left = Math.max(0, Math.round(100 - a.usedPct));
  const label = `${providerLabel(a.provider)} ${a.window}`;
  const t = a.resetsAt ? Date.parse(a.resetsAt) : NaN;
  if (!Number.isFinite(t)) return `${label}: ${left}% left. Spend a reset now?`;
  const mins = Math.max(0, Math.floor((t - now) / 60_000));
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
  const rel = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return `${label}: ${left}% left. Resets in ${rel}. Spend a reset now?`;
}

/** usa-48: in-app "open Usage" request (banner button + ?focus=usage cold start). No page reload. */
export const OPEN_USAGE_EVENT = "vs:open-usage";
export const usageFocusRequested = (search: string): boolean => new URLSearchParams(search).get("focus") === "usage";
export function requestOpenUsage(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OPEN_USAGE_EVENT));
}

/** Search string with focus=usage removed (other params kept). */
export function stripUsageFocus(search: string): string {
  const p = new URLSearchParams(search);
  p.delete("focus");
  const q = p.toString();
  return q ? `?${q}` : "";
}
let coldUsage: boolean | null = null;
let scrollPending = false;
/** Cold start (?focus=usage): true once per page load, for every caller; strips the param from the URL so a reload doesn't re-trigger. */
export function takeColdUsageFocus(): boolean {
  if (coldUsage === null) {
    coldUsage = typeof location !== "undefined" && usageFocusRequested(location.search);
    if (coldUsage) {
      scrollPending = true;
      try { history.replaceState(history.state, "", `${location.pathname}${stripUsageFocus(location.search)}${location.hash}`); } catch { /* no history */ }
    }
  }
  return coldUsage;
}
/** The Usage dashboard calls this on mount: true once if a cold-start deep link wants it scrolled into view. */
export function takePendingUsageScroll(): boolean {
  const v = scrollPending;
  scrollPending = false;
  return v;
}
export function resetColdUsageForTest(): void { coldUsage = null; scrollPending = false; }

/** usa-46 plan completion score (server/providers-catalog.mjs buildPlanScores). score is null when fewer than minN plans are scored. */
export type PlanScoreRow = {
  squad?: string | null; lane?: string; started: number; done: number; open: number; stale: number;
  scored: number; scoredDone: number; score: number | null; insufficient: boolean; medianCycleMs: number | null;
  buddy: { handedOff: number; reachedDone: number; score: number | null };
};
export type PlanLeadRow = { lead: string; lane: string | null; started: number; done: number };
/** usa-51 per-plan drilldown row (server buildPlanScores plans[]). */
export type PlanRow = {
  path: string; team: string | null; lane: string | null; buddy: string | null; currentLead: string | null;
  startedAt: number; doneAt: number | null; status: "open" | "done" | "stale"; cycleMs: number | null;
};
export type PlanScores = { pooled: PlanScoreRow; byLane: PlanScoreRow[]; byLead: PlanLeadRow[]; bySquad?: PlanScoreRow[]; plans?: PlanRow[]; minN: number };

/** usa-51 burst cohort bucket (server buildBurstCohorts). Metrics are null while insufficient (units < minN). */
export type BurstBucket = {
  key: string; label: string; units: number; insufficient: boolean;
  firstTryPassRate: number | null; avgReviewRounds: number | null; fixAfterMergeRate: number | null; costPerUnit: number | null;
};
/** usa-59: cross-split row (stakes label or lane) x the same three burst buckets. */
export type BurstSplitRow = { key: string; units: number; buckets: BurstBucket[] };
export type BurstCohorts = { buckets: BurstBucket[]; unjoined: number; minN: number; byStakes?: BurstSplitRow[]; byLane?: BurstSplitRow[] };

/** Burst cell text: `n<5` for an insufficient bucket, `—` for a missing metric, else the formatted value. */
export function burstCellText(b: Pick<BurstBucket, "insufficient">, v: number | null | undefined, fmt: (n: number) => string, minN = 5): string {
  if (b.insufficient) return `n<${minN}`;
  return v === null || v === undefined ? "—" : fmt(v);
}

/** Plan status badge text. */
export function planStatusLabel(s: PlanRow["status"]): string {
  return s === "done" ? "done" : s === "stale" ? "stale (7d+)" : "open";
}

/** Short lead id for the plan table (last 6 chars). */
export function shortLead(id: string | null | undefined): string {
  return id ? id.slice(-6) : "—";
}

/** `73%`, or `n<5 plans` while fewer than minN plans are old enough to score. */
export function planScoreText(r: Pick<PlanScoreRow, "score" | "insufficient">, minN = 5): string {
  return r.insufficient || r.score === null || r.score === undefined ? `n<${minN} plans` : `${Math.round(r.score * 100)}%`;
}

/** Collapsed header for the Plans section. */
export function plansSummary(p: PlanScores | null | undefined): string {
  if (!p || !p.pooled.started) return "Plan completion · no plan-tagged handoffs yet";
  const r = p.pooled;
  return `Plan completion · ${planScoreText(r, p.minN)} · ${r.done}/${r.started} done · ${r.open} open${r.stale ? ` (${r.stale} stale)` : ""}`;
}

// ---- usa-64: quality yardstick beside routing savings (idea-929)

/** First-try review outcome of a merged unit, matching server/providers-catalog.mjs unitFirstTry.
 * Returns null when reviewSource is "none" (outcome unknown). */
export function unitFirstTry(u: Pick<MergedUnit, "reviewSource" | "firstReviewVerdict" | "reviewRounds"> | null | undefined): boolean | null {
  if (!u || u.reviewSource === "none") return null;
  if (u.firstReviewVerdict === "PASS" || u.firstReviewVerdict === "FAIL") return u.firstReviewVerdict === "PASS";
  return (u.reviewRounds ?? 0) <= 1;
}

export type QualitySummary = {
  totalUnits: number;
  knownReviewUnits: number;
  unknownReviewUnits: number;
  firstTryPassCount: number;
  firstTryPassRate: number | null;
  fixAfterMergeCount: number;
  fixAfterMergeRate: number | null;
};

/** Overall first-try PASS % (over known-review units) and fix-after-merge % (over ALL merged units). */
export function buildQualitySummary(units: readonly MergedUnit[] | null | undefined): QualitySummary {
  const list = Array.isArray(units) ? units : [];
  let knownReviewUnits = 0;
  let firstTryPassCount = 0;
  let fixAfterMergeCount = 0;
  for (const u of list) {
    // fix-after-merge does not depend on review: counted over ALL merged units (same denominator as server byProfile/cohorts).
    if (u?.fixAfterMerge) fixAfterMergeCount += 1;
    const ft = unitFirstTry(u);
    if (ft === null) continue;
    knownReviewUnits += 1;
    if (ft) firstTryPassCount += 1;
  }
  return {
    totalUnits: list.length,
    knownReviewUnits,
    unknownReviewUnits: list.length - knownReviewUnits,
    firstTryPassCount,
    firstTryPassRate: knownReviewUnits > 0 ? firstTryPassCount / knownReviewUnits : null,
    fixAfterMergeCount,
    fixAfterMergeRate: list.length > 0 ? fixAfterMergeCount / list.length : null,
  };
}

/** Minimum known-review units before a model's PASS % ranks normally (plan-score minN convention is 5; quality uses 10). */
export const QUALITY_MIN_N = 10;

export type ModelQualityRow = {
  model: string;
  lowN: boolean;
  units: number;
  firstTryPassCount: number;
  firstTryKnown: number;
  firstTryPassRate: number | null;
  fixRounds: number;
  fixRoundsPerUnit: number;
  fixAfterMergeCount: number;
  fixAfterMergeRate: number;
  costUnits: number;
  costUsd: number;
  costPerUnit: number | null;
};

/** Per-model quality rollup from merged.units (grouped by implementerModel || implementerProfile).
 * Excludes reviewSource="none" from PASS% (tracks firstTryKnown for n) and excludes implementerShared from $/unit.
 * Rows with firstTryKnown >= QUALITY_MIN_N sort first; then by first-try PASS % desc (nulls last), then $/unit asc (nulls last), then units desc, then model name. */
export function buildQualityByModel(units: readonly MergedUnit[] | null | undefined): ModelQualityRow[] {
  if (!Array.isArray(units) || units.length === 0) return [];
  const groups = new Map<string, {
    model: string; units: number; firstTryPassCount: number; firstTryKnown: number;
    fixRounds: number; fixAfterMergeCount: number; costUnits: number; costUsd: number;
  }>();
  for (const u of units) {
    if (!u) continue;
    const ft = unitFirstTry(u);
    // usa-68: a split unit credits each share's own model: units/first-try/fix by share, cost by that share's own spend
    const rawSh = u.implementerShares;
    const sh = rawSh && rawSh.length > 1 ? rawSh : null;
    const wsum = sh ? sh.reduce((n: number, x: NonNullable<MergedUnit["implementerShares"]>[number]) => n + (x.share ?? 0), 0) : 0;
    const parts = sh
      ? sh.map((x: NonNullable<MergedUnit["implementerShares"]>[number]) => ({ label: x.model || x.profile || u.implementerModel || u.implementerProfile, w: wsum > 0 ? (x.share ?? 0) / wsum : 1 / sh.length, cost: x.costUsd }))
      : [{ label: u.implementerModel || u.implementerProfile, w: 1, cost: u.costUsd }];
    for (const p of parts) {
      const label = String(p.label || "").trim().replace(/-(?:low|medium|high|xhigh|max)$/i, "");
      if (!label) continue;
      const model = label.toLowerCase();
      let g = groups.get(model);
      if (!g) {
        g = { model: label, units: 0, firstTryPassCount: 0, firstTryKnown: 0, fixRounds: 0, fixAfterMergeCount: 0, costUnits: 0, costUsd: 0 };
        groups.set(model, g);
      }
      g.units += p.w;
      if (ft !== null) {
        g.firstTryKnown += p.w;
        if (ft) g.firstTryPassCount += p.w;
      }
      if (typeof u.fixRounds === "number" && Number.isFinite(u.fixRounds) && u.fixRounds > 0) g.fixRounds += u.fixRounds * p.w;
      if (u.fixAfterMerge) g.fixAfterMergeCount += p.w;
      if (!u.implementerShared) {
        g.costUnits += p.w;
        if (typeof p.cost === "number" && Number.isFinite(p.cost) && p.cost > 0) g.costUsd += p.cost;
      }
    }
  }
  return [...groups.values()]
    .map((g): ModelQualityRow => ({
      model: g.model,
      lowN: g.firstTryKnown < QUALITY_MIN_N,
      units: g.units,
      firstTryPassCount: g.firstTryPassCount,
      firstTryKnown: g.firstTryKnown,
      firstTryPassRate: g.firstTryKnown > 0 ? g.firstTryPassCount / g.firstTryKnown : null,
      fixRounds: g.fixRounds,
      fixRoundsPerUnit: g.units > 0 ? g.fixRounds / g.units : 0,
      fixAfterMergeCount: g.fixAfterMergeCount,
      fixAfterMergeRate: g.units > 0 ? g.fixAfterMergeCount / g.units : 0,
      costUnits: g.costUnits,
      costUsd: g.costUsd,
      costPerUnit: g.costUnits > 0 ? g.costUsd / g.costUnits : null,
    }))
    .sort((a, b) => {
      if (a.lowN !== b.lowN) return a.lowN ? 1 : -1;
      if (a.firstTryPassRate !== b.firstTryPassRate) {
        if (a.firstTryPassRate === null) return 1;
        if (b.firstTryPassRate === null) return -1;
        if (b.firstTryPassRate !== a.firstTryPassRate) return b.firstTryPassRate - a.firstTryPassRate;
      }
      if (a.costPerUnit !== b.costPerUnit) {
        if (a.costPerUnit === null) return 1;
        if (b.costPerUnit === null) return -1;
        if (a.costPerUnit !== b.costPerUnit) return a.costPerUnit - b.costPerUnit;
      }
      return b.units - a.units || a.model.localeCompare(b.model);
    });
}

// usa-82: usage dashboard tabs. State lives in the URL (?usageTab=, ?usageProvider= for usa-83) and localStorage.
// ?usageTab= is its own key: ?tab= belongs to the App URL router (CommandPalette parseUrlState/serializeUrlState: the Overview sub-tab), which
// strips it. serializeUrlState keeps keys it does not own, so ?usageTab= survives App's URL sync.
export const USAGE_TABS = [
  { key: "overview", label: "Overview" },
  { key: "providers", label: "Providers" },
  { key: "routing", label: "Routing" },
  { key: "quality", label: "Quality" },
  { key: "cost", label: "Cost" },
  { key: "lanes", label: "Lanes" },
] as const;
export type UsageTab = (typeof USAGE_TABS)[number]["key"];
export const USAGE_TAB_KEY = "vs.usage.tab";
export const USAGE_TAB_PARAM = "usageTab";
export const DEFAULT_USAGE_TAB: UsageTab = "overview";

export const parseUsageTab = (v: string | null | undefined): UsageTab | null => USAGE_TABS.find((t) => t.key === v)?.key ?? null;
/** Tab from the URL query, else the stored one, else Overview. */
export function resolveUsageTab(search: string, stored: string | null): UsageTab {
  return parseUsageTab(new URLSearchParams(search).get(USAGE_TAB_PARAM)) ?? parseUsageTab(stored) ?? DEFAULT_USAGE_TAB;
}
/** URL for a tab: keeps every other param (?usage=1, ?usageProvider=); Overview drops ?usageTab= so the default URL stays clean. */
export function usageTabUrl(loc: { pathname: string; search: string; hash: string }, tab: UsageTab): string {
  const p = new URLSearchParams(loc.search);
  if (tab === DEFAULT_USAGE_TAB) p.delete(USAGE_TAB_PARAM); else p.set(USAGE_TAB_PARAM, tab);
  const q = p.toString();
  return `${loc.pathname}${q ? `?${q}` : ""}${loc.hash}`;
}
/** Arrow, Home and End roving focus for the tablist: returns the next tab, or null for other keys. */
export function nextUsageTab(cur: UsageTab, key: string): UsageTab | null {
  const i = USAGE_TABS.findIndex((t) => t.key === cur);
  const n = USAGE_TABS.length;
  if (key === "ArrowRight" || key === "ArrowDown") return USAGE_TABS[(i + 1) % n].key;
  if (key === "ArrowLeft" || key === "ArrowUp") return USAGE_TABS[(i + n - 1) % n].key;
  if (key === "Home") return USAGE_TABS[0].key;
  if (key === "End") return USAGE_TABS[n - 1].key;
  return null;
}

// usa-83: provider overview. Rows, labels and limit order come from getUsage().providers[]; nothing here names a provider.
/** Nearest-to-cap first (highest usedPct); pool rows (a model pool inside another provider's plan, id "a/b") after the provider's own. */
export function sortProviderLimits<T extends { provider: string; window: string; usedPct: number; pool?: string }>(limits: readonly T[]): T[] {
  const pool = (l: T) => Number(isPoolLimit(l));
  return [...limits].sort((a, b) => pool(a) - pool(b) || b.usedPct - a.usedPct || a.provider.localeCompare(b.provider) || a.window.localeCompare(b.window));
}
/** The provider's own limit closest to its cap (pool rows never count), or null when it has none. */
export function nearestLimit(r: Pick<ProviderRow, "limits">): ProviderLimit | null {
  const own = r.limits.filter((l) => !isPoolLimit(l));
  return own.length ? sortProviderLimits(own)[0] : null;
}
/** "38% left · 5h", or "no limit data yet" (never 0%) when the provider reports no limit rows. */
export function providerLimitText(r: Pick<ProviderRow, "limits">, now?: number): string {
  const n = nearestLimit(r);
  if (!n) return "no limit data yet";
  const base = `${100 - Math.round(Math.min(100, n.usedPct))}% left · ${n.window}`;
  return now !== undefined && boxLimitStale(n, now) ? `${base} · ${limitSampledText(n.checkedAt, now) || "age unknown"}` : base;
}
/** The status why-line, or "" when it only restates the limit already shown ("weekly window at 100%" next to "100% · weekly"). */
export function providerWhyText(r: Pick<ProviderRow, "status" | "statusDetail" | "limits">): string {
  const d = (r.statusDetail ?? "").trim();
  if (!d || r.status === "ok") return "";
  const n = nearestLimit(r);
  if (n && new RegExp(`^${n.window}\\s+window\\s+at\\s+${Math.round(n.usedPct)}%$`, "i").test(d)) return "";
  return d;
}
export const providerSpendText = (usd: number): string => (usd > 0 ? usdText(usd) : "$0");
/** Display recorded token volume alongside spend, including for unpriced runs. */
export function providerUsageText(usd: number, tokens: number | undefined, estimated = false): string {
  const spend = `${estimated && usd > 0 ? "~" : ""}${providerSpendText(usd)}`;
  return tokens !== undefined && Number.isFinite(tokens) ? `${spend} · ${tokText(tokens)} tok` : spend;
}
/** Live agents by role as "2 implement · 1 review", biggest first. */
export function providerRolesText(byRole: Record<string, number> | undefined): string {
  const e = Object.entries(byRole ?? {}).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return e.length ? e.map(([k, n]) => `${n} ${k}`).join(" · ") : "none live";
}
/** Roles a provider filled in the last 7d (routing.roleProvider7d), most runs first: "implement 120 · review 80". "none in 7d" when empty. */
export function providerRoles7dText(rp: readonly { role: string; provider: string; runs: number }[] | undefined, id: string): string {
  const m = new Map<string, number>();
  for (const g of rp ?? []) if (g.provider === id && g.runs > 0) m.set(g.role, (m.get(g.role) ?? 0) + g.runs);
  const e = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return e.length ? e.map(([k, n]) => `${k} ${n}`).join(" · ") : "none in 7d";
}
/** Chart recorded spend, falling back to token volume for a week without spend. */
export function spendSparkline(days: readonly ProviderDay[] | undefined) {
  if (!days?.length) return null;
  const showTokens = !days.some((d) => d.costUsd > 0) && days.some((d) => (d.tokens ?? 0) > 0);
  const value = (d: ProviderDay) => showTokens ? d.tokens ?? 0 : d.costUsd;
  const format = (n: number) => showTokens ? `${tokText(n)} tok` : providerSpendText(n);
  const peak = days.reduce((a, d) => value(d) > value(a) ? d : a, days[0]);
  const max = value(peak);
  const bars = days.map((d) => {
    const n = value(d);
    return { ...d, pct: max > 0 && n > 0 ? Math.max(6, Math.round(n / max * 100)) : 0 };
  });
  const total = days.reduce((a, d) => a + value(d), 0);
  const peakCaption = max > 0 ? `peak ${format(max)} (${peak.day.slice(5)})` : "";
  const caption = peakCaption ? `total ${format(total)} · ${peakCaption}` : "no spend in 7d";
  const metric = showTokens ? "Tokens" : "Spend";
  const readings = days.map((d) => `${d.day.slice(5)} ${format(value(d))}`).join(", ");
  const label = `${metric} per day, last ${days.length} days: ${readings}; total ${format(total)}`;
  return { bars, caption, peakCaption, label };
}
/** Provider rows in the order the server sent them (registry, then custom); capped first so a problem is never below the fold. */
export function sortProviders(rows: readonly ProviderRow[] | null | undefined): ProviderRow[] {
  const rank = (r: ProviderRow) => (r.status === "capped" ? 0 : r.status === "stale" ? 1 : r.status === "ok" ? 2 : 3);
  return (rows ?? []).map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r);
}

// usa-87: one box per provider. Pure model so the dashboard and tests share it; nothing here names a provider except the sub-account labels.
export type BoxStatus = "capped" | "near cap" | "stale" | "ok" | "no data" | "off" | "not installed";
export type BoxBar = {
  key: string; window: string; kind: "limit" | "credit" | "cap";
  /** 0..100, share of the window (or credit headroom) still available. */
  leftPct: number;
  /** "34% left" for a window, "$4.20 left" for a credit ("exhausted" at or below $0). */
  leftText: string;
  resetText: string; resetTitle?: string;
  creditReference?: string;
  /** For kind==="credit": true when balance check succeeded with balance <= 0. */
  creditDepleted?: boolean;
  /** For kind==="credit": true when balance check failed or balance is non-finite. */
  creditFailed?: boolean;
  stale: boolean; capped: boolean; etaText: string;
};
export const fillBarTone = (usedPct: number) => usedPct >= 90 ? "red" : usedPct >= 70 ? "amber" : "teal";
export const drainBarTone = (leftPct: number) => leftPct < 10 ? "red" : leftPct < 30 ? "gray" : "teal";

export function overviewMeter(bar: BoxBar) {
  if (bar.kind === "cap") return { mode: "drain", pct: 0, text: bar.leftText, tone: drainBarTone(0) } as const;
  if (bar.kind === "credit") {
    if (!bar.creditReference) return null;
    return { mode: "drain", pct: bar.leftPct, text: bar.leftText, tone: fillBarTone(100 - bar.leftPct) } as const;
  }
  if (bar.kind === "limit" && bar.window === "5h") {
    return { mode: "drain", pct: bar.leftPct, text: bar.leftText, tone: drainBarTone(bar.leftPct) } as const;
  }
  const pct = 100 - bar.leftPct;
  return { mode: "fill", pct, text: `${Math.round(pct)}% used`, tone: fillBarTone(pct) } as const;
}

/** `capReason` is set when the sub-account has its own cap (opencode-qwen / opencode-llama): that sub-line reads capped, the provider box does not. */
/** usa-93: `account` sub-rows (billing sub-accounts) carry their own status chip, why-line, spend text and "no limit data yet" note. */
export type BoxSub = {
  key: string; label: string; title?: string; bars: BoxBar[]; capReason?: string;
  account?: { status: BoxStatus; why: string; spendTodayText: string; spend7dText: string; planNote: string; noLimitText: string; noLimitTitle?: string; plan: boolean };
};
export type ProviderBox = {
  id: string; label: string; custom: boolean; status: BoxStatus; why: string;
  bars: BoxBar[]; subs: BoxSub[];
  /** Lowest "% left" across this box's own windows; Infinity when it has none (sorts after boxes with data). */
  minLeft: number;
  spendTodayText: string; spend7dText: string; agentsText: string; row: ProviderRow;
  /** usa-93 r1: the row's spend is real API spend only (a flat-plan sub-account's API-equivalent is left out); labelled "API spend". */
  apiSpendOnly?: boolean;
  statusScope?: string;
  /** usa-93 r1: a flat-plan sub-account at or near its cap, as a suffix next to the parent chip ("Go capped"). The chip itself keeps the usa-87 rule. */
  subNote?: { text: string; status: "capped" | "near cap"; title: string };
};
const creditLabel = (id: string) => {
  const key = id.toLowerCase();
  return `${registryLabel(key, true) ?? customProviders().get(key)?.label ?? id} credit`;
};
const WINDOW_ORDER: Record<string, number> = { "5h": 0, weekly: 1 };
const NEAR_CAP_PCT = 90;
const capDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short" });
const windowRank = (w: string) => WINDOW_ORDER[w] ?? 2;
const poolName = (l: Pick<ProviderLimit, "provider" | "pool">) => l.pool ?? (l.provider.includes("/") ? l.provider.split("/").slice(1).join("/") : l.provider);

/** Same rule as the server (providers-catalog buildProviderOverview): a reading is stale after 5h, except a long window with its reset still ahead, which stays valid for its own length. A missing or unparsable checkedAt is treated as stale (unknown age). */
const BOX_STALE_MS = 5 * 3600_000;
const WINDOW_MS: Record<string, number> = { "5h": 5 * 3600_000, weekly: 7 * 24 * 3600_000, monthly: 31 * 24 * 3600_000 }; // server QUOTA_WINDOW_MS
export function boxLimitStale(l: Pick<ProviderLimit, "window" | "checkedAt" | "resetsAt">, now: number): boolean {
  const c = l.checkedAt ? Date.parse(l.checkedAt) : NaN;
  if (!Number.isFinite(c)) return true;
  const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN;
  const winMs = WINDOW_MS[l.window] ?? 0;
  const held = Number.isFinite(reset) && reset > now && winMs > BOX_STALE_MS && reset - now <= winMs;
  return now - c > (held ? winMs : BOX_STALE_MS);
}

/** Window bar: "N% left", reset time in relative form (absolute time in the title). */
function limitBar(l: ProviderLimit, now: number): BoxBar {
  const used = Math.max(0, Math.min(100, l.usedPct));
  const reset = l.resetsAt ? Date.parse(l.resetsAt) : NaN;
  const eta = capEtaBeforeReset(l);
  let etaText = "";
  if (eta !== null) {
    const relative = eta >= now && eta - now < 24 * 3600_000;
    etaText = relative ? `hits cap ${relTime(eta, now)}` : `hits cap ~${capDay.format(eta)}`;
  }
  return {
    key: `${l.provider}|${l.window}`, window: l.window, kind: "limit",
    leftPct: 100 - used, leftText: `${100 - Math.round(used)}% left`,
    resetText: Number.isFinite(reset) ? `resets ${relTime(reset, now).replace(/h 0m(?= |$)/, "h")}` : "reset unknown",
    resetTitle: Number.isFinite(reset) ? etDateTime(reset) || undefined : undefined,
    stale: boxLimitStale(l, now), capped: used >= 100,
    etaText,
  };
}
/** Credit bar: balance vs the low-credit threshold, full at or above it. A balance has no reset; the text says when it was read. */
function creditBar(c: CreditRow, thresholdUsd: number, now: number): BoxBar {
  const ok = c.status === "ok" && typeof c.balance === "number" && Number.isFinite(c.balance);
  const bal = ok ? (c.balance as number) : 0;
  const capped = Boolean(c.capped);
  const depleted = ok && bal <= 0;
  const hasMeter = ok && thresholdUsd > 0;
  const low = ok && bal < thresholdUsd;
  return {
    key: `credit|${c.provider}`, window: "credit", kind: "credit",
    leftPct: hasMeter ? Math.max(0, Math.min(100, (bal / thresholdUsd) * 100)) : ok && bal > 0 ? 100 : 0,
    leftText: !ok ? "balance check failed" : depleted ? "exhausted" : `${formatCreditBalance(bal, c.currency)} left`,
    resetText: capped ? (depleted ? `balance ${formatCreditBalance(bal, c.currency)} · alerts paused` : "capped · alerts paused") : low ? `below ${formatCreditThreshold(thresholdUsd, c.currency)} line` : "no reset",
    creditReference: hasMeter ? formatCreditThreshold(thresholdUsd, c.currency) : undefined,
    ...(depleted ? { creditDepleted: true } : {}),
    ...(!ok ? { creditFailed: true } : {}),
    stale: boxLimitStale({ window: "credit", checkedAt: c.checkedAt }, now), capped, etaText: "",
  };
}
/** The chip status, worst first: capped > near cap (>=90% used, or ETA-to-cap before the reset) > stale > ok; off / not installed pass through. Pool and credit sub-accounts never count (server rule). */
/** A provider with no limit rows, credits or sub-account caps at all reads "no data" (not "ok"): nothing backs the claim. */
export function boxStatus(r: Pick<ProviderRow, "status" | "limits"> & Partial<Pick<ProviderRow, "credits" | "subCaps">>, now: number): BoxStatus {
  if (r.status === "off" || r.status === "not installed") return r.status;
  const own = r.limits.filter((l) => !isPoolLimit(l));
  // usa-95 r1: a stale 100% window may have reset long ago; only a fresh reading (or the server) caps the box
  if (r.status === "capped" || own.some((l) => !boxLimitStale(l, now) && l.usedPct >= 100)) return "capped";
  // usa-95: a stale window says nothing about now (it may have reset long ago), so it never promotes to near cap
  if (own.some((l) => !boxLimitStale(l, now) && (l.usedPct >= NEAR_CAP_PCT || limitBar(l, now).etaText !== ""))) return "near cap";
  if (r.status === "stale") return "stale";
  const hasData = r.limits.length > 0 || (r.credits ?? []).some((c) => c.status !== "no-key") || (r.subCaps ?? []).length > 0;
  return hasData ? "ok" : "no data";
}
/** Why a billing sub-account has no limit bars: [short visible reason, full hover reason]. */
const ACCOUNT_LIMIT_WHY: Record<string, [string, string]> = {
  unknown: ["unknown", "usage has not been confirmed"],
  stale: ["stale", "usage reading expired"],
  "no-binary": ["CLI missing", "usage CLI not installed"],
  "not-logged-in": ["sign in", "CLI login required"],
  "not-found": ["endpoint 404", "usage endpoint returned 404"],
  "bad-shape": ["bad response", "usage endpoint returned an unexpected shape"],
  "http-error": ["endpoint error", "usage endpoint returned an error"],
  timeout: ["timed out", "usage endpoint timed out"],
  error: ["call failed", "usage endpoint call failed"],
};
/** Short sub-account names for the parent chip suffix ("Go capped"). */
function shortAccountLabel(key: string, label: string): string {
  const pool = routePool(key);
  const prefix = pool?.runner ? `${registryLabel(pool.runner)} ` : "";
  return prefix && label.startsWith(prefix) ? label.slice(prefix.length) : label;
}
/** usa-93: one billing sub-account -> an `account` sub-row (own chip, bars, spend). A plan account's spend is API-equivalent. */
export function accountSub(sa: ProviderSubAccount, now: number, thresholdUsd = 10): BoxSub {
  const limits = [...(sa.limits ?? [])].sort((a, b) => windowRank(a.window) - windowRank(b.window));
  const bars = [
    ...limits.map((l) => limitBar(l, now)),
    ...(sa.credits ?? []).filter((c) => c.status !== "no-key").map((c) => creditBar(c, thresholdUsd, now)),
  ];
  const near = limits.some((l) => !boxLimitStale(l, now) && (l.usedPct >= NEAR_CAP_PCT || limitBar(l, now).etaText !== ""));
  // r1 m1: every reading old -> "stale", like a provider row (same order as boxStatus: capped > near cap > stale > ok)
  const stale = bars.length > 0 && bars.every((b) => b.stale);
  const status: BoxStatus = sa.status === "capped" ? "capped" : near ? "near cap" : stale ? "stale" : sa.status === "no data" && bars.length === 0 ? "no data" : "ok";
  const plan = sa.billing === "plan";
  const why = sa.status === "capped" ? (sa.statusDetail || "capped") : "";
  const label = sa.label || poolLabel(sa.id) || registryLabel(sa.id, true) || sa.id;
  const [noLimitShort, noLimitWhy] = limits.length ? ["", ""]
    : sa.limitStatus === "no-key" ? ["no key", `no stored ${label} auth`]
    : ACCOUNT_LIMIT_WHY[sa.limitStatus ?? ""] ?? (sa.limitStatus ? ["", ""] : plan ? ["not polled yet", "not polled yet"] : ["", ""]);
  return {
    key: `account|${sa.id}`, label,
    title: `Runs whose model id starts with ${sa.prefix} are billed here (the route prefix decides, not the model name).`,
    bars,
    account: {
      status, why,
      spendTodayText: providerUsageText(sa.spendTodayUsd, sa.tokensToday, plan), spend7dText: providerUsageText(sa.spend7dUsd, sa.tokens7d, plan),
      // r1: the $ is shown once, in the spend column; this line only says what kind of $ it is
      planNote: plan ? "plan · API-equivalent" : "",
      // r1 m3: the reason is visible (phones have no hover); the tooltip keeps the long form
      noLimitText: plan && !limits.length ? (noLimitShort ? `no limit data yet · ${noLimitShort}` : "no limit data yet") : "",
      noLimitTitle: noLimitWhy ? `No limit data yet: ${noLimitWhy}. Spend only.` : undefined,
      plan,
    },
  };
}

/** usa-95: credit wording for the detail ("$12.34 left", "exhausted · balance -$0.06 · alerts paused") for every credit bar of a provider's subs (a plain `credit|` sub, or a billing account's credit such as `account|deepseek`). */
export function boxCreditLines(subs: readonly BoxSub[]): { key: string; label: string; text: string }[] {
  return subs.flatMap((s) => s.bars.filter((b) => b.kind === "credit").map((b) => ({ key: `${s.key}|${b.key}`, label: s.label, text: b.capped ? `${b.leftText} · ${b.resetText}` : b.leftText })));
}
/** usa-95: capped sub-account lines: pool / credit caps (capReason) and capped billing accounts (account.status), as Overview's "Go capped". */
export function boxSubCapLines(subs: readonly BoxSub[]): { key: string; text: string }[] {
  return subs.flatMap((s) => s.capReason ? [{ key: s.key, text: `${s.label} · capped: ${s.capReason}` }]
    : s.account?.status === "capped" ? [{ key: s.key, text: `${s.label} · capped: ${s.account.why || "capped"}` }] : []);
}

/** Plan statuses alongside the provider's status. Capped plans already have a reason in boxSubCapLines. */
export function boxPlanStatusLines(subs: readonly BoxSub[]): { key: string; text: string }[] {
  return subs.flatMap((s) => s.account?.plan && s.account.status !== "capped"
    ? [{ key: s.key, text: `${s.label} · ${s.account.status}` }] : []);
}

const BOX_RANK: Record<BoxStatus, number> = { capped: 0, "near cap": 1, stale: 2, ok: 3, "no data": 4, off: 5, "not installed": 6 };

/** One box per provider row. Sorted by status (off / not installed last), then the lowest "% left", then registry order. */
export function providerBoxes(rows: readonly ProviderRow[] | null | undefined, now: number, thresholdUsd = 10): ProviderBox[] {
  const boxes = (rows ?? []).map((r, i) => {
    const own = sortProviderLimits(r.limits.filter((l) => !isPoolLimit(l))).sort((a, b) => windowRank(a.window) - windowRank(b.window));
    const bars = own.map((l) => limitBar(l, now));
    const subs: BoxSub[] = [];
    // usa-93: billing sub-accounts first; their limits, credits and pool caps are shown on their own sub-row only.
    const accounts = r.subAccounts ?? [];
    const claimedPools = new Set(accounts.map((a) => a.id));
    const claimedCredits = new Set(accounts.flatMap((a) => (a.credits ?? []).map((c) => String(c.provider).toLowerCase())));
    for (const a of accounts) subs.push(accountSub(a, now, thresholdUsd));
    const pools = new Map<string, ProviderLimit[]>();
    for (const l of r.limits.filter(isPoolLimit)) { const k = poolName(l); if (claimedPools.has(k)) continue; pools.set(k, [...(pools.get(k) ?? []), l]); }
    for (const [k, ls] of pools) {
      const key = ls.find((l) => routePool(l.provider))?.provider ?? k;
      subs.push({ key: `pool|${k}`, label: poolLabel(key) ?? k, title: poolTitle(key), bars: ls.sort((a, b) => windowRank(a.window) - windowRank(b.window)).map((l) => limitBar(l, now)) });
    }
    for (const c of (r.credits ?? []).filter((x) => x.status !== "no-key" && !claimedCredits.has(String(x.provider).toLowerCase()))) {
      subs.push({ key: `credit|${c.provider}`, label: creditLabel(c.provider), bars: [creditBar(c, thresholdUsd, now)] });
    }
    // pool caps (opencode-qwen / opencode-llama): only the matching sub-line reads capped; never the provider box
    for (const sc of r.subCaps ?? []) {
      if (claimedPools.has(sc.id)) continue; // usa-93: a billing sub-account's own cap is its chip, not an extra line
      const have = subs.find((x) => x.key === `pool|${sc.sub}` || x.key === `credit|${sc.sub}`);
      if (have) have.capReason = sc.reason;
      else subs.push({ key: `cap|${sc.id}`, label: poolLabel(sc.id) ?? registryLabel(sc.sub, true) ?? sc.sub, bars: [], capReason: sc.reason });
    }
    const status = boxStatus(r, now);
    const capCredit = (r.credits ?? []).find((c) => c.capped && typeof c.balance === "number" && Number.isFinite(c.balance));
    // the server's why-line, unless it only restates a bar already in the box ("weekly window at 100%" next to "0% left"); near cap needs none.
    // A capped credit is stated once, on its sub-line; the why-line only names it ("DeepSeek credit exhausted").
    const why = status === "near cap" || status === "ok" || status === "no data" ? ""
      : status === "capped" && capCredit ? `${creditLabel(capCredit.provider)} ${(capCredit.balance as number) <= 0 ? "exhausted" : "capped"}`
      : providerWhyText(r);
    // r1 (owner lean): a capped / near-cap flat-plan account keeps the parent chip (usa-87 rule) and sort, but is named next to it
    const hot = subs.filter((x) => x.account?.plan && (x.account.status === "capped" || x.account.status === "near cap"));
    const worst = hot.find((x) => x.account!.status === "capped") ?? hot[0];
    const subNote = worst ? {
      text: hot.map((x) => `${shortAccountLabel(x.key.slice("account|".length), x.label)} ${x.account!.status === "capped" ? "capped" : "near cap"}`).join(" · "),
      status: worst.account!.status as "capped" | "near cap",
      title: hot.map((x) => `${x.label} ${x.account!.status}${x.account!.why ? `: ${x.account!.why}` : ""}`).join("; ") + `. Only runs billed to ${hot.length > 1 ? "those accounts" : "that account"} are affected.`,
    } : undefined;
    const directCap = status === "capped" && accounts.find((a) => a.billing === "api" && a.status === "capped");
    const box: ProviderBox = {
      id: r.id, label: r.label || providerLabel(r.id), custom: Boolean(r.custom), status, why, bars, subs,
      minLeft: bars.length ? Math.min(...bars.map((b) => b.leftPct)) : Infinity,
      spendTodayText: providerUsageText(r.spendTodayUsd, r.tokensToday), spend7dText: providerUsageText(r.spend7dUsd, r.tokens7d), agentsText: providerRolesText(r.agents?.byRole), row: r,
      ...(accounts.some((a) => a.billing === "plan") ? { apiSpendOnly: true } : {}),
      ...(subNote ? { subNote } : {}),
      ...(directCap ? { statusScope: directCap.label } : {}),
    };
    return { box, i };
  });
  return boxes.sort((a, b) => BOX_RANK[a.box.status] - BOX_RANK[b.box.status] || a.box.minLeft - b.box.minLeft || a.i - b.i).map((x) => x.box);
}

// usa-83: selected provider. Own URL key (?provider= would collide with the App router like ?tab= did for usa-82) + localStorage.
export const USAGE_PROVIDER_PARAM = "usageProvider";
export const USAGE_PROVIDER_KEY = "vs.usage.provider";
const cleanProvider = (v: string | null | undefined): string | null => (v && /^[A-Za-z0-9._\-\/]{1,64}$/.test(v) ? v : null);
/** Provider from the URL query, else the stored one, else none (no row selected). */
export function resolveUsageProvider(search: string, stored: string | null): string | null {
  return cleanProvider(new URLSearchParams(search).get(USAGE_PROVIDER_PARAM)) ?? cleanProvider(stored);
}
/** URL with the provider set (or removed for null); every other param is kept. */
export function usageProviderUrl(loc: { pathname: string; search: string; hash: string }, id: string | null): string {
  const p = new URLSearchParams(loc.search);
  if (id) p.set(USAGE_PROVIDER_PARAM, id); else p.delete(USAGE_PROVIDER_PARAM);
  const q = p.toString();
  return `${loc.pathname}${q ? `?${q}` : ""}${loc.hash}`;
}
/** Models a provider ran (from byProfile, most runs first). Matches by provider id or family so a custom provider needs no mapping. */
export function providerModels(profiles: readonly Pick<ProfileRow, "provider" | "model" | "runs">[] | undefined, r: Pick<ProviderRow, "id" | "family">, allIds?: readonly string[]): { model: string; runs: number }[] {
  const m = new Map<string, number>();
  // family only matches when it is not itself a provider id (a custom provider with family=claude must not list Claude's models)
  const famOk = !!r.family && r.family !== r.id && !(allIds ?? []).includes(r.family);
  for (const p of profiles ?? []) if (p.provider === r.id || (famOk && p.provider === r.family)) { const k = p.model ?? "unknown"; m.set(k, (m.get(k) ?? 0) + p.runs); }
  return [...m].map(([model, runs]) => ({ model, runs })).sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model));
}

// ---- usa-84: Routing tab models ----
const ROUTING_LOG_OPEN = 20;
/** Role x provider grid (7d). Columns are whatever providers appear in the data, most runs first; rows are roles, busiest first. */
export function roleProviderGrid(rp: readonly RoleProviderRow[] | undefined): { providers: string[]; rows: { role: string; total: number; cells: Record<string, RoleProviderRow> }[]; totalRuns: number } | null {
  const live = (rp ?? []).filter((g) => g.runs > 0);
  if (!live.length) return null;
  const pt = new Map<string, number>();
  const rt = new Map<string, { total: number; cells: Record<string, RoleProviderRow> }>();
  for (const g of live) {
    pt.set(g.provider, (pt.get(g.provider) ?? 0) + g.runs);
    const r = rt.get(g.role) ?? { total: 0, cells: {} };
    r.total += g.runs;
    const c = r.cells[g.provider];
    r.cells[g.provider] = c ? { ...c, runs: c.runs + g.runs, costUsd: c.costUsd + g.costUsd, turns: c.turns + g.turns } : { ...g };
    rt.set(g.role, r);
  }
  return {
    providers: [...pt].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map((x) => x[0]),
    rows: [...rt].map(([role, v]) => ({ role, ...v })).sort((a, b) => b.total - a.total || a.role.localeCompare(b.role)),
    totalRuns: live.reduce((s, g) => s + g.runs, 0),
  };
}
/** Secondary line for a grid cell: "$1.20 · 5 turns". */
export function gridCellDetail(c: Pick<RoleProviderRow, "costUsd" | "turns">): string {
  return `${providerSpendText(c.costUsd)} · ${c.turns} turn${c.turns === 1 ? "" : "s"}`;
}
export const FAILOVER_WHY_LABEL: Record<string, string> = { failover: "failover", soft: "soft (near cap)", "all-capped": "all capped" };
/** Failover log, newest first; `open` rows shown, the rest behind a toggle. */
export function failoverLogRows(fo: readonly FailoverRow[] | undefined, expanded: boolean, open = ROUTING_LOG_OPEN): { rows: FailoverRow[]; hidden: number } {
  const all = [...(fo ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { rows: expanded ? all : all.slice(0, open), hidden: expanded ? 0 : Math.max(0, all.length - open) };
}
/** "claude → antigravity-cli"; all-capped has no move, so it reads "ran on X (capped)". */
export function failoverMoveText(f: Pick<FailoverRow, "from" | "to" | "why">, label: (id: string) => string = (x) => x): string {
  if (f.why === "all-capped") return `ran on ${label(f.to)} (capped)`;
  return `${f.from ? label(f.from) : "unknown"} → ${label(f.to)}`;
}
/** Writer family x reviewer family. Same-family cells are flagged self-review. Null when there are no reviewed units. */
export function reviewMatrixModel(m: ReviewMatrix | undefined): { writers: string[]; reviewers: string[]; cell: (w: string, r: string) => number; total: number; self: number; selfPct: number | null; unknownReviewer: number } | null {
  const entries = Object.entries(m ?? {}).flatMap(([w, row]) => Object.entries(row ?? {}).filter(([, n]) => n > 0).map(([r, n]) => [w, r, n] as const));
  if (!entries.length) return null;
  // one order for both axes (family volume as writer + reviewer), so same-family cells sit on the diagonal
  const vol = new Map<string, number>();
  for (const e of entries) { vol.set(e[0], (vol.get(e[0]) ?? 0) + e[2]); vol.set(e[1], (vol.get(e[1]) ?? 0) + e[2]); }
  const order = [...vol].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map((x) => x[0]);
  const total = entries.reduce((s, e) => s + e[2], 0);
  const self = entries.filter((e) => e[0] === e[1] && e[0] !== "unknown").reduce((s, e) => s + e[2], 0);
  // usa-95: the self-review share is over known pairs only (neither side "unknown"); none known -> no %
  const known = entries.filter((e) => e[0] !== "unknown" && e[1] !== "unknown").reduce((s, e) => s + e[2], 0);
  return { writers: order.filter((f) => entries.some((e) => e[0] === f)), reviewers: order.filter((f) => entries.some((e) => e[1] === f)), cell: (w, r) => m?.[w]?.[r] ?? 0, total, self, selfPct: known ? self / known : null, unknownReviewer: entries.filter((e) => e[1] === "unknown").reduce((s, e) => s + e[2], 0) };
}

// Older review matrices stored workflow arms in place of family keys.
const workflowFamilyLabels = new Map<string, string>();
for (const row of modelRows()) {
  if (PROVIDERS[row.provider]?.family !== row.family || row.pool !== row.provider) continue;
  const label = registryLabel(row.family, true);
  if (label) workflowFamilyLabels.set(deriveWfArm({ provider: row.provider, model: row.id }), label);
}

/** Review-matrix family key -> label. Keys are workflow families (providerFamily), not provider ids. */
export function familyLabel(key: string, providers?: readonly { id: string; label?: string }[]): string {
  const k = String(key ?? "").trim();
  const id = k.toLowerCase();
  if (id === "unknown") return "Unknown";
  return registryLabel(id, true) ?? providers?.find(p => p.id === id)?.label
    ?? customProviders().get(id)?.label ?? workflowFamilyLabels.get(id) ?? k;
}
/** Failover header: "Showing N of TOTAL (7d) · K all capped" (never presents the list length as the total or as "newest N"). */
export function failoverHeaderText(listLen: number, totals: FailoverTotals | undefined, shown: number = listLen): string {
  const total = totals?.total7d ?? listLen;
  const capped = totals?.byWhy?.["all-capped"] ?? 0;
  // usa-86 r3 m1: collapsed, say what is on screen ("20 of 418 shown"); the loaded list size follows when it differs
  const head = shown < listLen ? `Showing ${shown} of ${total} (7d)${listLen < total ? ` · ${listLen} in this list` : ""}` : `Showing ${listLen} of ${total} (7d)`;
  return `${head}${capped ? ` · ${capped} all capped` : ""}`;
}
/** usa-86 r3 m3: the server keeps each kind (failover / soft / all-capped) as its own capped bucket, so in the merged newest-first
 * log a kind can simply stop at its oldest kept row. Returns, per such truncated kind, the index of the first row older than that
 * cut and how many of the kind are not in the list, so the UI can mark the seam. */
export function failoverSeams(rows: readonly FailoverRow[], totals: FailoverTotals | undefined): { index: number; why: string; missing: number }[] {
  const out: { index: number; why: string; missing: number }[] = [];
  for (const why of ["failover", "soft", "all-capped"]) {
    const total = totals?.byWhy?.[why] ?? 0;
    const mine = rows.filter((r) => r.why === why);
    const missing = total - mine.length;
    if (missing <= 0 || !mine.length) continue;
    const oldest = Math.min(...mine.map((r) => Date.parse(r.at)));
    const index = rows.findIndex((r) => Date.parse(r.at) < oldest);
    if (index > 0) out.push({ index, why, missing });
  }
  return out.sort((a, b) => a.index - b.index);
}
/** One-line move summary: "Antigravity → Claude 2467 · Claude → Antigravity 5 · ran capped on X 18". */
export function failoverSummaryText(totals: FailoverTotals | undefined, label: (id: string) => string = (x) => x, max = 4): string {
  const mv = totals?.byMove ?? [];
  const parts = mv.slice(0, max).map((m) => `${failoverMoveText(m, label)} ${m.n}${m.why === "soft" ? " (soft)" : ""}`);
  return parts.join(" · ") + (mv.length > max ? ` · +${mv.length - max} more` : "");
}
/** One-line route-shadow summary, "" when none: "route shadow: 3 in 7d · Implement provider:codex!=claude". */
export function shadowSummaryText(s: ShadowMismatch | undefined): string {
  if (!s || s.count7d <= 0) return "";
  const last = s.recent[0];
  return `route shadow: ${s.count7d} in 7d` + (last ? ` · ${last.profile} ${last.shadow}` : "");
}
/** Storms newest first, and how many ended inside the last `days` days. */
export function stormsRecent(storms: readonly SpawnStorm[], now: number, days = 7): { sorted: SpawnStorm[]; recent: number; older: number } {
  const sorted = [...storms].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
  const cut = now - days * 86400_000;
  const recent = sorted.filter((s) => Date.parse(s.lastAt) >= cut).length;
  return { sorted, recent, older: sorted.length - recent };
}

/** Squad-scoped cache/error state for useUsage so switching squads never carries another squad's spend or errors. */
export type ScopedUsageState = { squad: string | null; data: UsageData | null; error: string | null };

export function readScopedUsage(state: ScopedUsageState, squad: string | null): { data: UsageData | null; error: string | null } {
  return state.squad === squad ? { data: state.data, error: state.error } : { data: null, error: null };
}

export function usageStateOnSuccess(squad: string | null, data: UsageData): ScopedUsageState {
  return { squad, data, error: null };
}

export function usageStateOnError(prev: ScopedUsageState, squad: string | null, error: string): ScopedUsageState {
  return { squad, data: prev.squad === squad ? prev.data : null, error };
}

export function usageStateOnReview(prev: ScopedUsageState, squad: string | null, review: UsageReview | null | undefined): ScopedUsageState {
  return prev.squad === squad && prev.data ? { ...prev, data: withUsageReview(prev.data, review) } : prev;
}
