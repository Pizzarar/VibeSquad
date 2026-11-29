// Storybook V13a AI pre-review suggestions logic (pure, no React / DOM).
// Matches server-stored suggestions to live Review rows via targetKey (storybookMarksLogic.ts), hides and counts
// stale suggestions (text changed or row missing), resolves flagged rows once marked, sorts Flagged by severity then
// story-first priority, and builds the Adopt-as-Note mark payload (always action="redo" + note, never OK or rewrite).
import type { EntityIndex, SbEntity } from "./storybookLogic.ts";
import { csvUnsafe, entityTarget, formMark, targetKey, type Mark, type MarkState, type MarkTarget } from "./storybookMarksLogic.ts";
import { ROW_CLASSES, type ReviewRow, type RowClass } from "./storybookReview.ts";

export type SuggestionSeverity = "high" | "med" | "low";
export type SuggestionTag = "voice" | "lore" | "clarity" | "tone" | "typo" | "length" | "consistency" | "balance";
export type FlaggedGroupKey = SuggestionSeverity | "balance";

export type SbSuggestion = {
  target: MarkTarget;
  contract?: string;
  severity: SuggestionSeverity;
  tags: SuggestionTag[];
  note: string;
};

export type SbSuggestionsPayload = {
  exists: boolean;
  version?: number;
  project?: string;
  efiSha?: string;
  judge?: string;
  createdAt?: string;
  rubric?: string[];
  suggestions: SbSuggestion[];
  dismissed: string[];
};

export type MatchedSuggestion = {
  key: string;
  rowId: string;
  suggestion: SbSuggestion;
};

export type SuggestionsSummary = {
  exists: boolean;
  judge: string | null;
  efiSha: string | null;
  createdAt: string | null;
  byRowId: Map<string, MatchedSuggestion>;
  openCount: number;
  staleCount: number;
  resolvedCount: number;
  dismissedCount: number;
};

export const SEVERITY_ORDER: readonly SuggestionSeverity[] = ["high", "med", "low"];
export const SEVERITY_LABEL: Record<SuggestionSeverity, string> = { high: "High", med: "Medium", low: "Low" };
const SEVERITY_RANK: Record<SuggestionSeverity, number> = { high: 0, med: 1, low: 2 };
const CLASS_RANK: Record<RowClass, number> = Object.fromEntries(ROW_CLASSES.map((c, i) => [c, i])) as Record<RowClass, number>;

export const EMPTY_SUGGESTIONS: SuggestionsSummary = {
  exists: false,
  judge: null,
  efiSha: null,
  createdAt: null,
  byRowId: new Map(),
  openCount: 0,
  staleCount: 0,
  resolvedCount: 0,
  dismissedCount: 0,
};

/** Stable per-suggestion key for server-side dismissal (includes seen text so a future edit isn't silently dismissed). */
export function suggestionKey(s: Pick<SbSuggestion, "target" | "contract">): string {
  return `${targetKey(s.target)}\u0000${s.contract ?? ""}\u0000${csvUnsafe(s.target.seen)}`;
}

/**
 * Match suggestions to live Review rows by targetKey.
 * - Stale (missing row, or target.seen != live current_text): hidden and counted in staleCount.
 * - Dismissed (key in payload.dismissed): hidden and counted in dismissedCount.
 * - Resolved (live row has any mark: OK / Redo / Edit, contract note, or siblingOk): leaves Flagged, counted in resolvedCount.
 */
export function matchSuggestions(
  payload: SbSuggestionsPayload | null | undefined,
  rows: ReviewRow[],
  idx: EntityIndex,
  lines: SbEntity[],
  stateOf: (e: SbEntity | null | undefined) => MarkState,
): SuggestionsSummary {
  if (!payload || !payload.exists) return EMPTY_SUGGESTIONS;

  type LiveEntry = { row: ReviewRow; entity: SbEntity; tk: string; liveSeen: string };
  const byLineKey = new Map<string, LiveEntry>();
  const byContractId = new Map<string, LiveEntry>();

  for (const row of rows) {
    const entity = idx.get(row.kind, row.entityId);
    const hit = entityTarget(entity, lines);
    if (!entity || !hit) continue;
    const tk = targetKey(hit.target);
    const liveSeen = csvUnsafe(hit.target.seen);
    if (hit.contract) {
      byContractId.set(hit.contract, { row, entity, tk, liveSeen });
    } else if (!byLineKey.has(tk)) {
      byLineKey.set(tk, { row, entity, tk, liveSeen });
    }
  }

  const dismissedSet = new Set(payload.dismissed ?? []);
  const byRowId = new Map<string, MatchedSuggestion>();
  let staleCount = 0;
  let resolvedCount = 0;
  let dismissedCount = 0;

  for (const s of payload.suggestions ?? []) {
    const sk = suggestionKey(s);
    const tk = targetKey(s.target);
    const entry = s.contract ? byContractId.get(s.contract) : byLineKey.get(tk);
    if (!entry || entry.tk !== tk || csvUnsafe(s.target.seen) !== entry.liveSeen) {
      staleCount++;
      continue;
    }
    if (dismissedSet.has(sk)) {
      dismissedCount++;
      continue;
    }
    const st = stateOf(entry.entity);
    if (st.kind !== "none" || st.siblingOk) {
      resolvedCount++;
      continue;
    }
    const prev = byRowId.get(entry.row.id);
    if (!prev || SEVERITY_RANK[s.severity] < SEVERITY_RANK[prev.suggestion.severity]) {
      byRowId.set(entry.row.id, { key: sk, rowId: entry.row.id, suggestion: s });
    }
  }

  return {
    exists: true,
    judge: payload.judge ?? null,
    efiSha: payload.efiSha ?? null,
    createdAt: payload.createdAt ?? null,
    byRowId,
    openCount: byRowId.size,
    staleCount,
    resolvedCount,
    dismissedCount,
  };
}

