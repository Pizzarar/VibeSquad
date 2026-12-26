// Storybook V6 owner marks, client side (pure). Maps a snapshot entity to the text_review.csv row it marks (the same row
// identity server/storybook/marks.mjs uses), overlays the server's marks, and counts group progress. No IO here.
import type { EntityIndex, SbEntity } from "./storybookLogic";

export type MarkAction = "ok" | "redo" | "edit" | "clear";
export type MarkTarget = { file: string; data_path: string; where_seen: string; line: string; seen: string };
export type Mark = { target: MarkTarget; action: MarkAction; note?: string; text?: string; contract?: string };
export type ServerMark = { key: string; file: string; line: string; data_path: string; where_seen: string; status: string; note: string; contracts: Record<string, string>; rewrite: string; text: string; hashOk: boolean };
export type StaleMark = {
  key: string;
  id: string;
  file: string;
  line: string;
  data_path: string;
  where_seen: string;
  status: string;
  note: string;
  contracts: Record<string, string>;
  rewrite: string;
  oldText: string | null;
  newText: string | null;
  reason: "text-changed" | "row-missing" | "ambiguous" | "edit-needs-look";
  sourceBranch?: string;
  contentHash?: string;
};
export type MarksState = {
  exists: boolean;
  branch: string | null;
  pending: number;
  marks: ServerMark[];
  head?: string | null;
  autoCommitError?: string;
  hasApplyTool?: boolean;
  applyableCount?: number;
  staleMarks?: StaleMark[];
  behindMain?: number;
  compareKind?: "main" | "main-plus-carry" | "open-review" | "open-review-behind";
  sourceReviewBranch?: string | null;
};
export type ApplyPreviewChange = { file: string; line: string; dataPath: string; id: string; speaker: string; before: string; after: string };
export type ApplyPreviewSkipped = ApplyPreviewChange & { reason: string };
export type ApplyPreview = {
  branch: string;
  exists: boolean;
  hasTool: boolean;
  reason?: string;
  digest: string | null;
  changes: ApplyPreviewChange[];
  skipped: ApplyPreviewSkipped[];
  counts: { files: number; changes: number; skipped: number };
};
export type ApplyResult = {
  branch: string;
  committed: string;
  subject: string;
  files: string[];
  allCommittedFiles?: string[];
  appliedCount: number;
  skippedCount: number;
  pending: number;
};
/**
 * What a row shows: ok / redo / edit (OWNER-OK with the owner's own rewrite), or none. `draft`: an OK that approved the
 * drafted rewrite (owner_rewrite equals the draft the row carried before review), shown as "OK (draft)", not "Edited".
 */
export type MarkState = { kind: "ok" | "redo" | "edit" | "none"; note: string; rewrite: string; contractNote: string; draft?: boolean; openContracts?: number; siblingOk?: boolean };

/** The label a mark state reads as. */
export function markLabel(st: MarkState): string {
  if (st.kind === "ok") return st.draft ? "OK (draft)" : "OK";
  return st.kind === "redo" ? "Redo" : st.kind === "edit" ? "Edited" : "";
}

/** review_pack csv_unsafe. */
export const csvUnsafe = (v: unknown): string => { const s = String(v ?? ""); return s.length >= 2 && s[0] === "'" && "+-=@".includes(s[1]) ? s.slice(1) : s; };
export function normDataPath(dp: unknown): string {
  const s = String(dp ?? "").trim();
  if (!s) return "";
  try { return JSON.stringify(JSON.parse(s)); } catch { return s; }
}
/** Same identity as marks.mjs rowKey: data rows by (file, data_path), code rows by (file, where_seen, text). */
export function targetKey(t: { file: string; data_path?: string; where_seen?: string; seen?: string; current_text?: string }): string {
  const dp = normDataPath(t.data_path);
  return dp ? `d\u0000${t.file}\u0000${dp}` : `t\u0000${t.file}\u0000${t.where_seen ?? ""}\u0000${csvUnsafe(t.current_text ?? t.seen ?? "")}`;
}

/** A csv-backed line entity -> its sheet row; null for lines that are not in text_review.csv (e.g. raid_story twins). */
export function lineTarget(e: SbEntity | null | undefined): MarkTarget | null {
  const d = e?.data;
  if (!e || e.kind !== "line" || !d || d.origin !== "csv" || typeof d.file !== "string" || !d.file) return null;
  return { file: d.file, data_path: String(d.data_path ?? ""), where_seen: String(d.where_seen ?? ""), line: String(d.line ?? ""), seen: String(d.current_text ?? "") };
}

