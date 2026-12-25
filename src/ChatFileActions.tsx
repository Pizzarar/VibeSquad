import { useEffect, useId, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { usePhoneBackLayer } from "./phoneBack";
import { createPortal } from "react-dom";
import { closeContextMenuWithin, type CtxItem } from "./CommandPalette";
import { conference } from "./conferenceRoomClient";
import { DEMO } from "./demoFlag";
import { getPaseoState } from "./paseo";
import { teamForAgent } from "./teams";
import { getDeviceRole, getLocalReadOnly } from "./userName";
import { vsReadFile } from "./vsFiles";
import { showPinToast } from "./PinIdeas";
import { CWD_ATTR, FILE_ATTR, isAttachableRel, isHiddenRel } from "./literalPath";
import {
  attachToRoom, captureGuard, decodeDocText, guardDrift, MAX_DOC_BYTES, readForDownload, roomOptions, safeDocName, tokenReason, type ActionGuard, type AttachContext,
} from "./chatFileActionsLogic";

/**
 * Chat file actions. Rows only DISPATCH: the menu entry reads the literal path the renderer stamped (literalPath.ts) and calls
 * into the module-level store below. The Attach dialog, its busy/error state and its focus-return target live in that store
 * (rendered once by <ChatFileDialogHost/> at the app root), keyed by agent + message + path, so a row unmounting when the
 * Timeline regroups tool rows never touches them. The only thing that ends a request is its PANE going away or being hidden.
 */

export const PANE_SEL = ".timeline-col";
const shown = (el: Element | null | undefined): el is Element => {
  if (!el?.isConnected) return false;
  const cv = (el as Element & { checkVisibility?: (o?: object) => boolean }).checkVisibility;
  return cv ? cv.call(el, { visibilityProperty: true }) : (el as HTMLElement).getClientRects().length > 0;
};
export const paneShown = shown;

/** What one menu entry captured. Plain data: no component state. */
type Req = { key: string; agentId: string; rel: string; name: string; cwd: string; msg: string; pane: Element; trigger: Element; guard: ActionGuard };
type Attach = Req & { text: string; squad: string; rooms: { id: string; label: string }[] | null; error: string };

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// While the Attach modal is open EVERY keyboard event is swallowed in the window capture phase (registered at import, so it
// runs before any app-level shortcut). Default actions still happen; only the modal's own handler sees the key.
let modalKey: ((e: KeyboardEvent) => void) | null = null;
if (typeof window !== "undefined") {
  for (const type of ["keydown", "keyup", "keypress"] as const) {
    window.addEventListener(type, (e) => {
      if (!modalKey) return;
      e.stopImmediatePropagation();
      if (type === "keydown") modalKey(e as KeyboardEvent);
    }, true);
  }
}

/** Live context of the source agent: workspace + squad from the agent record, permission from the live access store. */
function liveCtx(agentId: string): Partial<AttachContext> {
  const agent = getPaseoState().agents.get(agentId);
  if (!agent) return { agentId: "", squad: "", cwd: "", allowed: false }; // agent gone: every guard check fails closed
  let squad = "";
  try { squad = teamForAgent(agent).team.id; } catch { squad = ""; }
  return { agentId, squad: squad.startsWith("_") ? "" : squad, cwd: agent.cwd || "", allowed: getDeviceRole() === "owner" && !getLocalReadOnly() };
}

/** Why an action must not touch anything now ("" = go): the pane must still be on screen, then agent/cwd/squad/permission. */
function sourceReason(r: Req, g: ActionGuard): string {
  if (!shown(r.pane)) return "The source chat is hidden or gone. Reopen the menu from the file link.";
  return guardDrift(g, liveCtx(r.agentId));
}

// ── one stable store for the dialog ──
type Store = { att: Attach | null; room: string; busy: boolean };
let store: Store = { att: null, room: "", busy: false };
const subs = new Set<() => void>();
const setStore = (p: Partial<Store>) => { store = { ...store, ...p }; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const getStore = () => store;
let seq = 0;
let abort: AbortController | null = null;
let busyFlag = false;

const esc = (s: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&"));

/** The active chat's navigation control (the on-state agent/lane button): where focus goes when no pane is visible at all. */
const NAV_SEL = '[data-testid][aria-current="true"], button[aria-current="true"], [aria-current="page"]';

/**
 * Where focus goes after the dialog closes: the invoking control, else the same file link inside the same message row, else that
 * row, else (row regrouped away) the collapsed tool-group control that now holds the row's sequence, else the pane, else the
 * active chat navigation control. The path is never searched pane-wide: another occurrence of the file is another message's link.
 */
function restoreFocus(r: Req) {
  setTimeout(() => {
    const ok = (e: Element | null): e is HTMLElement => !!e && shown(e) && !!(e as HTMLElement).focus;
    let t: HTMLElement | null = ok(r.trigger) && shown(r.pane) ? (r.trigger as HTMLElement) : null;
    if (!t && shown(r.pane)) {
      const row = r.msg ? r.pane.querySelector<HTMLElement>(`[data-vs-msg="${esc(r.msg)}"]`) : null;
      if (row) {
        const same = row.querySelector<HTMLElement>(`[${FILE_ATTR}="${esc(r.rel)}"]`);
        t = ok(same) ? same : ok(row) ? row : null;
      } else {
        const grp = r.msg ? r.pane.querySelector<HTMLElement>(`[data-vs-run~="${esc(r.msg)}"]`) : null;
        t = ok(grp) ? grp : null;
      }
      if (!t) t = ok(r.pane) ? (r.pane as HTMLElement) : null;
    }
    if (!t) t = [...document.querySelectorAll<HTMLElement>(PANE_SEL)].find((p) => shown(p)) ?? null;
    if (!t) t = [...document.querySelectorAll<HTMLElement>(NAV_SEL)].find((n) => ok(n)) ?? null;
    if (t && !t.matches("a[href],button,input,select,textarea,[tabindex]")) t.setAttribute("tabindex", "-1");
    t?.focus();
  }, 0);
}

function closeDialog() {
  seq++;
  abort?.abort();
  const cur = store.att;
  busyFlag = false;
  setStore({ att: null, busy: false });
  if (cur) restoreFocus(cur);
}

/** A pane went away (unmounted or hidden): its dialog closes, its menu closes, and nothing it captured can still act. */
export function paneGone(pane: Element) {
  closeContextMenuWithin(pane);
  if (store.att?.pane === pane) closeDialog();
}

/** Timeline hook: reports the pane's removal or hiding (responsive split drawers hide by CSS and stay mounted). */
export function usePaneGuard(ref: RefObject<Element | null>) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { if (!shown(el)) paneGone(el); }) : null;
    ro?.observe(el);
    return () => { ro?.disconnect(); paneGone(el); };
  }, [ref]);
}