/** Sort flagged rows by severity (high -> med -> low), then story-first priority (story -> flavor -> contracts -> ui), then input order. */
export function sortFlaggedRows(rows: ReviewRow[], byRowId: ReadonlyMap<string, MatchedSuggestion>): ReviewRow[] {
  const indexed = rows
    .map((row, index) => ({ row, index, match: byRowId.get(row.id) }))
    .filter((x): x is { row: ReviewRow; index: number; match: MatchedSuggestion } => Boolean(x.match));
  indexed.sort((a, b) =>
    SEVERITY_RANK[a.match.suggestion.severity] - SEVERITY_RANK[b.match.suggestion.severity]
    || CLASS_RANK[a.row.cls] - CLASS_RANK[b.row.cls]
    || a.index - b.index,
  );
  return indexed.map((x) => x.row);
}

export type FlaggedCardItem = { row: ReviewRow; matched: MatchedSuggestion };

export type FlaggedCard =
  | { kind: "row"; id: string; severity: SuggestionSeverity; clsRank: number; order: number; row: ReviewRow; matched: MatchedSuggestion }
  | {
      kind: "contract-group";
      id: string;
      severity: SuggestionSeverity;
      clsRank: number;
      order: number;
      tags: SuggestionTag[];
      templateText: string;
      templateFile: string;
      templateLine: string;
      patternKey: string;
      patternLabel: string;
      summaryNote: string;
      items: FlaggedCardItem[];
    };

export type FlaggedSeverityBlock = { severity: FlaggedGroupKey; label: string; rows: ReviewRow[]; cards: FlaggedCard[] };

/** Classify a contract suggestion's note into a stable pattern key so repeated template-level advice collapses into one card. */
export function contractNotePattern(s: Pick<SbSuggestion, "note" | "tags">): { key: string; label: string } {
  const n = String(s.note ?? "").toLowerCase();
  if (s.tags?.includes("balance")) return { key: "balance", label: "Balance" };
  if (/\b(contradicts|conflicts with|does not fit|belongs to|reassign|not salvage|medic identity|medic role)\b/.test(n)) {
    return { key: "trader-assignment", label: "Trader assignment" };
  }
  if (/\b(r4|scale|kill count|plausible|crew-sized)\b/.test(n)) return { key: "scale", label: "Kill-count scale" };
  if (/\b(plural|awkward|double-collective|singularize)\b/.test(n)) return { key: "wording", label: "Template wording" };
  if (/\b(duplicate|duplicates)\b/.test(n)) return { key: "duplicate", label: "Duplicate contract" };
  if (/\b(requires|gate|gating)\b/.test(n)) return { key: "skill-gate", label: "Skill gate" };
  const norm = n.replace(/\d+[-–]\d+|\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 80);
  return { key: `note:${norm}`, label: "Repeated contract note" };
}

