// Inline edit on a selection (Files editor, Ctrl+K): the prompt box, the per-file edit session and
// its inline Keep/Undo review. Pure parts are in src/inlineEditLogic.ts.
//
// Result detection: the file is read fresh at send time (the snapshot) and watched with
// a 1.5s poll of the VS fs route (no file-watch route yet). Every new modifiedAt re-reads it and diffs snapshot → current into
// hunks, so the review fills in while the agent works. The agent's status is watched too: when it
// stops running, one last read settles it, and if the file still equals the snapshot the session says
// the agent finished without touching it. The watch stays on until the session is dismissed, so a
// late write still shows up.
//
// One Chat fold (idea-3240 F6, flag vs.onechat.fold.f6, default ON): with One Chat on screen there is no
// prompt box. Ctrl+K puts the same message in the One Chat draft and opens the session as `drafted`; the
// owner's Send there (seen in the pending-send store) starts the watch above.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getPaseoState, sendMessage, subscribePaseo, usePaseo } from "./paseo";
import { DEMO } from "./demoFlag";
import { vsReadFile, vsWatchFile, vsWriteFile } from "./vsFiles";
import { getPanes } from "./panes";
import { cleanTitle } from "./ui";
import { openRightDockTab } from "./RightDock";
import { undoHunk, undoHunks, type Hunk } from "./hunkUndo";
import { getDraft } from "./drafts";
import { getPending, subscribePending } from "./pendingSend";
import { prefillOverlordChat } from "./prefillOverlordChat";
import { buildInlineEditPrompt, diffHunks, EDIT_SLOT, editHead, editTargets, hunkStats, pathForAgent, rangeLabel, sliceLines, snapshotHunkKey, type LineRange } from "./inlineEditLogic";

type Phase = "pending" | "changed" | "untouched" | "error";

export type InlineSession = {
  /** Unique per edit: a new Ctrl+K on the same file replaces the session, and late async work for the old one is dropped. */
  id: number;
  cwd: string;
  path: string;
  agentId: string;
  agentTitle: string;
  range: LineRange;
  sent: string;
  snapshot: string;
  current: string;
  currentMtime: string;
  phase: Phase;
  /** Still a One Chat draft: nothing was sent, so a change to the file isn't the agent's. */
  drafted: boolean;
  agentDone: boolean;
  /** The user undid back to the snapshot (so "untouched" doesn't mean the agent skipped it). */
  undone: boolean;
  error: string;
  busy: boolean;
  kept: Set<string>;
};

const MAX_BYTES = 2 * 1024 * 1024;
const sessions = new Map<string, InlineSession>();
const teardowns = new Map<string, () => void>();
const listeners = new Set<() => void>();
const keyOf = (cwd: string, path: string) => JSON.stringify([cwd, path]);
let nextId = 1;

/** True while session `id` is still the one shown for `key` (not dismissed or replaced). */
const alive = (key: string, id: number) => sessions.get(key)?.id === id;

function patch(key: string, id: number, p: Partial<InlineSession>) {
  const s = sessions.get(key);
  if (!s || s.id !== id) return;
  sessions.set(key, { ...s, ...p });
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useInlineSession(cwd: string, path: string | null): InlineSession | null {
  return useSyncExternalStore(subscribe, () => (path ? sessions.get(keyOf(cwd, path)) ?? null : null));
}

export function dismissInlineEdit(cwd: string, path: string) {
  const key = keyOf(cwd, path);
  teardowns.get(key)?.();
  teardowns.delete(key);
  sessions.delete(key);
  listeners.forEach((l) => l());
}

async function readText(cwd: string, path: string): Promise<{ text: string; mtime: string }> {
  const r = await vsReadFile(cwd, path, MAX_BYTES + 1);
  if (r.size > MAX_BYTES) throw new Error("File too large for inline edit");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.bytes); }
  catch { throw new Error("Not UTF-8 text: inline edit can't diff this file"); }
  return { text, mtime: r.modifiedAt };
}

