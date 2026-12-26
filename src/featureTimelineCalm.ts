// Calm Timeline rules (pure, zero React). Keeps the default Timeline screen quiet on messy days:
//   - Only named features (or owner decisions) get rows; unmatched work sits behind a count in the top strip.
//   - Job ids and slugs never appear as feature rows.
//   - An owner decision always shows, even without a feature name, titled with the decision itself.
//   - At most CALM_MAX_ROWS (5) features on the first screen, waiting first, then moving.
//   - A feature with both moving and frozen pieces stays in moving, reporting its frozen piece count.
//   - A one-piece feature renders its name and a state word (no full-width bar, no "0 of 1 built").
import { ownerText } from "./featureTimelineLogic.ts";
import { plainOwnerReason, type FeatureTimelineTiming, type TimelineGap } from "./featureTimelineTiming.ts";
import { groupStatusLine, type FeatureGroup, type FeatureGroupCategory, type FeatureGroups, type FeatureGroupsExtra, type FeaturePiece, type PieceState } from "./featureGroups.ts";
import { barPieces, plural } from "./featureGanttOrder.ts";
import { isClosedWork } from "./shellV2Logic.ts";

export const CALM_MAX_ROWS = 5;

export type CalmFilter = FeatureGroupCategory | "unmatched" | "live";

export type CalmRowMeta = {
  askText?: string | null;
  reason?: string | null;
  /** Earliest recorded timestamp (epoch ms) when a waiting row began waiting; null/undefined when unknown. */
  waitingSince?: number | null;
};

export type CalmGroup = FeatureGroup & {
  calmCategory: FeatureGroupCategory;
  frozenCount: number;
  named: boolean;
  isDecision: boolean;
  singlePiece: boolean;
  displayTitle: string;
  waitingSince: number | null;
};

export type CalmTimeline = {
  /** Named features plus any owner decisions (whether named or not), ordered waiting -> moving -> frozen -> builtNotLive -> planned. */
  features: CalmGroup[];
  /** Stopped/stalled jobs with no named feature (counted in `counts.frozen` and opened by the frozen filter). */
  frozenUnmatched: CalmGroup[];
  /** Non-frozen work with no named feature (or a job id / slug) that is not waiting on the owner. */
  unmatched: CalmGroup[];
  /** Live features, kept reachable from the top strip instead of a fold line. */
  live: CalmGroup[];
  /** Counts for the 5 top strip buckets. `frozen` includes `frozenUnmatched` so KPI, opened list, and finding agree. */
  counts: { moving: number; frozen: number; waiting: number; builtNotLive: number; planned: number };
  /** Total pieces across named features + decisions. */
  pieceTotal: number;
  /** Count of named (non-decision-only) features for header text. */
  namedCount: number;
};

const GENERIC_TITLES = new Set(["unnamed work", "queued work", "question for you", "needs you", "no reason recorded"]);

/** True when a title reads like a job id, ticket number, branch slug, or agent name rather than a product feature. */
export function isJobSlug(raw: string): boolean {
  const t = raw.trim();
  if (!t) return true;
  if (GENERIC_TITLES.has(t.toLowerCase())) return true;
  // Opaque agent/unit/record prefixes ("rn-123", "work-42", "hub-walk-fixes", "prop-abc").
  if (/^(?:rn|work|wrk|wk|run|agent|promise|proposal|unit|idea|prop|bug|fix|task|chore|feat|hub|desk|ui|art|mod|stu|vs)[-_:/]/i.test(t)) return true;
  // Slug prefix followed by colon ("wave-bind-epoch: redesign...").
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+:/i.test(t)) return true;
  // Single-token kebab/snake/dot/slash slug ("clean-chat-column", "foo_bar", "a/b").
  if (!/\s/.test(t) && (/[_-]/.test(t) || /[\\/]/.test(t) || /^[A-Za-z]+\d+$/.test(t) || /^[0-9a-f]{7,40}$/i.test(t))) return true;
  // Starts with a ticket/issue number ("3109 lead guard", "56 default", "#123 fix").
  if (/^#?\d{2,}\b/.test(t)) return true;
  // Short ticket/queue code in a 1-2 word job title ("Quiet q1", "Step 2", "Item p3").
  const words = t.split(/\s+/);
  if (words.length <= 2 && /\b[qrlps]\d+\b/i.test(t)) return true;
  // Mostly lowercase abbreviated label with a bare trailing digit ("foo 2", "check 1").
  if (words.length === 2 && /^\d+$/.test(words[1])) return true;
  return false;
}