function buildCardsForPool(entries: { row: ReviewRow; matched: MatchedSuggestion; index: number }[]): FlaggedCard[] {
  const cards: FlaggedCard[] = [];
  const contractGroups = new Map<string, {
    patternKey: string;
    patternLabel: string;
    firstIndex: number;
    items: { row: ReviewRow; matched: MatchedSuggestion; index: number }[];
  }>();

  for (const e of entries) {
    const s = e.matched.suggestion;
    const isContractTemplate = e.row.kind === "contract" && Boolean(s.contract) && /ContractSystem\.gd$/i.test(s.target.file);
    if (!isContractTemplate) {
      cards.push({
        kind: "row",
        id: e.row.id,
        severity: s.severity,
        clsRank: CLASS_RANK[e.row.cls],
        order: e.index,
        row: e.row,
        matched: e.matched,
      });
      continue;
    }
    const pat = contractNotePattern(s);
    const gk = `${targetKey(s.target)}\u0000${pat.key}`;
    let g = contractGroups.get(gk);
    if (!g) {
      g = { patternKey: pat.key, patternLabel: pat.label, firstIndex: e.index, items: [] };
      contractGroups.set(gk, g);
    }
    g.items.push(e);
  }

  for (const [gk, g] of contractGroups) {
    g.items.sort((a, b) =>
      SEVERITY_RANK[a.matched.suggestion.severity] - SEVERITY_RANK[b.matched.suggestion.severity]
      || a.index - b.index,
    );
    if (g.items.length === 1) {
      const only = g.items[0];
      cards.push({
        kind: "row",
        id: only.row.id,
        severity: only.matched.suggestion.severity,
        clsRank: CLASS_RANK[only.row.cls],
        order: only.index,
        row: only.row,
        matched: only.matched,
      });
    } else {
      const top = g.items[0].matched.suggestion;
      const tags: SuggestionTag[] = [];
      for (const it of g.items) {
        for (const t of it.matched.suggestion.tags) if (!tags.includes(t)) tags.push(t);
      }
      cards.push({
        kind: "contract-group",
        id: `cg:${gk}`,
        severity: top.severity,
        clsRank: CLASS_RANK.contracts,
        order: g.firstIndex,
        tags,
        templateText: top.target.seen,
        templateFile: top.target.file,
        templateLine: top.target.line,
        patternKey: g.patternKey,
        patternLabel: g.patternLabel,
        summaryNote: top.note,
        items: g.items.map(({ row, matched }) => ({ row, matched })),
      });
    }
  }

  cards.sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || a.clsRank - b.clsRank
    || a.order - b.order,
  );
  return cards;
}

const cardRows = (cards: FlaggedCard[]): ReviewRow[] =>
  cards.flatMap((c) => (c.kind === "row" ? [c.row] : c.items.map((it) => it.row)));

/**
 * Group flagged rows into High / Medium / Low sections, plus a trailing "Other → Balance" section for balance-tagged
 * flags (never hidden). Contract flags sharing a ContractSystem.gd template line and note pattern collapse into one card.
 */
export function groupFlaggedRows(rows: ReviewRow[], byRowId: ReadonlyMap<string, MatchedSuggestion>): FlaggedSeverityBlock[] {
  const normalEntries: { row: ReviewRow; matched: MatchedSuggestion; index: number }[] = [];
  const balanceEntries: { row: ReviewRow; matched: MatchedSuggestion; index: number }[] = [];

  rows.forEach((row, index) => {
    const matched = byRowId.get(row.id);
    if (!matched) return;
    if (matched.suggestion.tags.includes("balance")) balanceEntries.push({ row, matched, index });
    else normalEntries.push({ row, matched, index });
  });

  const normalCards = buildCardsForPool(normalEntries);
  const buckets: Record<SuggestionSeverity, FlaggedCard[]> = { high: [], med: [], low: [] };
  for (const c of normalCards) buckets[c.severity].push(c);

  const blocks: FlaggedSeverityBlock[] = SEVERITY_ORDER
    .filter((sev) => buckets[sev].length > 0)
    .map((sev) => ({
      severity: sev,
      label: SEVERITY_LABEL[sev],
      rows: cardRows(buckets[sev]),
      cards: buckets[sev],
    }));

  if (balanceEntries.length > 0) {
    const balanceCards = buildCardsForPool(balanceEntries);
    blocks.push({
      severity: "balance",
      label: "Other → Balance",
      rows: cardRows(balanceCards),
      cards: balanceCards,
    });
  }

  return blocks;
}

/**
 * Build the Mark payload for "Adopt as Note": always creates a redo mark with that note through the same formMark path
 * the Redo/Note form uses (including per-contract Note for contract targets). Never sets OK, never sets edit/owner_rewrite.
 */
export function buildAdoptMark(
  entity: SbEntity | null | undefined,
  lines: SbEntity[],
  suggestion: Pick<SbSuggestion, "note" | "contract">,
): Mark | null {
  const hit = entityTarget(entity, lines);
  if (!hit) return null;
  const note = String(suggestion.note ?? "").trim();
  if (!note) return null;
  const contract = hit.contract ?? suggestion.contract;
  const mk = formMark(contract ? "note" : "redo", note, contract);
  return {
    target: hit.target,
    ...(contract ? { contract } : {}),
    action: mk.action,
    note: mk.note,
  };
}

/**
 * HARD RULE: Adopt on a collapsed contract card writes ONE Note mark per contract through buildAdoptMark/formMark,
 * once per contract target. Never writes a bare mark on the shared template line, never OK, never owner_rewrite.
 */
export function buildAdoptMarksForGroup(
  items: { entity: SbEntity | null | undefined; suggestion: Pick<SbSuggestion, "note" | "contract"> }[],
  lines: SbEntity[],
): Mark[] {
  const out: Mark[] = [];
  for (const item of items) {
    const mk = buildAdoptMark(item.entity, lines, item.suggestion);
    if (mk && mk.contract) out.push(mk);
  }
  return out;
}