/** Re-reads the file and moves the session to changed / pending / untouched. */
async function refresh(key: string, id: number) {
  const s = sessions.get(key);
  if (!s || s.id !== id) return;
  try {
    const { text, mtime } = await readText(s.cwd, s.path);
    const cur = sessions.get(key);
    if (!cur || cur.id !== id) return;
    if (cur.drafted) {
      // Not sent yet: this edit is someone else's. Move the baseline so the review never blames the agent for it.
      if (text !== cur.snapshot) patch(key, id, { snapshot: text, current: text, currentMtime: mtime, error: "The file changed after this was drafted. Check the quoted lines in One Chat before you send." });
      return;
    }
    const changed = text !== cur.snapshot;
    patch(key, id, { current: text, currentMtime: mtime, phase: changed ? "changed" : cur.agentDone ? "untouched" : "pending", ...(changed ? { error: "" } : {}) });
  } catch (e) {
    patch(key, id, { phase: "error", error: e instanceof Error ? e.message : String(e) });
  }
}

type EditOpts = { cwd: string; path: string; agentId: string; agentRel: string; agentTitle: string; range: LineRange; instruction: string; viewText: string };

/** Reads the baseline and opens the session with its file and agent watches. A string = refused, null = a newer edit won. */
async function openSession(opts: EditOpts, drafted: boolean): Promise<string | null | { key: string; id: number; sent: string; offs: (() => void)[]; settleSoon: () => void }> {
  const { cwd, path, range } = opts;
  const key = keyOf(cwd, path);
  dismissInlineEdit(cwd, path);
  let snap = { text: opts.viewText, mtime: "" };
  if (!DEMO) {
    try { snap = await readText(cwd, path); }
    catch (e) { return e instanceof Error ? e.message : String(e); }
    if (snap.text !== opts.viewText) return "The file changed on disk since it was opened here. Reopen it and select again.";
  }
  const sent = buildInlineEditPrompt(opts.agentRel, range, opts.instruction, sliceLines(snap.text, range));
  // Another Ctrl+K on this file may have started while the snapshot was read: the newer one wins.
  if (sessions.has(key)) return null;
  const id = nextId++;
  sessions.set(key, {
    id, cwd, path, agentId: opts.agentId, agentTitle: opts.agentTitle, range, sent,
    snapshot: snap.text, current: snap.text, currentMtime: snap.mtime,
    phase: "pending", drafted, agentDone: false, undone: false, error: "", busy: false, kept: new Set(),
  });
  listeners.forEach((l) => l());
  const offs: (() => void)[] = [];
  if (DEMO) return { key, id, sent, offs, settleSoon: () => {} };

  teardowns.set(key, () => offs.forEach((f) => f()));
  let released = false;
  offs.push(() => { released = true; });
  // The VS server's fs/watch long-poll replaces the old 1.5 s read poll: it fires only when the file changes on disk.
  // A dismissed, replaced or failed session stops reacting; refresh() reads once and settles the phase (a deleted file errors there).
  offs.push(vsWatchFile(cwd, path, () => {
    const cur = sessions.get(key);
    if (released || !cur || cur.id !== id || cur.phase === "error") return;
    void refresh(key, id);
  }));

  // The agent stopping is the other signal: settle once it has run and stopped.
  let sawRunning = false;
  const check = () => {
    const a = getPaseoState().agents.get(opts.agentId);
    const s = sessions.get(key);
    if (!s || s.id !== id || s.agentDone || s.drafted) return;
    if (a?.status === "running") { sawRunning = true; return; }
    if (sawRunning || !a) {
      patch(key, id, { agentDone: true });
      void refresh(key, id);
    }
  };
  offs.push(subscribePaseo(check));
  // An agent that finished before the store ever showed it running still settles. Counted from the
  // send settling, so a slow send can't be mistaken for "finished without touching".
  const settleSoon = () => {
    const t = setTimeout(() => { sawRunning = true; check(); }, 15_000);
    offs.push(() => clearTimeout(t));
    check();
  };
  return { key, id, sent, offs, settleSoon };
}

/**
 * Snapshots the file, starts watching it and the agent, then sends the prompt through the composer's
 * send path. `viewText` is what the user selected in; if the disk copy differs the edit is refused.
 */
export async function startInlineEdit(opts: EditOpts): Promise<string | null> {
  const s = await openSession(opts, false);
  if (s === null || typeof s === "string") return s;
  if (DEMO) return null;
  const { key, id, sent, offs, settleSoon } = s;
  try {
    await sendMessage(opts.agentId, sent);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // A timeout only means the daemon didn't confirm in time; a busy daemon often still delivers, so keep watching.
    if (!/timeout/i.test(msg)) {
      patch(key, id, { phase: "error", error: `Not sent: ${msg}` });
      offs.forEach((f) => f()); // nothing is coming: stop the poll and the agent watch
      return null;
    }
    patch(key, id, { error: "The daemon was slow to confirm the send; still watching the file." });
  }
  if (alive(key, id)) settleSoon();
  return null;
}