/** Contract type -> the ContractSystem.gd contract_title() template row it renders from (by text, not line: lines move). */
const CONTRACT_TEMPLATE: Record<string, RegExp> = { deliver: /^Deliver\b/, kill: /^Eliminate\b/, pack: /^Wipe\b/, mastery: /\bpractice for\b/, extract: /^Extract\b/ };
export function contractTemplateLine(contract: SbEntity, lines: SbEntity[]): SbEntity | null {
  const re = CONTRACT_TEMPLATE[String(contract.data?.type ?? "")];
  if (!re) return null;
  return lines.find((l) => l.data?.origin === "csv" && /(^|\/)ContractSystem\.gd$/.test(String(l.data?.file ?? "")) && l.data?.id === "contract_title" && re.test(csvUnsafe(l.data?.current_text))) ?? null;
}

/** The sheet row an entity's marks go to, and the contract id when it is a per-contract note. */
export function entityTarget(e: SbEntity | null | undefined, lines: SbEntity[]): { target: MarkTarget; contract?: string; template?: SbEntity } | null {
  if (!e) return null;
  if (e.kind === "contract") {
    const tl = contractTemplateLine(e, lines);
    const t = lineTarget(tl);
    return t && tl ? { target: t, contract: e.id, template: tl } : null;
  }
  const t = lineTarget(e);
  return t ? { target: t } : null;
}

/** Server marks by row key. */
export const marksByKey = (marks: ServerMark[]): Map<string, ServerMark> => new Map(marks.map((m) => [m.key, m]));

/**
 * The mark a row shows. With a review session the branch's sheet is the truth; before one exists, the snapshot's own
 * status (main's sheet) is.
 */
export function markState(e: SbEntity | null | undefined, lines: SbEntity[], byKey: Map<string, ServerMark>, exists: boolean, siblingOks?: ReadonlySet<string>): MarkState {
  const none: MarkState = { kind: "none", note: "", rewrite: "", contractNote: "" };
  const hit = entityTarget(e, lines);
  if (!hit) return none;
  const m = byKey.get(targetKey(hit.target));
  if (hit.contract) {
    // a contract shows its own note; the shared template's OK/Redo shows only when the note is absent
    // and the template itself was marked (not merely set to NEEDS-REWRITE by another contract's note).
    const cn = m?.contracts?.[hit.contract] ?? "";
    if (cn) return { kind: "redo", note: "", rewrite: "", contractNote: cn };
    const otherOpen = Object.keys(m?.contracts ?? {}).length;
    if (m && m.status !== "OWNER-OK" && !m.note && otherOpen > 0) {
      return siblingOks?.has(hit.contract) ? { ...none, siblingOk: true, openContracts: otherOpen } : none;
    }
  }
  if (m) {
    // the template row itself: OK / Edit keep NEEDS-REWRITE while contract notes are open (the server never flips it)
    const open = hit.contract ? 0 : Object.keys(m.contracts ?? {}).length;
    if (m.status !== "OWNER-OK") return { kind: "redo", note: m.note, rewrite: m.rewrite, contractNote: "", ...(open ? { openContracts: open } : {}) };
    if (!m.rewrite) return { kind: "ok", note: m.note, rewrite: "", contractNote: "" };
    const drafted = draftRewrite(hit.template ?? e);
    return drafted && csvUnsafe(m.rewrite) === drafted ? { kind: "ok", note: m.note, rewrite: m.rewrite, contractNote: "", draft: true } : { kind: "edit", note: m.note, rewrite: m.rewrite, contractNote: "" };
  }
  if (exists) return none;
  const d = (hit.template ?? e)?.data ?? {};
  const st = String(d.status ?? "").trim();
  if (st === "OWNER-OK") return { kind: d.owner_rewrite ? "edit" : "ok", note: "", rewrite: csvUnsafe(d.owner_rewrite), contractNote: "" };
  if (st === "NEEDS-REWRITE") return { kind: "redo", note: csvUnsafe(d.owner_note), rewrite: "", contractNote: "" };
  return none;
}

/** The drafted (not owner-approved) rewrite on a row, shown so OK visibly approves it. */
export function draftRewrite(e: SbEntity | null | undefined): string {
  const d = e?.data;
  return d && d.origin === "csv" ? csvUnsafe(d.owner_rewrite) : "";
}