async function download(r: Req) {
  const g = r.guard;
  try {
    const early = sourceReason(r, g);
    if (early) throw new Error(early);
    const out = await readForDownload((c, p, m, sig) => vsReadFile(c, p, m, sig, "download", { agentId: r.agentId }), g.cwd, r.rel, r.name, DEMO);
    const late = sourceReason(r, g);
    if (late) throw new Error(late);
    const url = URL.createObjectURL(new Blob([out.bytes as BlobPart], { type: out.mime }));
    const a = document.createElement("a");
    a.href = url;
    a.download = out.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    showPinToast(`Download failed: ${errText(e)}`);
  }
}

async function openAttach(r: Req) {
  if (busyFlag) return; // a submit is in flight: never start a second flow over it
  const my = ++seq;
  abort?.abort();
  const ac = (abort = new AbortController());
  const stale = () => my !== seq || ac.signal.aborted;
  const base: Attach = { ...r, text: "", squad: "", rooms: null, error: "" };
  setStore({ att: base, room: "" });
  const check = () => { const why = sourceReason(r, r.guard); if (why) throw new Error(why); };
  try {
    if (DEMO) throw new Error("Attaching isn't available in demo mode");
    check();
    const read = await vsReadFile(r.guard.cwd, r.rel, MAX_DOC_BYTES + 1, ac.signal, "attach", { agentId: r.agentId });
    if (stale()) return;
    check();
    const text = decodeDocText(read.bytes);
    const { rooms } = await conference.list(r.guard.squad, ac.signal);
    if (stale()) return;
    check();
    const opts = roomOptions(rooms);
    setStore({ att: { ...base, text, squad: r.guard.squad, rooms: opts, error: opts.length ? "" : "No idle Conference room in this squad. Create one in the Conference Room first." } });
  } catch (e) {
    if (!stale()) setStore({ att: { ...base, error: errText(e) } });
  }
}