// ---- One Chat fold ------------------------------------------------------------------------------

/** Whether this shell has the docked One Chat at all (Classic and phone don't: they keep the prompt box). */
export const oneChatHere = (): boolean => !!document.querySelector(".shell-v2-right-stack");

/** Opens a folded or minimized One Chat and returns its recipient's id, or null when it has none. */
export async function openOneChat(): Promise<string | null> {
  const panel = () => document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
  if (!panel()) document.querySelector<HTMLButtonElement>('.shell-v2-right-toggle[aria-expanded="false"]')?.click();
  for (let i = 0; i < 20 && !panel(); i++) await new Promise((r) => setTimeout(r, 25));
  panel()?.querySelector<HTMLButtonElement>(':scope > header button[aria-expanded="false"]')?.click();
  return panel()?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId ?? null;
}

/** Selects the last "[what should change]" once the draft is in the One Chat box, so typing replaces it. */
function selectSlot() {
  const started = Date.now();
  const tick = () => {
    const box = document.querySelector<HTMLTextAreaElement>("#shell-v2-overlord-chat .composer textarea");
    const at = box?.value.lastIndexOf(EDIT_SLOT) ?? -1;
    if (box && at >= 0 && box.offsetParent !== null) {
      box.focus({ preventScroll: true });
      box.setSelectionRange(at, at + EDIT_SLOT.length);
      box.scrollIntoView({ block: "nearest", inline: "nearest" }); // in a lane One Chat can open below the fold
    } else if (Date.now() - started < 1500) window.setTimeout(tick, 50);
  };
  tick();
}

/** Ctrl+K with the fold on: the edit goes to the One Chat draft, never sent from here. Returns why not, or null. */
export async function draftInlineEdit(opts: { cwd: string; path: string; range: LineRange; viewText: string }): Promise<string | null> {
  const agentId = await openOneChat();
  const agent = agentId ? getPaseoState().agents.get(agentId) : undefined;
  if (!agentId || !agent) return "One Chat has no one to send this to. Start the Overlord there, then try again.";
  const { range } = opts;
  const open = sessions.get(keyOf(opts.cwd, opts.path));
  // Ctrl+K again on lines that are already drafted: back to the draft, not a second copy.
  if (open?.drafted && open.agentId === agentId && open.sent === buildInlineEditPrompt(pathForAgent(agent.cwd, opts.cwd, opts.path), range, EDIT_SLOT, sliceLines(opts.viewText, range))
    && getDraft(`${agentId}:draft`).includes(editHead(open.sent))) { selectSlot(); return null; }
  const s = await openSession({ ...opts, agentId, agentRel: pathForAgent(agent.cwd, opts.cwd, opts.path), agentTitle: cleanTitle(agent.title), instruction: EDIT_SLOT }, true);
  if (s === null || typeof s === "string") return s;
  const { key, id, sent, offs, settleSoon } = s;
  const head = editHead(sent);
  const before = new Set(getPending().map((p) => p.id));
  let sendId = "";
  let settled = false;
  const onPending = () => {
    const p = getPending().find((x) => (sendId ? x.id === sendId : x.agentId === agentId && !before.has(x.id) && x.text.includes(head)));
    if (p && !sendId) {
      sendId = p.id;
      patch(key, id, { drafted: false, sent: p.text, error: "" });
    }
    // Delivered, or already matched to the chat's own copy and dropped. A failed send stays in One Chat with its own Retry, so keep watching.
    if (sendId && !settled && (!p || p.delivered)) { settled = true; settleSoon(); }
  };
  offs.push(subscribePending(onPending));
  prefillOverlordChat(agentId, sent);
  selectSlot();
  return null;
}