/** One line for the session bar after End session: subject + sha, plus anything the owner must know. */
export function commitSummary(b: { committed?: string | null; subject?: string; lost?: number; write?: string } | null): string {
  if (!b?.committed) return "Nothing to commit";
  const parts = [`${b.subject ?? "committed"} (${String(b.committed).slice(0, 8)})`];
  if (b.lost) parts.push(`${b.lost} mark(s) lost in review_pack --write`);
  if (b.write === "missing") parts.push("review_pack --write not run (python or tools/review_pack.py missing): run it before --check");
  return parts.join(" · ");
}

/** Group progress: rows that can be marked, and how many carry an owner mark. */
export function progress(states: MarkState[]): { done: number; total: number } {
  return { done: states.filter((s) => s.kind !== "none").length, total: states.length };
}

/** Build one mark per target for a batch ("OK all" / "Redo all with one note"), skipping rows that already carry a mark. */
export function batchMarks(entities: SbEntity[], lines: SbEntity[], byKey: Map<string, ServerMark>, exists: boolean, action: "ok" | "redo", note?: string): Mark[] {
  const out: Mark[] = [];
  const seen = new Set<string>();
  for (const e of entities) {
    if (markState(e, lines, byKey, exists).kind !== "none") continue;
    const hit = entityTarget(e, lines);
    if (!hit) continue;
    const k = `${targetKey(hit.target)}\u0000${hit.contract ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ target: hit.target, action, ...(note ? { note } : {}), ...(hit.contract ? { contract: hit.contract } : {}) });
  }
  return out;
}

/**
 * Whether a Review row counts in "My marks" (W4 friction 1): counted per CSV row, never per contract preview.
 * A template CSV row with per-contract notes counts once; contract preview rows don't each count as marked.
 */
export function isMarkedCsvRow(e: SbEntity | null | undefined, lines: SbEntity[], byKey: Map<string, ServerMark>, exists: boolean): boolean {
  if (!e || e.kind !== "line") return false;
  return markState(e, lines, byKey, exists).kind !== "none";
}

/** "2 contract notes still open" on a template row whose OK / Edit stays NEEDS-REWRITE until they are resolved. */
export function openContractsHint(st: MarkState): string {
  if (st.siblingOk) return "";
  const n = st.openContracts ?? 0;
  return n ? `${n} contract note${n === 1 ? "" : "s"} still open: stays Redo until each contract is OK'd` : "";
}

/** Muted feedback on a sibling contract preview OK'd while its shared template still has other open contract notes. */
export function siblingOkHint(st: MarkState): string {
  const n = st.openContracts ?? 0;
  if (!st.siblingOk || !n) return "";
  return `OK: template still has ${n} open note${n === 1 ? "" : "s"}`;
}

/** Track sibling contract previews OK'd in this session so they show muted feedback while the template stays NEEDS-REWRITE. */
export function nextSiblingOks(prev: ReadonlySet<string>, marks: Mark[], results: { ok: boolean }[]): Set<string> {
  let next: Set<string> | null = null;
  for (let i = 0; i < marks.length; i++) {
    const mk = marks[i];
    if (!mk.contract || !results[i]?.ok) continue;
    if (mk.action === "ok" && !(next ?? prev).has(mk.contract)) (next ??= new Set(prev)).add(mk.contract);
    else if (mk.action !== "ok" && (next ?? prev).has(mk.contract)) (next ??= new Set(prev)).delete(mk.contract);
  }
  return next ?? (prev instanceof Set ? prev : new Set(prev));
}

export const allLines = (idx: EntityIndex): SbEntity[] => idx.byKind("line");

/**
 * The mark a row's Redo / Edit / Note form saves. A contract preview never sends "edit" (it would set owner_rewrite on the
 * shared template for every contract of that type): its form always saves a contract:<id> note (redo, NEEDS-REWRITE).
 */
export function formMark(form: "redo" | "edit" | "note", draft: string, contract?: string): Pick<Mark, "action" | "note" | "text"> {
  return form === "edit" && !contract ? { action: "edit", text: draft } : { action: "redo", note: draft };
}

/**
 * The session bar's error. `session`: the review session itself is broken (the worktree/branch, git, review_pack --write,
 * the baseline, End session), so marking waits until it is resolved. Otherwise a transient refusal of this request (a
 * stale row, a bad mark, a dropped connection): dismissible, and the next successful action clears it.
 */
export type MarksError = { msg: string; session: boolean };
/** A whole mark POST that failed with this HTTP status: 409 (worktree/branch/review_pack) or 5xx (git) is a session error. */
export const isSessionStatus = (status: number): boolean => status === 404 || status === 409 || status >= 500;
/** Mark buttons disable only on a real session error (V7 friction 8), never on a per-mark refusal such as a stale row. */
export const hasSessionError = (error: MarksError | null | undefined, state: Pick<MarksState, "autoCommitError"> | null | undefined): boolean =>
  Boolean(error?.session || state?.autoCommitError);

/** Count of OWNER-OK rewrites ready to apply, preferring the server's exact count when present. */
export function readyApplyCount(state: Pick<MarksState, "applyableCount" | "marks">): number {
  if (typeof state.applyableCount === "number") return state.applyableCount;
  return state.marks.filter((m) => m.status === "OWNER-OK" && m.rewrite.trim() !== "").length;
}

/** Whether "Put edits into the game files" is enabled, and the plain reason when disabled. */
export function applyButtonState(
  state: Pick<MarksState, "exists" | "hasApplyTool" | "applyableCount" | "marks">,
  busy: boolean,
  errBlocked: boolean,
): { disabled: boolean; reason: string; count: number } {
  if (!state.exists) return { disabled: true, reason: "Start a review and edit a line first", count: 0 };
  if (state.hasApplyTool === false) return { disabled: true, reason: "This project has no review tool to put edits into game files", count: 0 };
  const count = readyApplyCount(state);
  if (count === 0) return { disabled: true, reason: "No approved edits to put into game files yet — use Edit on a line first", count: 0 };
  if (errBlocked) return { disabled: true, reason: "Resolve the review session error first", count };
  if (busy) return { disabled: true, reason: "Working…", count };
  return { disabled: false, reason: "Preview which game files will change on the review branch", count };
}

/** Plain one-line heading for the apply preview dialog. */
export function applyPreviewHeading(p: Pick<ApplyPreview, "branch" | "counts">): string {
  const nc = p.counts.changes;
  const nf = p.counts.files;
  return `${nc} edit${nc === 1 ? "" : "s"} in ${nf} game file${nf === 1 ? "" : "s"}`;
}

/** Plain post-apply summary naming changed files, the side branch, and that the main game is untouched. */
export function applyResultSummary(r: ApplyResult | null | undefined): string {
  if (!r?.committed) return "";
  const fileList = r.files.length ? r.files.join(", ") : "game files";
  const edits = `${r.appliedCount} edit${r.appliedCount === 1 ? "" : "s"}`;
  return `Updated ${fileList} (${edits}) on side branch ${r.branch} (${String(r.committed).slice(0, 8)}) — not in the main game yet.`;
}

function humanizeToken(raw: string): string {
  const cleaned = raw.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Plain-language location for a row inside the "Save edits to your review copy" preview dialog.
 * Shows the quest/speaker and step/line name; keeps raw file path, data path, and IDs in tooltip only.
 */
export function applyChangeLocation(
  ch: Pick<ApplyPreviewChange, "file" | "line" | "dataPath" | "id" | "speaker">,
  idx?: EntityIndex | null,
): { primary: string; secondary: string; field: string; tooltip: string } {
  const rawLoc = `${ch.file}${ch.line ? `:${ch.line}` : ""}`;
  const rawParts = [rawLoc];
  if (ch.dataPath) rawParts.push(ch.dataPath);
  if (ch.speaker) rawParts.push(`speaker: ${ch.speaker}`);
  if (ch.id) rawParts.push(`id: ${ch.id}`);
  const tooltip = rawParts.join("\n");

  let dp: unknown[] | null = null;
  if (ch.dataPath) {
    try {
      const parsed = JSON.parse(ch.dataPath);
      if (Array.isArray(parsed)) dp = parsed;
    } catch { /* ignore malformed dataPath */ }
  }

  const dpRoot = dp && typeof dp[0] === "string" ? dp[0] : "";
  const dpTrader = dpRoot === "questlines" && typeof dp?.[1] === "string" ? dp[1] : "";
  const dpStepIdx = dpRoot === "questlines" && dp?.[2] === "steps" && typeof dp?.[3] === "number" ? dp[3] : null;
  const dpQuestField = dpRoot === "questlines" && dp?.[2] === "steps" && typeof dp?.[4] === "string" ? dp[4] : "";

  let step: SbEntity | null = (ch.id && idx?.get("quest_step", ch.id)) || null;
  if (!step && dpTrader && dpStepIdx !== null && idx) {
    step = idx.byKind("quest_step").find((s) => s.data?.trader === dpTrader && s.data?.index === dpStepIdx + 1) ?? null;
  }

  if (step) {
    const tid = String(step.data?.trader ?? dpTrader ?? "");
    const traderName = (tid && idx?.get("trader", tid)?.display) || (tid ? humanizeToken(tid) : "") || (ch.speaker ? humanizeToken(ch.speaker) : "");
    const stepName = step.display || humanizeToken(ch.id);
    const field = dpQuestField === "title" ? "Title" : dpQuestField === "story" ? "Story line" : (dpQuestField ? humanizeToken(dpQuestField) : "");
    return {
      primary: traderName ? `${traderName} quest` : "Quest",
      secondary: stepName,
      field,
      tooltip,
    };
  }

  if (dpRoot === "traders" && typeof dp?.[1] === "string") {
    const tid = dp[1];
    const who = idx?.get("trader", tid)?.display || humanizeToken(tid);
    if (dp[2] === "lines" && typeof dp[3] === "string") {
      return { primary: who, secondary: `${humanizeToken(dp[3])} line`, field: "", tooltip };
    }
    const field = typeof dp[2] === "string" ? humanizeToken(dp[2]) : "";
    return { primary: who, secondary: field, field: "", tooltip };
  }

  if (dpRoot === "members" && dp) {
    const who = (ch.id && idx?.get("squad", ch.id)?.display) || (ch.speaker ? humanizeToken(ch.speaker) : "") || "Squad member";
    const field = typeof dp[2] === "string" ? humanizeToken(dp[2]) : "";
    return { primary: who, secondary: field, field: "", tooltip };
  }

  if (idx && ch.dataPath) {
    const norm = normDataPath(ch.dataPath);
    const lineEnt = idx.byKind("line").find((l) => l.data?.file === ch.file && normDataPath(l.data?.data_path) === norm) ?? null;
    if (lineEnt) {
      const spLink = lineEnt.links.find((lk) => lk.kind === "trader" || lk.kind === "squad");
      const who = (spLink && idx.get(spLink.kind, spLink.id)?.display) || (ch.speaker ? humanizeToken(ch.speaker) : "") || "Dialogue";
      return { primary: who, secondary: lineEnt.display || "", field: "", tooltip };
    }
  }

  const who = (ch.speaker && (idx?.get("trader", ch.speaker)?.display || idx?.get("squad", ch.speaker)?.display || humanizeToken(ch.speaker))) || "";
  const what = ch.id ? humanizeToken(ch.id) : "";
  if (who && what) return { primary: who, secondary: what, field: "", tooltip };
  if (who) return { primary: who, secondary: "", field: "", tooltip };
  if (what) return { primary: what, secondary: "", field: "", tooltip };
  return { primary: "Game text", secondary: "", field: "", tooltip };
}

/** True only when an authoring error says the file/copy is out of date and needs a refresh. */
export function isStaleAuthorError(msg: string | null | undefined): boolean {
  if (!msg) return false;
  return /this file changed since you opened it|something else changed this file|file is out of date|press refresh,\s*then try again|refresh and try again/i.test(msg);
}

/** Plain-word reason when an authoring Undo button is disabled, or null when enabled. */
export function authorUndoDisabledReason(opts: {
  busy?: boolean;
  undoing?: boolean;
  stale?: boolean;
  blockedReason?: string | null;
}): string | null {
  if (opts.blockedReason) return opts.blockedReason;
  if (opts.stale) return "Undo unavailable until you press Refresh to load the latest list.";
  if (opts.undoing) return "Undoing this change…";
  if (opts.busy) return "Undo unavailable while another save is running.";
  return null;
}

/** Plain-word reason when the Focus review Undo button is disabled, or null when enabled. */
export function focusUndoDisabledReason(opts: {
  hasMarks: boolean;
  autoCommitBlocked: boolean;
  canUndo: boolean;
}): string | null {
  if (!opts.hasMarks) return "Review session is not ready yet.";
  if (opts.autoCommitBlocked) return "Undo unavailable while auto-save needs attention.";
  if (!opts.canUndo) return "Nothing to undo on this line yet.";
  return null;
}

export type AuthorTask = {
  type: "deliver" | "kill" | "extract" | "reach" | "other";
  item_id?: string;
  enemy_id?: string;
  location?: string;
  room?: string;
  skill?: string;
  qty?: number;
  level?: number;
};

export type AuthorPayload =
  | { action: "quest-step-add"; trader: string; id: string; title: string; story?: string; task?: AuthorTask; rep?: number; index?: number }
  | { action: "quest-step-remove"; trader: string; id: string }
  | { action: "quest-step-reorder"; trader: string; id: string; direction: "up" | "down" }
  | { action: "quest-step-update"; trader: string; id: string; field: "task.item_id" | "task.enemy_id" | "task.location" | "task.room" | "task.skill" | "task.qty" | "task.level"; value: string | number; expectedSha: string; expectedValue?: string | number | null }
  | { action: "location-roster-fix"; location: string; field: "enemy_pool.add" | "boss.enemy_id"; value: string; expectedSha: string; expectedValue?: string | number | null }
  | { action: "character-add"; kind: "trader" | "squad"; id: string; displayName: string; description?: string }
  | { action: "character-remove"; kind: "trader" | "squad"; id: string }
  | { action: "character-rename"; kind: "trader" | "squad"; id: string; newId?: string; displayName?: string; description?: string }
  | { action: "character-move"; kind: "trader" | "squad"; id: string; direction: "up" | "down" }
  | { action: "line-add"; speaker: string; key: string; text: string }
  | { action: "line-remove"; target?: "relation"; speaker: string; key: string }
  | { action: "line-remove"; target: "quest-story"; trader: string; id: string }
  | { action: "line-rename"; speaker: string; key: string; newKey: string }
  | { action: "line-move"; speaker: string; key: string; direction: "up" | "down" }
  | { action: "line-move"; speaker: string; key: string; toSpeaker: string; toKey?: string }
  | { action: "undo"; commit: string };

export type AuthorLostMark = {
  file: string;
  line: string;
  data_path: string;
  status: string;
  note?: string;
  rewrite?: string;
};

export type AuthorDisplayMeta = {
  label?: string;
  traderName?: string;
  speakerName?: string;
  id?: string;
  newId?: string;
  newKey?: string;
  toSpeaker?: string;
  toSpeakerName?: string;
  toKey?: string;
  kind?: "trader" | "squad";
  direction?: "up" | "down";
  target?: "relation" | "quest-story";
  field?: string;
  value?: string;
};

export type AuthorResult = {
  branch: string;
  committed: string;
  reverted?: string;
  subject: string;
  action: AuthorPayload["action"];
  file: string;
  files: string[];
  reviewPack: "ok" | "missing" | "absent" | "reverted";
  result: Record<string, unknown>;
  marksCommitted?: { committed: string; subject?: string; lost?: number };
  lostMarks?: AuthorLostMark[];
  lostCount?: number;
};

function shortBranchLabel(branch: string): string {
  if (!branch) return "your review copy";
  if (branch.startsWith("storybook/review-")) return "your review copy";
  return branch;
}

function plainActionPhrase(
  action: AuthorPayload["action"],
  result: Record<string, unknown> | undefined,
  meta: AuthorDisplayMeta | null | undefined,
  subject: string,
  pastLower = false,
): string {
  const lbl = meta?.label?.trim();
  const dir = meta?.direction ?? (typeof result?.from === "number" && typeof result?.to === "number" ? (result.to < result.from ? "up" : "down") : "");
  const cap = (upper: string, lower: string) => (pastLower ? lower : upper);
  switch (action) {
    case "quest-step-add":
      return lbl ? `${cap("Added", "added")} step "${lbl}"` : `${cap("Added", "added")} a quest step`;
    case "quest-step-remove":
      return lbl ? `${cap("Removed", "removed")} step "${lbl}"` : `${cap("Removed", "removed")} a quest step`;
    case "quest-step-reorder":
      return lbl
        ? `${cap("Moved", "moved")} "${lbl}"${dir ? ` ${dir}` : ""}`
        : `${cap("Moved", "moved")} a quest step${dir ? ` ${dir}` : ""}`;
    case "quest-step-update": {
      const f = meta?.field ?? (typeof result?.field === "string" ? result.field : "field");
      const v = meta?.value ?? (result?.after !== undefined ? String(result.after) : "");
      const friendly = f === "task.item_id" ? "item" : f === "task.enemy_id" ? "enemy" : f === "task.location" ? "location" : f === "task.room" ? "room" : f === "task.skill" ? "skill" : f === "task.qty" ? "quantity" : f === "task.level" ? "level" : f;
      return `${cap("Updated", "updated")} ${friendly}${v ? ` to "${v}"` : ""}`;
    }
    case "location-roster-fix": {
      const f = meta?.field ?? (typeof result?.field === "string" ? result.field : "");
      const v = meta?.value ?? (typeof result?.added === "string" ? result.added : result?.after !== undefined ? String(result.after) : "");
      if (f === "boss.enemy_id") return `${cap("Set", "set")} boss${v ? ` to "${v}"` : ""}`;
      return `${cap("Added", "added")} ${v ? `"${v}"` : "enemy"} to roster`;
    }
    case "character-add": {
      const kind = meta?.kind ?? (result?.kind === "squad" ? "squad" : "trader");
      const name = lbl || (typeof result?.displayName === "string" ? result.displayName : "");
      const noun = kind === "squad" ? "squad member" : "character";
      return name ? `${cap("Added", "added")} ${noun} "${name}"` : `${cap("Added", "added")} a ${noun}`;
    }
    case "character-remove": {
      const kind = meta?.kind ?? (result?.kind === "squad" ? "squad" : "trader");
      const name = lbl || (typeof result?.displayName === "string" ? result.displayName : "");
      const noun = kind === "squad" ? "squad member" : "character";
      return name ? `${cap("Removed", "removed")} ${noun} "${name}"` : `${cap("Removed", "removed")} a ${noun}`;
    }
    case "character-rename": {
      const kind = meta?.kind ?? (result?.kind === "squad" ? "squad" : "trader");
      const name = lbl || (typeof result?.displayName === "string" ? result.displayName : "");
      const noun = kind === "squad" ? "squad member" : "character";
      const renamedId = meta?.newId || (typeof result?.newId === "string" ? result.newId : "");
      if (renamedId && name) return `${cap("Renamed", "renamed")} ${noun} "${name}" (new ID "${renamedId}")`;
      return name ? `${cap("Updated", "updated")} ${noun} "${name}"` : `${cap("Updated", "updated")} a ${noun}`;
    }
    case "character-move": {
      const kind = meta?.kind ?? (result?.kind === "squad" ? "squad" : "trader");
      const name = lbl || (typeof result?.displayName === "string" ? result.displayName : "");
      const noun = kind === "squad" ? "squad member" : "character";
      const pos = typeof result?.to === "number" && typeof result?.count === "number" ? ` (position ${result.to} of ${result.count})` : "";
      return name
        ? `${cap("Moved", "moved")} ${noun} "${name}"${dir ? ` ${dir}` : ""}${pos}`
        : `${cap("Moved", "moved")} a ${noun}${dir ? ` ${dir}` : ""}${pos}`;
    }
    case "line-add":
      return lbl ? `${cap("Added", "added")} line "${lbl}"` : `${cap("Added", "added")} a dialogue line`;
    case "line-remove": {
      const isStory = meta?.target === "quest-story" || result?.target === "quest-story";
      if (isStory) {
        return lbl ? `${cap("Cleared", "cleared")} story line from "${lbl}"` : `${cap("Cleared", "cleared")} a story line`;
      }
      return lbl ? `${cap("Removed", "removed")} line "${lbl}"` : `${cap("Removed", "removed")} a dialogue line`;
    }
    case "line-rename": {
      const nextKey = meta?.newKey || (typeof result?.newKey === "string" ? result.newKey : "");
      return nextKey
        ? `${cap("Renamed", "renamed")} line${lbl ? ` "${lbl}"` : ""} to "${nextKey}"`
        : `${cap("Renamed", "renamed")} a dialogue line`;
    }
    case "line-move": {
      const dest = meta?.toSpeakerName || meta?.toSpeaker || (typeof result?.toSpeaker === "string" ? result.toSpeaker : "");
      if (dest) {
        return `${cap("Moved", "moved")} line${lbl ? ` "${lbl}"` : ""} to ${dest}`;
      }
      const pos = typeof result?.to === "number" && typeof result?.count === "number" ? ` (position ${result.to} of ${result.count})` : "";
      return `${cap("Moved", "moved")} line${lbl ? ` "${lbl}"` : ""}${dir ? ` ${dir}` : ""}${pos}`;
    }
    default: {
      const stripped = String(subject ?? "").replace(/^storybook (?:author|undo) [^\s:]+:\s*/, "").trim();
      return stripped || (pastLower ? "last change" : "Saved change");
    }
  }
}

export function authorResultSummary(r: AuthorResult | null | undefined, meta?: AuthorDisplayMeta | null): string {
  if (!r?.committed) return "";
  const where = shortBranchLabel(r.branch);
  if (r.action === "undo") {
    const origAction = typeof r.result?.originalAction === "string" ? (r.result.originalAction as AuthorPayload["action"]) : null;
    const what = origAction
      ? plainActionPhrase(origAction, r.result, meta, r.subject, true)
      : String(r.subject ?? "").replace(/^storybook undo [^\s:]+:\s*/, "").trim() || "last change";
    return `Undone: ${what} in ${where} — main game untouched.`;
  }
  const phrase = plainActionPhrase(r.action, r.result, meta, r.subject, false);
  const parts = [`${phrase} in ${where} — main game untouched.`];
  if (typeof r.result?.dependencyNote === "string" && r.result.dependencyNote.trim()) {
    const plainDep = r.result.dependencyNote.trim().replace(/" \([a-z0-9][a-z0-9_-]{0,63}\)/g, '"');
    parts.push(plainDep);
  }
  if (typeof r.result?.codeRefWarning === "string" && r.result.codeRefWarning.trim()) {
    parts.push(r.result.codeRefWarning.trim());
  }
  if (r.marksCommitted?.committed) {
    const mcLost = r.marksCommitted.lost ?? 0;
    if (mcLost > 0) {
      parts.push(`Pending marks saved first (${mcLost} mark${mcLost === 1 ? "" : "s"} lost when saving).`);
    } else {
      parts.push("Pending marks saved first.");
    }
  }
  if (r.lostCount && r.lostCount > 0) {
    parts.push(`Warning: ${r.lostCount} mark${r.lostCount === 1 ? "" : "s"} did not survive this edit (saved in git history).`);
  }
  return parts.join(" ");
}

/** Derive a valid, unique lowercase step ID from a human title (max 64 chars, matches ^[a-z0-9][a-z0-9_-]{0,63}$). */
export function deriveStepId(title: string, trader: string, existingIds: Iterable<string>): string {
  const taken = new Set<string>();
  for (const x of existingIds) taken.add(String(x).toLowerCase());
  const baseTrader = trader.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "step";
  let slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!slug) slug = `${baseTrader}_step`;
  else if (!/^[a-z0-9]/.test(slug)) slug = `s_${slug}`;
  slug = slug.slice(0, 64).replace(/[_-]+$/, "") || "step";
  if (!taken.has(slug)) return slug;
  for (let n = 2; n < 10_000; n++) {
    const suffix = `_${n}`;
    const candidate = `${slug.slice(0, 64 - suffix.length).replace(/[_-]+$/, "") || "step"}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${slug.slice(0, 56)}_${Date.now().toString(36).slice(-7)}`;
}

export function authorResultTooltip(r: AuthorResult | null | undefined, meta?: AuthorDisplayMeta | null): string {
  if (!r?.committed) return "";
  const short = String(r.committed).slice(0, 8);
  const lines = [r.subject, `${r.branch} (${short})`];
  const rawId = meta?.id ?? (typeof r.result?.id === "string" ? r.result.id : "");
  if (rawId) lines.push(`ID: ${rawId}`);
  const newId = meta?.newId ?? (typeof r.result?.newId === "string" ? r.result.newId : "");
  if (newId) lines.push(`New ID: ${newId}`);
  const newKey = meta?.newKey ?? (typeof r.result?.newKey === "string" ? r.result.newKey : "");
  if (newKey) lines.push(`New line ID: ${newKey}`);
  const toSpeaker = meta?.toSpeaker ?? (typeof r.result?.toSpeaker === "string" ? r.result.toSpeaker : "");
  if (toSpeaker) {
    const toKey = meta?.toKey ?? (typeof r.result?.toKey === "string" ? r.result.toKey : "");
    lines.push(`Moved to: ${toKey ? `${toSpeaker}.${toKey}` : toSpeaker}`);
  }
  if (typeof r.result?.dependencyNote === "string" && r.result.dependencyNote.trim()) {
    lines.push(r.result.dependencyNote.trim());
  }
  if (Array.isArray(r.result?.codeRefFiles) && r.result.codeRefFiles.length > 0) {
    lines.push(`Also mentioned in: ${r.result.codeRefFiles.join(", ")}`);
  }
  if (r.reverted) lines.push(`Reverted commit: ${String(r.reverted).slice(0, 8)}`);
  if (r.marksCommitted?.committed) {
    const mcLost = r.marksCommitted.lost ?? 0;
    lines.push(`Marks commit: ${String(r.marksCommitted.committed).slice(0, 8)}${mcLost > 0 ? ` (${mcLost} lost)` : ""}`);
  }
  return lines.filter(Boolean).join("\n");
}