const isGenericDecisionText = (raw: string): boolean => {
  const t = raw.trim().toLowerCase();
  return !t || GENERIC_TITLES.has(t) || t === "waiting on you" || t === "on hold" || t === "blocked";
};

function clipDecision(raw: string, max = 80): string {
  const cleaned = ownerText(raw).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const capped = cleaned.length > max
    ? `${cleaned.slice(0, max - 1).replace(/\s+\S*$/, "").replace(/[\s,;:.\-–—]+$/, "") || cleaned.slice(0, max - 1).trimEnd()}…`
    : cleaned;
  return capped.charAt(0).toUpperCase() + capped.slice(1);
}

/** Calm category: moving beats frozen so a feature with both moving and frozen pieces stays in moving. */
export function calmCategory(group: Pick<FeatureGroup, "pieces">): FeatureGroupCategory {
  const has = (...s: PieceState[]) => group.pieces.some(p => s.includes(p.state));
  if (has("waiting")) return "waiting";
  if (has("building", "checking")) return "moving";
  if (has("frozen", "neverStarted")) return "frozen";
  return group.pieces.length > 0 && group.pieces.every(p => p.state === "built" || p.state === "live") ? "builtNotLive" : "planned";
}

export function frozenPieceCount(group: Pick<FeatureGroup, "pieces">): number {
  return group.pieces.filter(p => p.state === "frozen" || p.state === "neverStarted").length;
}

export function isNamedFeatureGroup(group: Pick<FeatureGroup, "groupedBy" | "title">): boolean {
  return (group.groupedBy === "promise" || group.groupedBy === "feature") && !isJobSlug(group.title);
}

/** Title for an owner decision that has no feature name: the decision itself. */
export function decisionTitleOf(group: FeatureGroup, rowMeta?: (key: string | null) => CalmRowMeta | undefined): string {
  const waitingPieces = group.pieces.filter(p => p.state === "waiting");
  for (const p of waitingPieces) {
    for (const item of p.actionableItems) {
      const text = clipDecision(item.text);
      if (text && !isGenericDecisionText(text)) return text;
    }
    const meta = rowMeta?.(p.rowKey);
    const ask = clipDecision(meta?.askText ?? "");
    if (ask && !isGenericDecisionText(ask)) return ask;
    const reason = clipDecision(meta?.reason ?? "");
    if (reason && !isGenericDecisionText(reason)) return reason;
  }
  const fallback = clipDecision(group.title);
  return fallback && !isGenericDecisionText(fallback) ? fallback : "Decision waiting on you";
}

function waitingSinceOf(group: FeatureGroup, rowMeta?: (key: string | null) => CalmRowMeta | undefined): number | null {
  const times: number[] = [];
  for (const p of group.pieces) {
    if (p.state !== "waiting") continue;
    const t = rowMeta?.(p.rowKey)?.waitingSince;
    if (typeof t === "number" && Number.isFinite(t) && t > 0) times.push(t);
  }
  return times.length ? Math.min(...times) : null;
}

function toCalmGroup(group: FeatureGroup, rowMeta?: (key: string | null) => CalmRowMeta | undefined): CalmGroup {
  const isDecision = group.pieces.some(p => p.state === "waiting");
  const named = isNamedFeatureGroup(group);
  const category = calmCategory(group);
  return {
    ...group,
    calmCategory: category,
    frozenCount: frozenPieceCount(group),
    named,
    isDecision,
    singlePiece: group.pieces.length === 1,
    displayTitle: isDecision && !named ? decisionTitleOf(group, rowMeta) : group.title,
    waitingSince: category === "waiting" ? waitingSinceOf(group, rowMeta) : null,
  };
}