async function undoInline(key: string, hunks: Hunk[]) {
  const s = sessions.get(key);
  if (!s || !hunks.length) return;
  const id = s.id;
  if (DEMO) { patch(key, id, { error: "Undo isn't available in demo mode" }); return; }
  patch(key, id, { busy: true, error: "" });
  try {
    const { text, mtime } = await readText(s.cwd, s.path);
    // Dismissed or replaced while reading: these hunks belong to an old edit, so write nothing.
    if (!alive(key, id)) return;
    const r = hunks.length === 1 ? undoHunk(text, hunks[0]) : undoHunks(text, hunks);
    if (!r.ok) { patch(key, id, { error: r.error }); return; }
    // vsWriteFile resolves (doesn't throw) on a stale or failed write, so check the status.
    const w = await vsWriteFile(s.cwd, s.path, r.content, mtime);
    if (w?.status === "conflict") { patch(key, id, { error: "Not undone: the file changed on disk while undoing. Try again." }); return; }
    if (w?.status === "error") { patch(key, id, { error: `Not undone: ${w.error ?? "write failed"}` }); return; }
    const cur = sessions.get(key);
    if (!cur || cur.id !== id) return;
    const back = r.content === cur.snapshot;
    patch(key, id, { current: r.content, currentMtime: w?.modifiedAt ?? cur.currentMtime, undone: cur.undone || back, phase: back ? (cur.agentDone ? "untouched" : "pending") : "changed" });
  } catch (e) {
    patch(key, id, { error: e instanceof Error ? e.message : String(e) });
  } finally {
    patch(key, id, { busy: false });
  }
}

// ---- prompt box ---------------------------------------------------------------------------------

/** The active pane's agent (the default edit target), as the palette's navigation reads it. */
function activePaneAgentId(): string | null {
  const s = getPanes();
  return (s.split && s.activePane === "right" ? s.rightActiveId : s.leftActiveId) ?? null;
}

export function InlineEditBox({ cwd, path, range, viewText, top, onClose }: { cwd: string; path: string; range: LineRange; viewText: string; top: number; onClose: () => void }) {
  const { agents } = usePaseo();
  const targets = useMemo(
    () => editTargets([...agents.values()].map((a) => ({ id: a.id, cwd: a.cwd, title: cleanTitle(a.title), archivedAt: a.archivedAt, status: a.status })), cwd, path, activePaneAgentId()),
    [agents, cwd, path],
  );
  const [agentId, setAgentId] = useState("");
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const target = targets.find((t) => t.id === agentId) ?? targets[0];

  const submit = async () => {
    if (!text.trim() || !target || busy) return;
    setBusy(true);
    setErr("");
    const e = await startInlineEdit({ cwd, path, agentId: target.id, agentRel: target.rel, agentTitle: target.title, range, instruction: text, viewText });
    setBusy(false);
    if (e) setErr(e);
    else onClose();
  };

  return (
    <div className="inline-edit-box" data-testid="inline-edit-box" style={{ top }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="inline-edit-box-head">
        <span>Edit {rangeLabel(range)}</span>
        {targets.length > 0 && (
          <select data-testid="inline-edit-agent" value={target?.id ?? ""} onChange={(e) => setAgentId(e.target.value)} title="Agent that makes the edit">
            {targets.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        )}
      </div>
      {targets.length === 0 ? (
        <div className="muted small" data-testid="inline-edit-no-agent">No live agent works in a folder that holds this file.</div>
      ) : (
        <textarea
          autoFocus
          data-testid="inline-edit-input"
          className="inline-edit-input"
          rows={2}
          value={text}
          placeholder="What should change? Enter sends, Esc cancels"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
            else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
          }}
        />
      )}
      <div className="inline-edit-box-foot">
        {err && <span className="stat-alert small" data-testid="inline-edit-error">{err}</span>}
        <span className="spacer" />
        <button className="btn ghost small" onClick={onClose}>Cancel</button>
        <button className="btn ok small" data-testid="inline-edit-send" disabled={!text.trim() || !target || busy} onClick={() => void submit()}>{busy ? "Sending…" : "Send"}</button>
      </div>
    </div>
  );
}

// ---- review -------------------------------------------------------------------------------------

const LINE_CLS: Record<string, string> = { add: "diff-add", remove: "diff-remove", header: "diff-header", context: "" };

