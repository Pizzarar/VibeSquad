// Pure save queue + Undo tracking helpers for Storybook Review fast checking (sb-review-flow).
// Keeps every save result bound to the row it started on, serializes writes FIFO (concurrency 1)
// to match server/storybook/marks.mjs locked(repo), and prevents Undo from overwriting newer marks.
import type { Mark, MarkState, MarkTarget } from "./storybookMarksLogic.ts";

export type QueueActionKind = "ok" | "redo" | "edit" | "note" | "clear" | "undo";

export type QueuedMarkItem = {
  seq: number;
  rowId: string;
  snippet: string;
  kind: QueueActionKind;
  mark: Mark;
  /** Draft metadata so a failed Edit/Redo/Note save keeps its exact text for that row. */
  formUsed?: "redo" | "edit" | "note";
  draftText?: string;
  /** Whether this enqueue should be pushed onto the undo stack once queued. */
  recordUndo?: boolean;
  /** The effective MarkState of this row just before this action was queued. */
  prevMark: MarkState;
  /** Optimistic MarkState representing what this action will set. */
  nextMark: MarkState;
  /** True if this item itself was an undo restore (do not push onto undo stack). */
  isUndo?: boolean;
};

export type FailedMarkItem = {
  seq: number;
  rowId: string;
  snippet: string;
  kind: QueueActionKind;
  mark: Mark;
  error: string;
  formUsed?: "redo" | "edit" | "note";
  draftText?: string;
  prevMark: MarkState;
  nextMark: MarkState;
};

export type UndoRecord = {
  seq: number;
  rowId: string;
  snippet: string;
  target: MarkTarget;
  contract?: string;
  didAction: "ok" | "redo" | "edit" | "note" | "clear";
  prevMark: MarkState;
  appliedMark: MarkState;
};

export type MarkQueueSnapshot = {
  /** Rows with an unconfirmed queued or in-flight save (latest item per rowId). */
  pendingByRow: ReadonlyMap<string, QueuedMarkItem>;
  /** Number of individual queued + in-flight save operations. */
  pendingCount: number;
  /** Rows whose most recent save attempt failed (never shown as saved). */
  failed: readonly FailedMarkItem[];
  /** Undo history of marks initiated in this review session (most recent last). */
  undoStack: readonly UndoRecord[];
  /** Latest action sequence number assigned per rowId (used to detect subsequent edits). */
  latestSeqByRow: ReadonlyMap<string, number>;
};

