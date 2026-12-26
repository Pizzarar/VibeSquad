import { getDraft, setDraft } from "./drafts";
import { foldTarget } from "./oneChatFoldReady";
import { showOneChat } from "./openOneChat";

/** What an empty Park starts the draft with. */
export const IDEA_STUB = "/idea ";

/** Focus a textarea with the caret after its text (a programmatic draft leaves it at 0, so typing would land before it). */
export function focusAtEnd(box: HTMLTextAreaElement, len = box.value.length): void {
  box.focus({ preventScroll: true });
  box.setSelectionRange(len, len);
}

let flashTimer: number | undefined;
let flashBox: HTMLTextAreaElement | undefined;

/** Brief ring on `box` so a kept draft's focus is not silent. A new flash replaces the previous one (no early clear of the new ring). */
function flashPark(box: HTMLTextAreaElement): void {
  if (flashTimer !== undefined) window.clearTimeout(flashTimer);
  if (flashBox?.dataset) delete flashBox.dataset.parkFlash;
  if (!box.dataset) return;
  box.dataset.parkFlash = "1";
  flashBox = box;
  flashTimer = window.setTimeout(() => { delete box.dataset.parkFlash; flashTimer = undefined; flashBox = undefined; }, 900);
}

export type FocusOneChatOpts = {
  /** Flash the box (an existing draft was kept). */
  flash?: boolean;
  /** Opt in to caret-at-end: wait until the box holds at least this many characters (React commit), then place the caret at the end. */
  minLen?: number;
  /** Place the caret at the end of the text. Only Park and prefill ask for it; other callers keep a plain focus. */
  atEnd?: boolean;
};

const FOCUS_WAIT_MS = 1500;
let nextFocusToken = 0;
const pendingFocus = new Map<number, number>();

/** True while a `focusOneChat` call is still waiting to focus the docked One Chat composer. */
export function oneChatFocusPending(): boolean {
  const now = Date.now();
  for (const [token, until] of pendingFocus) {
    if (until <= now) pendingFocus.delete(token);
  }
  return pendingFocus.size > 0;
}

/** Put the cursor in the docked One Chat once it is showing. With `targetId`, only while the chat is addressed to that agent. */
export function focusOneChat(targetId?: string, opts: FocusOneChatOpts = {}): void {
  const { flash = false, minLen = 0, atEnd = false } = opts;
  const started = Date.now();
  const token = ++nextFocusToken;
  pendingFocus.set(token, started + FOCUS_WAIT_MS);
  const done = () => { pendingFocus.delete(token); };
  const startActive = document.activeElement;
  // Focus is ours to take only while the user has not moved it somewhere else since the call.
  const free = (box: HTMLElement) => {
    const a = document.activeElement;
    return !a || a === box || a === startActive || a === document.body;
  };
  let focusedBox: HTMLTextAreaElement | undefined;
  let asked = false;
  let seenVisible = false;
  const tick = () => {
    // Only the docked One Chat counts, never an agent's own pane. Re-queried every tick: the box can remount while we wait.
    const panel = document.querySelector<HTMLElement>("#shell-v2-overlord-chat");
    const to = panel?.querySelector<HTMLElement>("[data-target-id]")?.dataset.targetId;
    const box = panel?.querySelector<HTMLTextAreaElement>(".composer textarea");
    const ready = !!box && !!to && (!targetId || to === targetId) && box.offsetParent !== null;
    const live = Date.now() - started < FOCUS_WAIT_MS;
    if (ready && box && box.checkVisibility?.({ visibilityProperty: true }) === false) {
      // Once the chat has been visible during this call, hiding it again means the user moved away (e.g., Back to page on a narrow window).
      if (seenVisible) return;
      if (!asked) { asked = true; showOneChat(); }
      if (live) window.setTimeout(tick, 20);
      else done();
      return;
    }
    if (ready && box) {
      seenVisible = true;
      // Once we focused this very box (a remounted box is a new node), a later tick never takes focus back, even if the user returned to where they started.
      // Keep waiting within the deadline so a Tab-return to this box still places the caret at the end of the committed draft.
      if (focusedBox === box && document.activeElement !== box) { if (live) window.setTimeout(tick, 20); else done(); return; }
      if (!atEnd) { done(); box.focus({ preventScroll: true }); return; }
      if (box.value.length < minLen) {
        if (!live) { done(); return; } // gave up: leave focus alone
        // Take focus once so early keystrokes land; the caret waits for the commit. Stop waiting if focus moved elsewhere.
        if (focusedBox !== box) {
          if (!free(box)) { done(); return; }
          box.focus({ preventScroll: true });
          focusedBox = box;
        }
        window.setTimeout(tick, 20);
        return;
      }
      done();
      if (!free(box)) return;
      focusAtEnd(box);
      if (flash) flashPark(box);
      return;
    }
    if (live) window.setTimeout(tick, 50);
    else done();
  };
  tick();
}

/** Prefill the right-side One Chat draft for the project Overlord and put the cursor there. Never sends. */
export function prefillOverlordChat(overlordId: string, context: string): void {
  const key = `${overlordId}:draft`;
  const draft = getDraft(key);
  const next = draft.trim() ? `${draft}\n${context}` : context;
  setDraft(key, next);
  focusOneChat(overlordId, { minLen: next.length, atEnd: true });
}

/** Empty "Park in Inbox": start an idea in the docked One Chat (`/idea ` in its draft, cursor there; `inView`: only if the composer is not scrolled away). False = no One Chat composer on screen. */
export function draftIdeaInOneChat(inView = false): boolean {
  const target = foldTarget("f11", inView);
  if (!target) return false;
  const key = `${target}:draft`;
  const draft = getDraft(key);
  const next = draft.trim() ? draft : IDEA_STUB;
  setDraft(key, next);
  // Wait until React has committed the new value into the box, else the caret is set on a stale (empty) value and lands at 0.
  focusOneChat(target, { flash: !!draft.trim(), minLen: next.length, atEnd: true }); // an existing draft is kept: flash the box so the focus is not silent
  return true;
}