const CALM_TIER: Record<FeatureGroupCategory, number> = {
  waiting: 0,
  moving: 1,
  frozen: 2,
  builtNotLive: 3,
  planned: 4,
};

function compareCalmAlpha(a: CalmGroup, b: CalmGroup): number {
  return a.displayTitle.localeCompare(b.displayTitle, "en") || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/** Transform grouped features into the calm Timeline model. */
export function buildCalmTimeline(
  grouped: FeatureGroups,
  rowMeta?: (key: string | null) => CalmRowMeta | undefined,
): CalmTimeline {
  const features: CalmGroup[] = [];
  const frozenUnmatched: CalmGroup[] = [];
  const unmatched: CalmGroup[] = [];

  for (const raw of grouped.groups) {
    const g = toCalmGroup(raw, rowMeta);
    if (g.named || g.isDecision) features.push(g);
    else if (g.calmCategory === "frozen") frozenUnmatched.push(g);
    else unmatched.push(g);
  }

  features.sort((a, b) => {
    const dt = CALM_TIER[a.calmCategory] - CALM_TIER[b.calmCategory];
    if (dt !== 0) return dt;
    // Waiting items sort oldest first when their waiting time is known; unknown times stay in alphabetical order.
    if (a.calmCategory === "waiting") {
      const ta = a.waitingSince;
      const tb = b.waitingSince;
      if (ta !== null && tb !== null) {
        if (ta !== tb) return ta - tb;
      } else if (ta !== null) {
        return -1;
      } else if (tb !== null) {
        return 1;
      }
    }
    return compareCalmAlpha(a, b);
  });
  frozenUnmatched.sort(compareCalmAlpha);

  const live = grouped.live.map(raw => toCalmGroup(raw, rowMeta));
  const count = (cat: FeatureGroupCategory) => features.filter(g => g.calmCategory === cat).length;
  return {
    features,
    frozenUnmatched,
    unmatched,
    live,
    counts: {
      moving: count("moving"),
      frozen: count("frozen") + frozenUnmatched.length,
      waiting: count("waiting"),
      builtNotLive: count("builtNotLive"),
      planned: count("planned"),
    },
    pieceTotal: features.reduce((sum, g) => sum + g.pieces.length, 0),
    namedCount: features.length,
  };
}

/**
 * Select the rows to show in Calm mode.
 *   - No filter (default): waiting first, then moving, capped at min(CALM_MAX_ROWS, fit). A selected feature stays in view.
 *   - "frozen": named frozen features together with stopped/stalled jobs that have no named feature.
 *   - Any other filter: that bucket's rows.
 */
export function selectCalmRows(
  model: CalmTimeline,
  filter: CalmFilter | null,
  fit: number,
  selectedKey: string | null = null,
): CalmGroup[] {
  if (filter === "unmatched") return model.unmatched;
  if (filter === "live") return model.live;
  if (filter === "frozen") return [...model.features.filter(g => g.calmCategory === "frozen"), ...model.frozenUnmatched];
  if (filter !== null) return model.features.filter(g => g.calmCategory === filter);

  const candidates = model.features.filter(g => g.calmCategory === "waiting" || g.calmCategory === "moving");
  const cap = Math.min(CALM_MAX_ROWS, Math.max(0, fit));
  if (cap === 0 || candidates.length === 0) return [];
  if (candidates.length <= cap) return candidates;
  const at = selectedKey === null ? -1 : candidates.findIndex(g => g.key === selectedKey);
  if (at >= cap) return [...candidates.slice(0, cap - 1), candidates[at]];
  return candidates.slice(0, cap);
}

/** Count of waiting items hidden behind the calm first-screen row cap. */
export function calmHiddenWaitingCount(model: CalmTimeline, shown: readonly Pick<CalmGroup, "key">[]): number {
  const shownKeys = new Set(shown.map(g => g.key));
  return model.features.filter(g => g.calmCategory === "waiting" && !shownKeys.has(g.key)).length;
}

/** Number of rows that fit in Calm default view, reserving one line when waiting items exceed the fit. */
export function calmRowsThatFit(opts: {
  measured: boolean;
  room: number;
  rowHeight: number;
  lineHeight: number;
  waitingCount: number;
}): number {
  if (!opts.measured) return CALM_MAX_ROWS;
  const rowHeight = opts.rowHeight > 0 ? opts.rowHeight : 42;
  const fitting = Math.floor(opts.room / rowHeight);
  if (opts.waitingCount > Math.min(CALM_MAX_ROWS, fitting)) {
    const withLine = Math.floor((opts.room - opts.lineHeight) / rowHeight);
    return Math.min(CALM_MAX_ROWS, Math.max(1, withLine));
  }
  return Math.min(CALM_MAX_ROWS, Math.max(1, fitting));
}

/** Calm state word for a single-piece feature row (never "0 of 1 built"). */
export function calmSingleStateWord(state: PieceState, liveUnknown = false): string {
  switch (state) {
    case "built": return liveUnknown ? "Built, live unknown" : "Built, not live";
    case "checking": return "Checking";
    case "building": return "Building";
    case "idle": return "Idle";
    case "notStarted": return "Not started";
    case "neverStarted": return "Never started";
    case "frozen": return "Frozen";
    case "waiting": return "Waiting on you";
    case "doneNoCode": return "Marked done, no code recorded";
    case "live": return "Live";
  }
}

/** Pure calm-mode summary for bottom panels: empty panels are not drawn. */
export function calmBottomPanels(opts: {
  hasSelected: boolean;
  missingCount: number;
  inboxLoaded: boolean;
  ideasFailed: boolean;
  openIdeasCount: number;
}): { showSelected: boolean; showMissing: boolean; showIdeas: boolean; showFooter: boolean } {
  const showSelected = opts.hasSelected;
  const showMissing = opts.missingCount > 0;
  const showIdeas = (opts.inboxLoaded && opts.openIdeasCount > 0) || (!opts.inboxLoaded && opts.ideasFailed);
  return { showSelected, showMissing, showIdeas, showFooter: showSelected || showMissing || showIdeas };
}

export type CalmMissingItem = {
  key: string;
  title: string;
  description: string;
  actionLabel: string;
  ask: string;
};

const GENERIC_STOPPED_SINGULAR = "Nobody has picked it up again.";
const GENERIC_STOPPED_PLURAL = "Nobody has picked them up again.";
const STALLED_DESC = "No recent activity.";

function calmStoppedDesc(items: readonly (TimelineGap & { stalled?: boolean })[], many: boolean): string {
  if (items.length > 0 && items.every(g => g.stalled)) return STALLED_DESC;
  const reasons = items.map(g => (g.stalled ? STALLED_DESC : plainOwnerReason(g.description, undefined, { askOpen: false })));
  const first = reasons[0] ?? "";
  if (first && reasons.every(r => r === first)) {
    return many && first === GENERIC_STOPPED_SINGULAR ? GENERIC_STOPPED_PLURAL : first;
  }
  return many ? GENERIC_STOPPED_PLURAL : GENERIC_STOPPED_SINGULAR;
}

function calmStoppedAskLine(gap: TimelineGap): string {
  const desc = plainOwnerReason(gap.description, undefined, { askOpen: false });
  return desc && desc !== GENERIC_STOPPED_SINGULAR ? `- ${gap.title}: ${desc}` : `- ${gap.title}`;
}

/**
 * Calm "What looks missing" list (at most 3 findings):
 * - All stopped/stalled unnamed jobs and stopped/stalled named features fold into at most ONE finding (no job code names in title/subtitle).
 * - Includes stalled frozen groups missing from `errored-no-retry` gaps so the finding matches the frozen KPI and list.
 * - Every action prompt lists every item folded into its finding.
 */
export function buildCalmMissing(opts: {
  gaps: readonly TimelineGap[];
  model: CalmTimeline;
  known: boolean;
  builtPieces: readonly { title: string }[];
}): CalmMissingItem[] {
  const namedRowKeys = new Set(
    opts.model.features.filter(g => g.named).flatMap(g => g.pieces.flatMap(p => (p.rowKey ? [p.rowKey] : []))),
  );
  type StoppedEntry = TimelineGap & { stalled?: boolean };
  const stoppedNamed: StoppedEntry[] = [];
  const stoppedUnnamed: StoppedEntry[] = [];
  const otherGaps: TimelineGap[] = [];
  const coveredRowKeys = new Set<string>();

  for (const gap of opts.gaps) {
    if (gap.kind === "errored-no-retry") {
      if (gap.refId) coveredRowKeys.add(gap.refId);
      if (gap.refId && namedRowKeys.has(gap.refId)) stoppedNamed.push(gap);
      else stoppedUnnamed.push(gap);
    } else {
      otherGaps.push(gap);
    }
  }

  for (const g of opts.model.features) {
    if (g.calmCategory !== "frozen") continue;
    if (g.pieces.some(p => p.rowKey && coveredRowKeys.has(p.rowKey))) continue;
    stoppedNamed.push({
      key: `calm:stalled:${g.key}`,
      kind: "errored-no-retry",
      title: `${g.displayTitle} stalled`,
      description: STALLED_DESC,
      actionLabel: "Ask what happened",
      refId: g.pieces.find(p => p.rowKey)?.rowKey ?? undefined,
      stalled: true,
    });
  }
  for (const g of opts.model.frozenUnmatched) {
    if (g.pieces.some(p => p.rowKey && coveredRowKeys.has(p.rowKey))) continue;
    stoppedUnnamed.push({
      key: `calm:stalled:${g.key}`,
      kind: "errored-no-retry",
      title: `${g.displayTitle} stalled`,
      description: STALLED_DESC,
      actionLabel: "Ask what happened",
      refId: g.pieces.find(p => p.rowKey)?.rowKey ?? undefined,
      stalled: true,
    });
  }

  const items: CalmMissingItem[] = [];
  const allStopped = [...stoppedNamed, ...stoppedUnnamed];
  const anyStalled = allStopped.some(g => g.stalled);
  const allStalled = allStopped.length > 0 && allStopped.every(g => g.stalled);
  const verbPhrase = (allNotStarted: boolean, singular: boolean) => {
    if (allNotStarted) return singular ? "hasn't started" : "haven't started";
    if (allStalled) return "stalled";
    if (anyStalled) return "stopped or stalled";
    return "stopped";
  };

  if (stoppedNamed.length === 1 && stoppedUnnamed.length === 0) {
    const g = stoppedNamed[0];
    const desc = g.stalled ? STALLED_DESC : plainOwnerReason(g.description, undefined, { askOpen: false });
    items.push({
      key: g.key,
      title: g.title,
      description: desc,
      actionLabel: "Ask what happened",
      ask: `What happened here? ${g.title}\n${desc}`,
    });
  } else if (allStopped.length > 0) {
    const allNotStarted = allStopped.every(g => / not started$/i.test(g.title));
    const many = allStopped.length > 1;
    let title: string;
    let askHeader: string;
    if (stoppedNamed.length > 0 && stoppedUnnamed.length > 0) {
      title = `${plural(stoppedNamed.length, "feature")} and ${plural(stoppedUnnamed.length, "old job")} ${verbPhrase(allNotStarted, false)}`;
      askHeader = `What happened to these ${plural(stoppedNamed.length, "feature")} and ${plural(stoppedUnnamed.length, "old job")}?`;
    } else if (stoppedNamed.length > 1) {
      title = `${stoppedNamed.length} features ${verbPhrase(allNotStarted, false)}`;
      askHeader = `What happened to these ${stoppedNamed.length} features?`;
    } else {
      title = stoppedUnnamed.length > 1
        ? `${stoppedUnnamed.length} old jobs ${verbPhrase(allNotStarted, false)}`
        : `1 old job ${verbPhrase(allNotStarted, true)}`;
      askHeader = stoppedUnnamed.length > 1
        ? `What happened to these ${stoppedUnnamed.length} old jobs?`
        : "What happened to this old job?";
    }
    items.push({
      key: "calm:stopped-all",
      title,
      description: calmStoppedDesc(allStopped, many),
      actionLabel: "Ask what happened",
      ask: `${askHeader}\n${allStopped.map(calmStoppedAskLine).join("\n")}`,
    });
  }

  for (const gap of otherGaps) {
    const verb = gap.actionLabel === "Plan it" ? "Plan this:" : gap.actionLabel === "Ask what happened" ? "What happened here?" : "Suggest the next feature:";
    items.push({
      key: gap.key,
      title: gap.title,
      description: plainOwnerReason(gap.description, undefined, { askOpen: false }),
      actionLabel: gap.actionLabel,
      ask: `${verb} ${gap.title}\n${gap.description}`,
    });
  }

  if (!opts.known) return items.slice(0, 3);

  if (opts.builtPieces.length) {
    const n = opts.builtPieces.length;
    items.splice(Math.min(items.length, 2), 0, {
      key: "built-not-live",
      title: n === 1 ? "1 built piece isn't live" : `${n} built pieces aren't live`,
      description: "Finished and waiting to ship.",
      actionLabel: n === 1 ? "Ask to ship it" : "Ask to ship them",
      ask: `These pieces are built but not live. Please ship them, or say what is in the way:\n${opts.builtPieces.map(p => `- ${p.title}`).join("\n")}`,
    });
  }

  return items.slice(0, 3);
}

const isFinishedPiece = (p: Pick<FeaturePiece, "state">) => p.state === "built" || p.state === "live";

/** Calm open-feature piece split: only unfinished pieces show by default; finished pieces sit behind a toggle. */
export function calmSplitPieces<T extends Pick<FeaturePiece, "state">>(
  pieces: readonly T[],
  showFinished: boolean,
): { shown: T[]; openCount: number; finishedCount: number } {
  const ordered = barPieces(pieces);
  const open = ordered.filter(p => !isFinishedPiece(p));
  const finished = ordered.filter(isFinishedPiece);
  return {
    shown: showFinished ? [...open, ...finished] : open,
    openCount: open.length,
    finishedCount: finished.length,
  };
}

/**
 * Return only `state === "built"` pieces whose data explicitly confirms they are built and NOT live.
 * A TASKS.json `status: "done"` unit with no history/work record has unknown live state, so it is omitted.
 */
export function confirmedBuiltNotLivePieces(
  groups: readonly FeatureGroup[],
  timing: Pick<FeatureTimelineTiming, "finishedRows">,
  extra?: Pick<FeatureGroupsExtra, "status" | "history" | "projectId">,
): FeaturePiece[] {
  const status = extra?.status ?? null;
  const project = typeof extra?.projectId === "string" ? extra.projectId.trim().toLowerCase() : "";
  const history = extra?.history === undefined ? status?.history : extra?.history;
  const historyUnits = (Array.isArray(history?.units) ? history.units : [])
    .filter(u => u && typeof u.unit === "string" && u.unit.trim() && u.nothingToLand !== true);

  const unitByBranch = new Map<string, Set<string>>();
  for (const src of [status?.laneNext, status?.laneFeatureUnits]) {
    for (const [k, units] of Object.entries(src ?? {})) {
      if (project && !k.trim().toLowerCase().startsWith(`${project}/`)) continue;
      for (const u of units ?? []) {
        const id = typeof u?.id === "string" ? u.id.trim().toLowerCase() : "";
        const branch = typeof u?.branch === "string" ? u.branch.trim().toLowerCase() : "";
        if (id && branch) unitByBranch.set(branch, (unitByBranch.get(branch) ?? new Set()).add(id));
      }
    }
  }
  const canonicalUnit = (raw: string) => {
    const k = raw.trim().toLowerCase();
    const mapped = unitByBranch.get(k);
    return mapped?.size === 1 ? [...mapped][0] : k;
  };

  const unlandedUnits = new Set<string>();
  const landedUnits = new Set<string>();
  const landedWorkIds = new Set<string>();
  const landedShas = new Set<string>();
  const unknownUnits = new Set<string>();
  const unknownWorkIds = new Set<string>();
  const unknownShas = new Set<string>();
  const setHasSha = (set: ReadonlySet<string>, sha: string) => {
    if (!sha) return false;
    if (set.has(sha)) return true;
    for (const s of set) if (s.startsWith(sha) || sha.startsWith(s)) return true;
    return false;
  };
  const byUnit = new Map<string, typeof historyUnits>();
  for (const u of historyUnits) {
    const k = canonicalUnit(u.unit);
    byUnit.set(k, [...(byUnit.get(k) ?? []), u]);
  }
  for (const [unit, recs] of byUnit) {
    const builtAt = Math.max(0, ...recs.map(u => (typeof u.builtAt === "number" && Number.isFinite(u.builtAt) ? u.builtAt : 0)));
    const landedAt = Math.max(0, ...recs.map(u => (typeof u.landedAt === "number" && Number.isFinite(u.landedAt) ? u.landedAt : 0)));
    const landingRecs = landedAt > 0 ? recs.filter(u => u.landedAt === landedAt) : [];
    const pendingRestart = landingRecs.length > 0 && landingRecs.every(u => u.inRunningVersion === false);
    const inRunning = landingRecs.some(u => u.inRunningVersion === true);
    const runningUnknown = history?.runningVersionState === "unknown"
      || (landingRecs.length > 0 && landingRecs.every(u => u.inRunningVersion === "unknown"));
    if (builtAt > 0 && builtAt > landedAt) unlandedUnits.add(unit);
    else if (pendingRestart) unlandedUnits.add(unit);
    else if (landedAt > 0 && landedAt >= builtAt) {
      if (runningUnknown) {
        unknownUnits.add(unit);
        for (const r of landingRecs) {
          if (typeof r.workId === "string" && r.workId.trim()) unknownWorkIds.add(canonicalUnit(r.workId));
          if (typeof r.landedSha === "string" && r.landedSha.trim()) unknownShas.add(r.landedSha.trim().toLowerCase());
        }
      } else if (inRunning || history?.runningVersionState !== "checked") {
        landedUnits.add(unit);
        for (const r of landingRecs) {
          if (typeof r.workId === "string" && r.workId.trim()) landedWorkIds.add(canonicalUnit(r.workId));
          if (typeof r.landedSha === "string" && r.landedSha.trim()) landedShas.add(r.landedSha.trim().toLowerCase());
        }
      }
    }
  }

  const unlandedWorkKeys = new Set<string>();
  const unlandedWorkIds = new Set<string>();
  for (const w of status?.work ?? []) {
    if (project && typeof w.project === "string" && w.project.trim().toLowerCase() !== project) continue;
    const rawId = w.workId.trim().toLowerCase();
    const id = canonicalUnit(rawId);
    const pendingRestartWork = history?.workRunning?.[rawId] === false;
    const wShas = [
      w.publish?.sha,
      (w as { landedSha?: string }).landedSha,
      (w as { landing?: { sha?: string } }).landing?.sha,
    ].map(v => (typeof v === "string" ? v.trim().toLowerCase() : "")).filter(Boolean);
    const matchedLanding = landedUnits.has(id) || landedWorkIds.has(id) || wShas.some(s => setHasSha(landedShas, s));
    const matchedUnknown = unknownUnits.has(id) || unknownWorkIds.has(id) || wShas.some(s => setHasSha(unknownShas, s));
    if (w.state === "done" && !isClosedWork(w) && (pendingRestartWork || (w.publish?.state !== "published" && w.retired?.outcome !== "merged"))) {
      if (!matchedLanding && (pendingRestartWork || !matchedUnknown)) {
        unlandedWorkIds.add(id);
        unlandedWorkKeys.add(`work:${rawId}`);
      }
    }
  }

  const unlandedRowKeys = new Set<string>();
  const unlandedPartKeys = new Set<string>();
  for (const f of timing.finishedRows) {
    if (f.parts) {
      for (const part of f.parts) {
        if (!part.live) unlandedPartKeys.add(`${f.key}#${canonicalUnit(part.workId)}`.toLowerCase());
      }
    } else if (f.liveWord === "Finished") {
      unlandedRowKeys.add(f.key);
    }
  }

  const out: FeaturePiece[] = [];
  for (const g of groups) {
    for (const p of g.pieces) {
      if (p.state !== "built") continue;
      const keyLow = p.key.trim().toLowerCase();
      const rawUnit = /^(?:unit|work):(.+)$/.exec(keyLow)?.[1]
        ?? /^next:[^:]*:(.+)$/.exec(keyLow)?.[1]
        ?? (p.rowKey && p.key.startsWith(`${p.rowKey}#`) ? p.key.slice(p.rowKey.length + 1) : "");
      const unit = rawUnit ? canonicalUnit(rawUnit) : "";
      const rowKey = p.rowKey ?? "";
      const rowKeyLow = rowKey.trim().toLowerCase();
      const confirmed =
        (!!unit && unlandedUnits.has(unit))
        || (!!unit && unlandedWorkIds.has(unit))
        || unlandedWorkKeys.has(rowKeyLow)
        || unlandedRowKeys.has(rowKey)
        || unlandedPartKeys.has(keyLow);
      if (confirmed) out.push(p);
    }
  }
  return out;
}

/** Button label for opening the selected feature/piece in calm mode: uses "Open feature" when the piece name does not fit. */
export function calmOpenFeatureLabel(opts: {
  hasOnOpen: boolean;
  hasFeatureKey: boolean;
  opensWhole: boolean;
  opensName: string;
  nameFits: boolean;
}): string {
  if (!opts.hasOnOpen) return "Open feature (Coming soon)";
  if (!opts.hasFeatureKey) return "Nothing to open yet";
  if (opts.opensWhole || !opts.opensName || !opts.nameFits) return "Open feature";
  return `Open “${opts.opensName}”`;
}

/** Status line for calm mode: omits frozen/never-started counts when the inline frozen badge already shows them, and marks built pieces whose live state is unknown. */
export function calmStatusLine(
  group: Pick<FeatureGroup, "pieces" | "statusLine">,
  showFrozenBadge: boolean,
  liveUnknownKeys?: ReadonlySet<string>,
): string {
  const shown = showFrozenBadge
    ? group.pieces.filter(p => p.state !== "frozen" && p.state !== "neverStarted")
    : group.pieces;
  const builtPieces = shown.filter(p => p.state === "built");
  const unknownCount = liveUnknownKeys ? builtPieces.filter(p => liveUnknownKeys.has(p.key)).length : 0;
  if (unknownCount === 0) return showFrozenBadge ? groupStatusLine(shown) : group.statusLine;
  const knownBuiltCount = builtPieces.length - unknownCount;
  if (shown.length > 0 && shown.every(p => p.state === "built" || p.state === "live")) {
    if (knownBuiltCount === 0) return unknownCount === 1 ? "Built, live unknown" : "All built, live unknown";
    return `${knownBuiltCount} built (not live), ${unknownCount} built (live unknown)`;
  }
  return groupStatusLine(shown).replace(/\b\d+ built\b/, () => {
    const parts: string[] = [];
    if (knownBuiltCount > 0) parts.push(`${knownBuiltCount} built`);
    parts.push(`${unknownCount} built (live unknown)`);
    return parts.join(", ");
  });
}
