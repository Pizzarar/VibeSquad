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

export const CALM_MAX_ROWS = 5;

export type CalmFilter = FeatureGroupCategory | "unmatched" | "live";

export type CalmRowMeta = {
  askText?: string | null;
  reason?: string | null;
};

export type CalmGroup = FeatureGroup & {
  calmCategory: FeatureGroupCategory;
  frozenCount: number;
  named: boolean;
  isDecision: boolean;
  singlePiece: boolean;
  displayTitle: string;
};

export type CalmTimeline = {
  /** Named features plus any owner decisions (whether named or not), ordered waiting -> moving -> frozen -> builtNotLive -> planned. */
  features: CalmGroup[];
  /** Work with no named feature (or a job id / slug) that is not waiting on the owner. */
  unmatched: CalmGroup[];
  /** Live features, kept reachable from the top strip instead of a fold line. */
  live: CalmGroup[];
  /** Counts for the 5 top strip buckets, computed over `features` using calmCategory. */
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
  };
}

const CALM_TIER: Record<FeatureGroupCategory, number> = {
  waiting: 0,
  moving: 1,
  frozen: 2,
  builtNotLive: 3,
  planned: 4,
};

/** Transform grouped features into the calm Timeline model. */
export function buildCalmTimeline(
  grouped: FeatureGroups,
  rowMeta?: (key: string | null) => CalmRowMeta | undefined,
): CalmTimeline {
  const features: CalmGroup[] = [];
  const unmatched: CalmGroup[] = [];

  for (const raw of grouped.groups) {
    const g = toCalmGroup(raw, rowMeta);
    if (g.named || g.isDecision) features.push(g);
    else unmatched.push(g);
  }

  features.sort((a, b) => {
    const dt = CALM_TIER[a.calmCategory] - CALM_TIER[b.calmCategory];
    if (dt !== 0) return dt;
    // Unnamed decisions rise above waiting features only if both are waiting; otherwise alphabetical keeps refreshes calm.
    return a.displayTitle.localeCompare(b.displayTitle, "en") || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  });

  const live = grouped.live.map(raw => toCalmGroup(raw, rowMeta));
  const count = (cat: FeatureGroupCategory) => features.filter(g => g.calmCategory === cat).length;
  return {
    features,
    unmatched,
    live,
    counts: {
      moving: count("moving"),
      frozen: count("frozen"),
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
 *   - Any filter ("moving" | "frozen" | "waiting" | "builtNotLive" | "planned" | "unmatched" | "live"): that bucket's rows.
 */
export function selectCalmRows(
  model: CalmTimeline,
  filter: CalmFilter | null,
  fit: number,
  selectedKey: string | null = null,
): CalmGroup[] {
  if (filter === "unmatched") return model.unmatched;
  if (filter === "live") return model.live;
  if (filter !== null) return model.features.filter(g => g.calmCategory === filter);

  const candidates = model.features.filter(g => g.calmCategory === "waiting" || g.calmCategory === "moving");
  const cap = Math.min(CALM_MAX_ROWS, Math.max(0, fit));
  if (cap === 0 || candidates.length === 0) return [];
  if (candidates.length <= cap) return candidates;
  const at = selectedKey === null ? -1 : candidates.findIndex(g => g.key === selectedKey);
  if (at >= cap) return [...candidates.slice(0, cap - 1), candidates[at]];
  return candidates.slice(0, cap);
}

/** Calm state word for a single-piece feature row (never "0 of 1 built"). */
export function calmSingleStateWord(state: PieceState): string {
  switch (state) {
    case "built": return "Built, not live";
    case "checking": return "Checking";
    case "building": return "Building";
    case "idle": return "Idle";
    case "notStarted": return "Not started";
    case "neverStarted": return "Never started";
    case "frozen": return "Frozen";
    case "waiting": return "Waiting on you";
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

function calmStoppedDesc(items: readonly TimelineGap[], many: boolean): string {
  const reasons = items.map(g => plainOwnerReason(g.description, undefined, { askOpen: false }));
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
 * - All stopped unnamed jobs and stopped named features fold into at most ONE stopped finding (no job code names in title/subtitle).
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
  const stoppedNamed: TimelineGap[] = [];
  const stoppedUnnamed: TimelineGap[] = [];
  const otherGaps: TimelineGap[] = [];

  for (const gap of opts.gaps) {
    if (gap.kind === "errored-no-retry") {
      if (gap.refId && namedRowKeys.has(gap.refId)) stoppedNamed.push(gap);
      else stoppedUnnamed.push(gap);
    } else {
      otherGaps.push(gap);
    }
  }

  const items: CalmMissingItem[] = [];
  const allStopped = [...stoppedNamed, ...stoppedUnnamed];

  if (stoppedNamed.length === 1 && stoppedUnnamed.length === 0) {
    const g = stoppedNamed[0];
    const desc = plainOwnerReason(g.description, undefined, { askOpen: false });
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
      title = `${plural(stoppedNamed.length, "feature")} and ${plural(stoppedUnnamed.length, "old job")} ${allNotStarted ? "haven't started" : "stopped"}`;
      askHeader = `What happened to these ${plural(stoppedNamed.length, "feature")} and ${plural(stoppedUnnamed.length, "old job")}?`;
    } else if (stoppedNamed.length > 1) {
      title = allNotStarted ? `${stoppedNamed.length} features haven't started` : `${stoppedNamed.length} features stopped`;
      askHeader = `What happened to these ${stoppedNamed.length} features?`;
    } else {
      title = stoppedUnnamed.length > 1
        ? (allNotStarted ? `${stoppedUnnamed.length} old jobs haven't started` : `${stoppedUnnamed.length} old jobs stopped`)
        : (allNotStarted ? "1 old job hasn't started" : "1 old job stopped");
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
  const byUnit = new Map<string, typeof historyUnits>();
  for (const u of historyUnits) {
    const k = canonicalUnit(u.unit);
    byUnit.set(k, [...(byUnit.get(k) ?? []), u]);
  }
  for (const [unit, recs] of byUnit) {
    const builtAt = Math.max(0, ...recs.map(u => (typeof u.builtAt === "number" && Number.isFinite(u.builtAt) ? u.builtAt : 0)));
    const landedAt = Math.max(0, ...recs.map(u => (typeof u.landedAt === "number" && Number.isFinite(u.landedAt) ? u.landedAt : 0)));
    if (builtAt > 0 && builtAt > landedAt) unlandedUnits.add(unit);
    else if (landedAt > 0 && landedAt >= builtAt) landedUnits.add(unit);
  }

  const unlandedWorkKeys = new Set<string>();
  const unlandedWorkIds = new Set<string>();
  for (const w of status?.work ?? []) {
    if (project && typeof w.project === "string" && w.project.trim().toLowerCase() !== project) continue;
    if (w.state === "done" && w.publish?.state !== "published" && w.retired?.outcome !== "merged") {
      const id = canonicalUnit(w.workId);
      if (!landedUnits.has(id)) {
        unlandedWorkIds.add(id);
        unlandedWorkKeys.add(`work:${w.workId.trim().toLowerCase()}`);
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

/** Status line for calm mode: omits frozen/never-started counts when the inline frozen badge already shows them. */
export function calmStatusLine(group: Pick<FeatureGroup, "pieces" | "statusLine">, showFrozenBadge: boolean): string {
  if (!showFrozenBadge) return group.statusLine;
  return groupStatusLine(group.pieces.filter(p => p.state !== "frozen" && p.state !== "neverStarted"));
}