async function submitAttach() {
  const { att, room } = store;
  if (!att || !att.rooms || busyFlag || !room) return;
  const ids = att.rooms.map((x) => x.id);
  const why = sourceReason(att, att.guard) || (!ids.includes(room) ? "Choose a Conference room." : "");
  if (why) { setStore({ att: { ...att, error: why } }); return; }
  busyFlag = true;
  setStore({ busy: true });
  const my = seq;
  let dispatched = false; // true once the pre-POST guard passed: from here the write is out and outlives the dialog
  try {
    await attachToRoom(conference, room, ids, att.name, att.text, att.squad, () => {
      const w = tokenReason(my, seq) || sourceReason(att, att.guard);
      if (!w) dispatched = true;
      return w;
    });
    if (my !== seq) { if (dispatched) showPinToast(`Attached ${att.name} to the Conference room.`); return; }
    showPinToast(`Attached ${att.name} to the Conference room. The next Pitch sends it to every seat's provider.`);
    closeDialog();
  } catch (e) {
    if (my === seq) setStore({ att: { ...att, error: errText(e) } });
    else if (dispatched) showPinToast(`Attach failed: ${errText(e)}`);
  } finally {
    if (my === seq) {
      busyFlag = false;
      setStore({ busy: false });
      queueMicrotask(() => (document.querySelector('[data-testid="chat-file-attach-room"]') as HTMLElement | null)?.focus());
    }
  }
}

/** Test seam: the dialog store's current state. */
export const _chatFileStore = () => ({ ...store, busyFlag });

/**
 * Context-menu entries for the stamped file link under `el` ([] when there is none). A plain function, not a hook: no row owns
 * any state. The captured pane (not the link) is what must stay visible when the entry runs, so regrouping the link is harmless.
 */
export function fileActionItems(agentId: string, el: Element | null): CtxItem[] {
  const hit = el?.closest?.(`[${FILE_ATTR}]`) ?? null;
  const rel = hit?.getAttribute(FILE_ATTR) ?? "";
  const cwd = hit?.getAttribute(CWD_ATTR) ?? "";
  const pane = hit?.closest(PANE_SEL) ?? null;
  if (!hit || !rel || !cwd || !pane) return [];
  if (isHiddenRel(rel)) return []; // the guarded read refuses hidden paths and Attach excludes them: no menu, preview link still works
  const msg = hit.closest("[data-vs-msg]")?.getAttribute("data-vs-msg") ?? "";
  const live = liveCtx(agentId);
  const mk = (needsPermission: boolean): Req => ({
    key: `${agentId}\0${msg}\0${rel}`, agentId, rel, cwd, msg, pane, trigger: hit, name: rel.slice(rel.lastIndexOf("/") + 1),
    guard: captureGuard(live, { needsPermission, needsSquad: needsPermission, cwd }),
  });
  const go = (needsPermission: boolean, f: (r: Req) => void) => () => {
    const r = mk(needsPermission);
    const why = shown(pane) ? "" : "The source chat is hidden or gone.";
    if (why) showPinToast(`Not done: ${why}`); else f(r);
  };
  const out: CtxItem[] = [{ label: "Download", separatorBefore: true, run: go(false, (r) => void download(r)) }];
  if (live.allowed && isAttachableRel(rel)) out.push({ label: "Attach to Conference room…", run: go(true, (r) => void openAttach(r)) });
  return out;
}