export function InlineEditReview({ session: s }: { session: InlineSession }) {
  const key = keyOf(s.cwd, s.path);
  const hunks = useMemo(() => diffHunks(s.snapshot, s.current), [s.snapshot, s.current]);
  const live = hunks.filter((h) => !s.kept.has(snapshotHunkKey(s.path, h)));
  const stats = hunkStats(live); // what is still to review, not what was already kept
  const keep = (hs: Hunk[]) => patch(key, s.id, { kept: new Set([...s.kept, ...hs.map((h) => snapshotHunkKey(s.path, h))]) });
  const [showSent, setShowSent] = useState(false);
  const headRef = useRef<HTMLDivElement>(null);
  // A drafted edit leaves its Keep/Undo status in a panel that can be clipped below the editor; bring it into view.
  useEffect(() => { if (s.drafted) headRef.current?.scrollIntoView?.({ block: "nearest" }); }, [s.drafted, s.id]);
  const status =
    s.drafted && s.phase === "pending" ? "In One Chat, not sent yet. Changes show here after you send it."
    : s.phase === "pending" ? `${s.agentTitle} is working…`
    : s.phase === "untouched" ? (s.undone ? "All changes undone." : `${s.agentTitle} finished without touching this file.`)
    : s.phase === "error" ? s.error
    : live.length ? `${live.length} change${live.length === 1 ? "" : "s"} to review (+${stats.add} −${stats.del})`
    : s.agentDone ? "Nothing left to review." : "Nothing left to review yet; the agent is still working.";

  return (
    <div className={`inline-edit-review phase-${s.phase}`} data-testid="inline-edit-review" data-phase={s.phase} data-drafted={s.drafted || undefined}>
      <div className="inline-edit-review-head" ref={headRef}>
        <span className="inline-edit-tag">✎ {rangeLabel(s.range)}</span>
        <span className="inline-edit-status" data-testid="inline-edit-status">{s.phase === "pending" && !s.drafted && <span className="inline-edit-spin" />}{status}</span>
        <span className="spacer" />
        {live.length > 1 && (
          <>
            <button className="btn ghost small" data-testid="inline-edit-keep-all" disabled={s.busy} onClick={() => keep(live)}>Keep all</button>
            <button className="btn ghost small" data-testid="inline-edit-undo-all" disabled={s.busy} onClick={() => void undoInline(key, live)}>Undo all</button>
          </>
        )}
        <button className="btn ghost small" data-testid="inline-edit-open-changes" onClick={() => openRightDockTab("Changes")} title="Review the whole working-tree diff">Open in Changes</button>
        <button className="btn ghost small" data-testid="inline-edit-sent-toggle" onClick={() => setShowSent((v) => !v)} title={s.drafted ? "The message drafted in One Chat" : "The message sent to the agent"}>{showSent ? "Hide prompt" : "Prompt"}</button>
        <button className="btn ghost small" data-testid="inline-edit-dismiss" onClick={() => dismissInlineEdit(s.cwd, s.path)} title="Close this review (changes stay in the file)">✕</button>
      </div>
      {s.error && s.phase !== "error" && <div className="stat-alert small" data-testid="inline-edit-review-error">{s.error}</div>}
      {showSent && <pre className="inline-edit-sent" data-testid="inline-edit-sent">{s.sent}</pre>}
      {s.phase === "changed" && live.length > 0 && (
        <div className="inline-edit-hunks">
          {live.map((h) => {
            const k = snapshotHunkKey(s.path, h);
            return (
              <div key={k} data-testid="inline-edit-hunk">
                {h.lines.map((l, i) =>
                  l.type === "header" ? (
                    <div key={i} className="diff-line diff-header changes-hunk-head">
                      <code>{l.content}</code>
                      <span className="spacer" />
                      <button className="btn ghost small" data-testid="inline-edit-hunk-keep" disabled={s.busy} onClick={() => keep([h])} title="Keep this change">Keep</button>
                      <button className="btn ghost small" data-testid="inline-edit-hunk-undo" disabled={s.busy} onClick={() => void undoInline(key, [h])} title="Write the reverse of this change to the file">Undo</button>
                    </div>
                  ) : (
                    <div key={i} className={`diff-line ${LINE_CLS[l.type] ?? ""}`}><code>{l.content}</code></div>
                  ),
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Ref helper: the latest value without re-running effects. */
export function useLatest<T>(v: T) {
  const r = useRef(v);
  r.current = v;
  return r;
}

/** Keeps the Files view in step with the session's latest read of the file. */
export function useSessionContent(s: InlineSession | null, apply: (text: string, mtime: string) => void) {
  const applyRef = useLatest(apply);
  useEffect(() => {
    if (s && s.currentMtime) applyRef.current(s.current, s.currentMtime);
  }, [s?.current, s?.currentMtime]); // eslint-disable-line react-hooks/exhaustive-deps
}