export function rowSnippet(text: string | null | undefined, max = 60): string {
  const s = (text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "(empty)";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function buildOptimisticMarkState(
  kind: "ok" | "redo" | "edit" | "note" | "clear",
  prev: MarkState,
  opts?: { note?: string; text?: string; contract?: string; drafted?: string },
): MarkState {
  if (kind === "clear") {
    return { kind: "none", note: "", rewrite: "", contractNote: "" };
  }
  if (kind === "ok") {
    if (opts?.contract) {
      return {
        ...prev,
        kind: prev.openContracts && prev.openContracts > 1 ? "redo" : "ok",
        contractNote: "",
      };
    }
    const drafted = opts?.drafted ?? "";
    if (prev.kind === "edit" && prev.rewrite) return { ...prev, kind: "edit" };
    if (drafted) return { kind: "ok", note: prev.note, rewrite: drafted, contractNote: "", draft: true };
    return { kind: "ok", note: prev.note, rewrite: "", contractNote: "" };
  }
  if (kind === "edit") {
    const t = (opts?.text ?? "").trim();
    return { kind: "edit", note: prev.note, rewrite: t, contractNote: "" };
  }
  // redo or note
  const n = (opts?.note ?? "").trim();
  if (opts?.contract) {
    return { ...prev, kind: "redo", contractNote: n };
  }
  return { kind: "redo", note: n, rewrite: prev.rewrite, contractNote: "" };
}

export function buildRestoreMark(entry: UndoRecord): Mark | null {
  const { target, contract, prevMark } = entry;
  if (prevMark.kind === "none") {
    if (contract) return null; // clearing a shared template row would lose unrelated contract state
    return { target, action: "clear" };
  }
  if (prevMark.kind === "ok") {
    return { target, ...(contract ? { contract } : {}), action: "ok" };
  }
  if (prevMark.kind === "edit" && prevMark.rewrite && !contract) {
    return { target, action: "edit", text: prevMark.rewrite };
  }
  if (prevMark.kind === "redo") {
    const note = contract ? prevMark.contractNote : prevMark.note;
    if (note) return { target, ...(contract ? { contract } : {}), action: "redo", note };
  }
  return contract ? null : { target, action: "clear" };
}

export function marksMatch(a: MarkState, b: MarkState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.contractNote || b.contractNote) return a.contractNote.trim() === b.contractNote.trim();
  if (a.kind === "edit") return a.rewrite.trim() === b.rewrite.trim();
  if (a.kind === "redo") return a.note.trim() === b.note.trim();
  return true;
}

export function actionPastLabel(action: UndoRecord["didAction"]): string {
  switch (action) {
    case "ok": return "OK";
    case "redo": return "Redo";
    case "edit": return "Edit";
    case "note": return "Note";
    case "clear": return "Clear";
  }
}

export type UndoCheckResult =
  | { ok: true; record: UndoRecord; restore: Mark }
  | { ok: false; reason: "empty" | "changed" | "unsupported"; message: string; record?: UndoRecord };

/** Check whether the top UndoRecord can be safely restored without overwriting a newer mark. */
export function checkUndoEntry(
  record: UndoRecord | null,
  currentMark: MarkState | null,
  latestSeqForRow: number | undefined,
): UndoCheckResult {
  if (!record) return { ok: false, reason: "empty", message: "" };
  const restore = buildRestoreMark(record);
  if (!restore) {
    return {
      ok: false,
      reason: "unsupported",
      record,
      message: `Can't automatically undo ${actionPastLabel(record.didAction)} on "${record.snippet}".`,
    };
  }
  if (latestSeqForRow !== undefined && latestSeqForRow !== record.seq) {
    return {
      ok: false,
      reason: "changed",
      record,
      message: `Didn't undo "${record.snippet}": its mark changed since.`,
    };
  }
  if (currentMark && !marksMatch(currentMark, record.appliedMark)) {
    return {
      ok: false,
      reason: "changed",
      record,
      message: `Didn't undo "${record.snippet}": its mark changed since.`,
    };
  }
  return { ok: true, record, restore };
}

export type MarkQueueSender = (item: QueuedMarkItem) => Promise<{ ok: boolean; error?: string }>;

/**
 * Pure FIFO mark save queue (concurrency = 1).
 * - Saves execute strictly in order.
 * - Two queued (not yet in-flight) marks for the same row end with the later one (coalesced only when neither has started).
 * - A failed save records the exact row in `failed` and never blocks subsequent rows.
 * - Subscribers receive immutable snapshots on every change.
 */
export class ReviewMarkQueue {
  private sender: MarkQueueSender;
  private onDone?: (item: QueuedMarkItem, res: { ok: boolean; error?: string }) => void;
  private queue: QueuedMarkItem[] = [];
  private inFlight: QueuedMarkItem | null = null;
  private draining = false;
  private nextSeq = 1;
  private failedMap = new Map<string, FailedMarkItem>();
  private undoList: UndoRecord[] = [];
  private latestSeqMap = new Map<string, number>();
  private listeners = new Set<() => void>();
  private cachedSnapshot: MarkQueueSnapshot;

  constructor(sender: MarkQueueSender, opts?: { onDone?: (item: QueuedMarkItem, res: { ok: boolean; error?: string }) => void }) {
    this.sender = sender;
    this.onDone = opts?.onDone;
    this.cachedSnapshot = this.buildSnapshot();
  }

  setSender(sender: MarkQueueSender): void {
    this.sender = sender;
  }

  setOnDone(cb: ((item: QueuedMarkItem, res: { ok: boolean; error?: string }) => void) | undefined): void {
    this.onDone = cb;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): MarkQueueSnapshot => this.cachedSnapshot;

  private emit(): void {
    this.cachedSnapshot = this.buildSnapshot();
    for (const l of this.listeners) l();
  }

  private buildSnapshot(): MarkQueueSnapshot {
    const pendingByRow = new Map<string, QueuedMarkItem>();
    if (this.inFlight) pendingByRow.set(this.inFlight.rowId, this.inFlight);
    for (const it of this.queue) pendingByRow.set(it.rowId, it);
    const pendingCount = (this.inFlight ? 1 : 0) + this.queue.length;
    return {
      pendingByRow,
      pendingCount,
      failed: [...this.failedMap.values()],
      undoStack: [...this.undoList],
      latestSeqByRow: new Map(this.latestSeqMap),
    };
  }

  /** Effective optimistic state for a row if it currently has a queued/in-flight mark, else null. */
  pendingStateOf(rowId: string): MarkState | null {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].rowId === rowId) return this.queue[i].nextMark;
    }
    if (this.inFlight?.rowId === rowId) return this.inFlight.nextMark;
    return null;
  }

  enqueue(input: Omit<QueuedMarkItem, "seq">): QueuedMarkItem {
    const seq = this.nextSeq++;
    const item: QueuedMarkItem = { ...input, seq };

    // A new action on this row supersedes any prior failure on the same row.
    this.failedMap.delete(item.rowId);
    this.latestSeqMap.set(item.rowId, seq);

    // Coalesce only unstarted queued marks for the same row so the later one wins without an extra round-trip.
    const existingIdx = this.queue.findIndex((q) => q.rowId === item.rowId && !q.isUndo && !item.isUndo);
    if (existingIdx >= 0) {
      const prevQueued = this.queue[existingIdx];
      // Preserve the original pre-queue mark on the replacing item and drop the superseded undo entry.
      item.prevMark = prevQueued.prevMark;
      const oldUndoIdx = this.undoList.findIndex((u) => u.seq === prevQueued.seq && u.rowId === item.rowId);
      if (oldUndoIdx >= 0) this.undoList.splice(oldUndoIdx, 1);
      this.queue.splice(existingIdx, 1);
    }

    // Push undo record right away for user actions (preserves exact order across rapid keys).
    if (item.recordUndo && !item.isUndo && item.kind !== "undo") {
      this.undoList.push({
        seq,
        rowId: item.rowId,
        snippet: item.snippet,
        target: item.mark.target,
        contract: item.mark.contract,
        didAction: item.kind,
        prevMark: item.prevMark,
        appliedMark: item.nextMark,
      });
      if (this.undoList.length > 50) this.undoList = this.undoList.slice(-50);
    }

    this.queue.push(item);

    this.emit();
    void this.drain();
    return item;
  }

  private restoreLatestSeq(rowId: string): void {
    let prevSeq: number | undefined;
    for (let i = this.undoList.length - 1; i >= 0; i--) {
      if (this.undoList[i].rowId === rowId) { prevSeq = this.undoList[i].seq; break; }
    }
    if (prevSeq !== undefined) this.latestSeqMap.set(rowId, prevSeq);
    else this.latestSeqMap.delete(rowId);
  }

  /** Pop the top undo record and enqueue its restore mark (or report why it was skipped). */
  popUndo(currentMarkOf: (rowId: string) => MarkState | null): UndoCheckResult {
    const record = this.undoList[this.undoList.length - 1] ?? null;
    if (!record) return { ok: false, reason: "empty", message: "" };
    const effective = this.pendingStateOf(record.rowId) ?? currentMarkOf(record.rowId);
    const check = checkUndoEntry(record, effective, this.latestSeqMap.get(record.rowId));
    // Pop whether it succeeded or was skipped because the mark changed since, so the owner isn't stuck.
    this.undoList.pop();
    if (!check.ok) {
      this.emit();
      return check;
    }

    // If the action being undone hasn't even started sending yet, cancel it cleanly instead of round-tripping both!
    const unstartedIdx = this.queue.findIndex((q) => q.seq === record.seq && q.rowId === record.rowId);
    if (unstartedIdx >= 0) {
      this.queue.splice(unstartedIdx, 1);
      this.failedMap.delete(record.rowId);
      // Restore latestSeq to the previous remaining undo record for this row so chained undos work.
      this.restoreLatestSeq(record.rowId);
      this.emit();
      return check;
    }

    // Otherwise enqueue the restore mark strictly after any in-flight save for FIFO ordering.
    const seq = this.nextSeq++;
    this.failedMap.delete(record.rowId);
    this.latestSeqMap.set(record.rowId, seq);
    this.queue.push({
      seq,
      rowId: record.rowId,
      snippet: record.snippet,
      kind: "undo",
      mark: check.restore,
      prevMark: record.appliedMark,
      nextMark: record.prevMark,
      isUndo: true,
    });
    this.emit();
    void this.drain();
    return check;
  }

  /** Retry a failed save for one exact row. */
  retry(rowId: string): boolean {
    const fail = this.failedMap.get(rowId);
    if (!fail) return false;
    this.failedMap.delete(rowId);
    const seq = this.nextSeq++;
    this.latestSeqMap.set(rowId, seq);
    this.queue.push({
      seq,
      rowId: fail.rowId,
      snippet: fail.snippet,
      kind: fail.kind,
      mark: fail.mark,
      formUsed: fail.formUsed,
      draftText: fail.draftText,
      prevMark: fail.prevMark,
      nextMark: fail.nextMark,
      isUndo: fail.kind === "undo",
    });
    this.emit();
    void this.drain();
    return true;
  }

  dismissFailed(rowId: string): void {
    if (this.failedMap.delete(rowId)) this.emit();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.inFlight = item;
        this.emit();

        let res: { ok: boolean; error?: string };
        try {
          res = await this.sender(item);
        } catch (err) {
          res = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }

        this.inFlight = null;

        // Drop the undo record for any failed save so Undo never tries to revert an unsaved mark.
        const stillLatest = this.latestSeqMap.get(item.rowId) === item.seq;
        const hasNewerQueued = this.queue.some((q) => q.rowId === item.rowId);
        if (!res.ok) {
          const ui = this.undoList.findIndex((u) => u.seq === item.seq && u.rowId === item.rowId);
          if (ui >= 0) {
            const dropped = this.undoList[ui];
            this.undoList.splice(ui, 1);
            // If a newer action on the same row chained on this failed mark's optimistic state,
            // point it back at the pre-failure mark so undoing it restores the real saved state.
            const nextUndo = this.undoList.slice(ui).find((u) => u.rowId === item.rowId && u.contract === dropped.contract);
            if (nextUndo && marksMatch(nextUndo.prevMark, dropped.appliedMark)) {
              nextUndo.prevMark = dropped.prevMark;
            }
            const nextQueued = this.queue.find((q) => q.rowId === item.rowId && !q.isUndo && q.mark.contract === dropped.contract);
            if (nextQueued && marksMatch(nextQueued.prevMark, dropped.appliedMark)) {
              nextQueued.prevMark = dropped.prevMark;
            }
          }
          // Only record failure banner if a newer action for the same row hasn't already superseded it.
          if (stillLatest && !hasNewerQueued) {
            this.failedMap.set(item.rowId, {
              seq: item.seq,
              rowId: item.rowId,
              snippet: item.snippet,
              kind: item.kind,
              mark: item.mark,
              error: res.error || "Could not save.",
              formUsed: item.formUsed,
              draftText: item.draftText,
              prevMark: item.prevMark,
              nextMark: item.nextMark,
            });
            // Restore latestSeq to the previous remaining undo record so chained undos stay valid.
            this.restoreLatestSeq(item.rowId);
          }
        }
        this.onDone?.(item, res);
        this.emit();
      }
    } finally {
      this.draining = false;
    }
  }
}