/** The one Attach dialog. Mount once, above every timeline row. */
export function ChatFileDialogHost(): ReactNode {
  const { att, room, busy } = useSyncExternalStore(subscribe, getStore, getStore);
  const ready = !!att?.rooms?.length;
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const isOpen = !!att;
  usePhoneBackLayer(isOpen, () => {
    if (busyFlag) return false;
    closeDialog();
  });
  useLayoutEffect(() => {
    const d = dialogRef.current;
    if (isOpen && d && !d.open) d.showModal();
  }, [isOpen]);
  useLayoutEffect(() => {
    if (!isOpen || busyFlag) return;
    (dialogRef.current?.querySelector("[data-cfa-focus]") as HTMLElement | null)?.focus();
  }, [isOpen, ready]);
  useEffect(() => { if (busy) dialogRef.current?.focus(); }, [busy]);
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { if (!busyFlag) closeDialog(); return; } // swallowed while a submit is in flight
      if (e.key !== "Tab") return;
      const d = dialogRef.current;
      if (!d) return;
      const f = Array.from(d.querySelectorAll<HTMLElement>("select, button, input, textarea, [href], [tabindex]:not([tabindex='-1'])")).filter((x) => !(x as HTMLButtonElement).disabled);
      if (!f.length) { e.preventDefault(); d.focus(); return; }
      const first = f[0], last = f[f.length - 1], at = document.activeElement;
      if (e.shiftKey && (at === first || at === d)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    };
    modalKey = onKey;
    return () => { if (modalKey === onKey) modalKey = null; };
  }, [isOpen]);
  // Never leave a stale modal if the host itself goes away.
  useEffect(() => () => { if (store.att) closeDialog(); }, []);
  if (!att) return null;
  return createPortal(
    // Native modal <dialog> (showModal): the rest of the page is inert, so Tab stays inside; Escape is handled above.
    <dialog className="cfa-dialog" tabIndex={-1} ref={dialogRef} aria-labelledby={titleId} aria-busy={busy || undefined} data-testid="chat-file-attach-dialog" onCancel={(e) => e.preventDefault()} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
     <div className="modal-back" onMouseDown={(e) => { e.stopPropagation(); if (!busy) closeDialog(); }} onClick={(e) => e.stopPropagation()} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}>
      <div className="modal files-dialog" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head"><span id={titleId}>Attach to Conference room</span></div>
        <div className="modal-body">
          <div className="muted small files-dialog-where">{att.name} · {att.rel}</div>
          {!att.rooms && !att.error && <div role="status" className="muted small">Reading file…</div>}
          {ready && (
            <>
              <label className="small">Conference room{" "}
                <select data-cfa-focus value={room} onChange={(e) => setStore({ room: e.target.value })} disabled={busy} data-testid="chat-file-attach-room">
                  <option value="">Choose a room…</option>
                  {att.rooms!.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                </select>
              </label>
              <div className="muted small">The next Pitch sends this file's text to every seat's provider. Don't attach secrets.</div>
            </>
          )}
        </div>
        <div className="modal-foot">
          {att.error && <span className="stat-alert small" role="alert" data-testid="chat-file-attach-error">{att.error}</span>}
          <button className="btn ghost" onClick={closeDialog} disabled={busy} data-cfa-focus={ready ? undefined : ""}>Cancel</button>
          <button className="btn ok" data-testid="chat-file-attach-confirm" onClick={() => void submitAttach()} disabled={busy || !ready || !room}>{busy ? "Attaching…" : "Attach"}</button>
        </div>
      </div>
     </div>
    </dialog>,
    document.body,
  );
}
