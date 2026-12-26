import { dispatchAnswerBatch, type DecisionItem } from "./BoringDecisionDesk";
import type { InboxCard } from "./types";
import { formatObjectRef } from "./objectRef";
import { resolvePaletteDestination, routePaletteAsk, type PaletteTarget } from "./paletteRouting";
import { hubPinForSquad, isLive, isRemovedLane } from "./pins";
import { sendMessage } from "./paseo";
import { mergeArchivedMembers, useArchivedQuery } from "./archivedQuery";
import { draftContextPrefix, draftInOneChat, oneChatOnScreen, paletteFoldOn } from "./paletteOneChat";
import { resolveRightChatTarget } from "./skyZonesLogic";
import { chooseFallbackChat } from "./overlordFallbackChoice";
import { openBlueprint } from "./blueprintNavigation";
import { openDarkroom } from "./darkroomNavigation";
import { clampCtxMenu, rootZoom } from "./pinMenuPlace";
import { isStorybookMissing, openStorybook, useStorybookProbes } from "./StorybookView";
import { paletteWindow } from "./paletteWindow";
import { useSkin } from "./useSkin";
import { navigateFromPhoneLayersToUrl, usePhoneBackLayer } from "./phoneBack";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { LaneStageBadges, useLaneStages } from "./LaneStageBadges";
import { runnerFetchTimeline } from "./runnerBridge";
import { DEMO } from "./demoFlag";
import { clearCtxAnchor, ctxTabAction, markCtxAnchor, rememberCtxAnchor, restoreFocusReturn, scrollClosesCtxMenu } from "./ctxMenuLogic";
import { getPanes, openAgent, subscribePanes } from "./panes";
import { AGENT_TYPE_LABEL, UNASSIGNED, getTeams, type FolderDef, type Member, type TeamDef, type TeamView } from "./teams";
import { setCrunchMode, setLaneCrunchMode } from "./CrunchToggle";
import { getCurrentSquadId } from "./currentSquad";
import { crunchLanePaletteItems, crunchPaletteItems, isLaneRemoved, laneCrunchValue, nextLaneCrunch } from "./crunchMode";
import { laneCode, laneDisplayName } from "./boringLocation";
import { projectOrder, knownFolderNames } from "./projectOrderActions";
import { canMove } from "./projectOrder";
import { getLastFolder, patchTeamsFolder, setLastFolder } from "./boringFolders";
import type { Pin } from "./pins";
import { Ago, cleanTitle } from "./ui";
import { settingsPaletteItems, useKeyBindings } from "./prefs";
import { FIXED_SHORTCUTS, KEY_COMMANDS, commandLabel, bindingLabel, comboFromEvent, firesWhileTyping, resolveCommand, type Bindings, type KeyScope } from "./keymap";
import { openInFiles, QuickOpen, type NavAgent } from "./QuickOpen";
import { FindInFiles } from "./FindInFiles";
import { prefillOverlordChat } from "./prefillOverlordChat";
import { bulkStopTargets, deleteGuard, getOpRequest, hardDeleteAgent, reloadAgent, requestAgentOp, runningCwds, stopAgents, stopCwdLabel, subscribeOpRequest } from "./paseoAgentOps";

// ---- pure helpers (mirrored in test/ade-batch-g.test.mjs) ---------------------------------

export type DateBucket = "today" | "yesterday" | "older";

export function dateBucket(iso: string | null | undefined, now = Date.now()): DateBucket {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "older";
  const d = new Date(now);
  const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (t >= startToday) return "today";
  if (t >= startToday - 86_400_000) return "yesterday";
  return "older";
}

/** U1 (idea-997): an empty Desk/Trinity slot on screen (its card, no agent): `?slot=overlord|riffbot|bugs`. */
export type UrlSlot = "overlord" | "riffbot" | "bugs";
/** U1 (idea-895): the Overview sub-tab; the default Overview tab is omitted from the URL. */
export type UrlTab = "inbox" | "standup";
/** D4 (PLAN_DESK_DECISION_DESK): cross-Squad Decision Desk URL key (`?view=decisions`). */
export type UrlView = "decisions" | "conference" | "return" | "home";
/** P3 (idea-1000): which role's empty card a lane (or the Bugs slot) shows; only `lead` is written (Brainstorm is the default, omitted). */
export type UrlRole = "lead";
/** `lane` (P3): a feature lane's empty card (`?lane=<laneId>`, + `&role=lead` for its Lead card). Lane ids are free-form, so they get
 * their own key instead of sharing the closed `slot` enum (a lane named "bugs" would collide). */
export type UrlState = { team: string | null; agent: string | null; slot?: UrlSlot | null; lane?: string | null; role?: UrlRole | null; tab?: UrlTab | null; view?: UrlView | null; room?: string | null; decisionProject?: string | null };

/** One screen, one URL: an agent wins over a slot, a slot over a lane card, a lane card over a tab, and ?view=decisions names the
 * Decision Desk. ?role=lead only qualifies ?slot=bugs or ?lane=. Unknown values fall back to null; lane/role appear only when set. */
export function parseUrlState(search: string): UrlState {
  const p = new URLSearchParams(search);
  const agent = p.get("agent") || null;
  const rawSlot = p.get("slot");
  const slot = !agent && (rawSlot === "overlord" || rawSlot === "riffbot" || rawSlot === "bugs") ? rawSlot : null;
  const lane = !agent && !slot ? p.get("lane") || null : null;
  const role: UrlRole | null = (slot === "bugs" || lane) && p.get("role") === "lead" ? "lead" : null;
  const rawTab = p.get("tab");
  const tab = !agent && !slot && !lane && (rawTab === "inbox" || rawTab === "standup") ? rawTab : null;
  const rawView = p.get("view");
  const homeStation = rawView === "home" && !p.get("team") && (agent === "station:usage" || agent === "station:gallery");
  const view: UrlView | null = (!agent || homeStation) && !slot && !lane && !tab && (rawView === "decisions" || rawView === "conference" || rawView === "return" || rawView === "home") ? rawView : null;
  const room = view === "conference" && p.get("room");
  const decisionProject = view === "decisions" && p.get("decisionProject");
  return { team: p.get("team") || null, agent, slot, ...(lane ? { lane } : {}), ...(role ? { role } : {}), tab, ...(view ? { view } : {}), ...(room ? { room } : {}), ...(decisionProject ? { decisionProject } : {}) };
}

/** Merges team/agent (+ U1 slot/tab, P3 lane/role, D4 view=decisions) into an existing query string, keeping unrelated params (demo, dock, sb, ...). */
export function serializeUrlState(state: UrlState & { squadsHome?: boolean }, search = ""): string {
  const p = new URLSearchParams(search);
  p.delete("team");
  p.delete("agent");
  p.delete("view");
  p.delete("room");
  p.delete("decisionProject");
  p.delete("slot");
  p.delete("lane");
  p.delete("role");
  p.delete("tab");
  if (state.view === "decisions") {
    p.set("view", "decisions");
    if (state.decisionProject) p.set("decisionProject", state.decisionProject);
  } else if (state.view === "return" || state.view === "home") {
    p.set("view", state.view);
    if (state.view === "home" && (state.agent === "station:usage" || state.agent === "station:gallery")) {
      p.set("agent", state.agent);
    }
  } else if (state.view === "conference") {
    if (state.team) p.set("team", state.team);
    p.set("view", "conference");
    if (state.room) p.set("room", state.room);
  } else {
    if (state.squadsHome) p.set("view", "squads"); // Squads Home survives a reload/reconnect
    if (state.team) p.set("team", state.team);
    if (state.agent) p.set("agent", state.agent);
    else if (state.slot) p.set("slot", state.slot);
    else if (state.lane) p.set("lane", state.lane);
    else if (state.tab) p.set("tab", state.tab);
    if (!state.agent && (state.slot === "bugs" || (!state.slot && state.lane)) && state.role === "lead") p.set("role", "lead");
  }
  const s = p.toString();
  return s ? `?${s}` : "";
}

export type PaletteItem = PaletteTarget & {
  id: string;
  kind: "agent" | "team" | "lane" | "card" | "decision" | "plan" | "action";
  label: string;
  hint: string;
  /** Extra words that find this entry but are not shown. */
  keywords?: string;
  /** Lowercased structured alias for ranking exact jumps (e.g. a lead's lane name without its display star/ordinal). */
  rankKey?: string;
  ts?: string | null;
};

function jumpsOnPick(item: PaletteItem): boolean {
  return item.kind === "agent" || item.kind === "team";
}

export function filterPalette(items: PaletteItem[], q: string): PaletteItem[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return items;
  const terms = needle.split(/\s+/);
  return items.filter((it) => {
    const hay = `${it.label} ${it.hint} ${it.objectRef ?? ""} ${it.keywords ?? ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export type SearchHit = { agentId: string; title: string; team: string; snippet: string };

export function snippetAround(text: string, q: string, radius = 50): string | null {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return null;
  const s = Math.max(0, i - radius);
  const e = Math.min(text.length, i + q.length + radius);
  return `${s > 0 ? "…" : ""}${text.slice(s, e).replace(/\s+/g, " ")}${e < text.length ? "…" : ""}`;
}

export type CtxItem = { label: string; run: () => void; /** Compact nested choices opened in-place inside the same menu. */ submenu?: CtxItem[]; /** Rendered inert (e.g. "(none running)"). */ disabled?: boolean; /** Danger styling (destructive entry). */ danger?: boolean; /** Draw a separator above this entry. */ separatorBefore?: boolean };
export type CtxMenuState = { x: number; y: number; items: CtxItem[]; anchor?: Element | null; kbd?: boolean; fromContextMenu?: boolean; pointer?: { x: number; y: number } | null } | null;

export function agentCtxItems(m: { id: string; cwd?: string | null; title?: string | null; status?: string | null; archivedAt?: string | null; labels?: Record<string, string> | null }, a: { open: () => void; split: () => void; archive: () => void }): CtxItem[] {
  return [
    { label: "Open Agent", run: a.open },
    { label: "Open in Split Pane", run: a.split },
    { label: "Copy Agent ID", run: () => void navigator.clipboard?.writeText(m.id) },
    { label: "Copy Working Folder (cwd)", run: () => void navigator.clipboard?.writeText(m.cwd ?? "") },
    ...(m.archivedAt ? [] : [{ label: "Reload Agent", run: () => void reloadAgent(m.id).catch((e) => alert(`Could not reload: ${e}`)) }]),
    { label: "Archive Agent", run: a.archive },
    { label: "Delete Agent…", run: () => requestAgentOp({ kind: "delete", agent: m }) },
  ];
}

// Current highlight when it is non-empty and touches `root` (the message element), else "".
// Returns the whole highlight (same as native Ctrl+C), even if it extends into other messages.
export function selectionWithin(root: Element | null): string {
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (!root || !sel || sel.isCollapsed || !sel.rangeCount) return "";
  for (let i = 0; i < sel.rangeCount; i++) if (sel.getRangeAt(i).intersectsNode(root)) return sel.toString();
  return "";
}

// Whole-message copy lives only on the hover "Copy" button; the menu copies just the highlight.
export function messageCtxItems(text: string, agentId: string, park?: (t: string) => void, selected = ""): CtxItem[] {
  const items: CtxItem[] = [];
  if (selected.trim()) items.push({ label: "Copy", run: () => void navigator.clipboard?.writeText(selected) });
  const parked = selected.trim() ? selected : text;
  if (park && parked.trim()) items.push({ label: "Park in Inbox", run: () => park(parked) });
  items.push({ label: "Copy Agent ID", run: () => void navigator.clipboard?.writeText(agentId) });
  return items;
}

// ---- context menu store -------------------------------------------------------------------

let ctxState: CtxMenuState = null;
let ctxOpenSeq = 0;
const ctxListeners = new Set<() => void>();
const setCtx = (s: CtxMenuState) => {
  ctxState = s;
  ctxListeners.forEach((l) => l());
};

/** Close the open context menu if it was opened from inside `root` (a pane going away or being hidden). */
export function closeContextMenuWithin(root: Element) {
  if (ctxState?.anchor && root.contains(ctxState.anchor)) setCtx(null);
}

export function openContextMenu(e: { clientX: number; clientY: number; currentTarget?: unknown; type?: string; preventDefault: () => void; stopPropagation: () => void }, items: CtxItem[]) {
  e.preventDefault();
  e.stopPropagation();
  ctxOpenSeq += 1;
  const anchor = (e.currentTarget as Element | null) ?? null;
  rememberCtxAnchor(anchor);
  // A keyboard-fired click reports (0,0): anchor under the trigger instead and let the host move focus into the menu.
  const kbd = e.clientX === 0 && e.clientY === 0 && typeof anchor?.getBoundingClientRect === "function";
  const r = kbd ? anchor!.getBoundingClientRect() : null;
  setCtx({ x: r ? r.left : e.clientX, y: r ? r.bottom : e.clientY, items, anchor: (e.currentTarget as Element | null) ?? null, kbd, fromContextMenu: e.type === "contextmenu" });
}

/** Hover-to-focus keeps hover and Enter on the same row, but never pulls focus out of an input/textarea elsewhere on the page (idea-1353). */
function hoverFocus(btn: HTMLButtonElement, disabled?: boolean) {
  if (disabled) return;
  const a = document.activeElement;
  if (a === btn) return;
  const editable = a instanceof HTMLElement && !a.closest('[data-testid="custom-context-menu"]') && (a.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName));
  if (editable) return;
  btn.focus({ preventScroll: true });
}

const CTX_MENU_GAP = 4;

function ContextMenuHost() {
  const s = useSyncExternalStore(
    (l) => (ctxListeners.add(l), () => void ctxListeners.delete(l)),
    () => ctxState,
  );
  // Polish idea-1353 / idea-1356 (m10, m11): remember the element focused before the menu opened (including before a right-click
  // mousedown blurred a textarea/input to <body> on a non-focusable target like a timeline message), so Escape and item picks hand focus back.
  const prevFocus = useRef<Element | null>(null);
  const rightClickAncestor = useRef<Element | null>(null);
  const wasOpenRef = useRef(false);
  const preRightClickFocus = useRef<Element | null>(null);
  const inMenu = (el: Element | null) => Boolean(el?.closest?.('[data-testid="custom-context-menu"]'));
  const meaningful = (el: Element | null): el is HTMLElement =>
    el instanceof HTMLElement && el.isConnected && el !== document.body && el !== document.documentElement && !inMenu(el);
  const isVisibleFocusable = (el: Element | null): el is HTMLElement => {
    if (!meaningful(el)) return false;
    if (el.matches(":disabled") || el.closest("[inert], [hidden]")) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true })) return false;
    if (el.getClientRects().length === 0) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && cs.visibility !== "collapse";
  };
  const restoreFocus = (anchor: Element | null | undefined = s?.anchor) => {
    const a = document.activeElement;
    if (a !== rightClickAncestor.current && isVisibleFocusable(a)) return; // focus already lives on a visible element outside the menu (e.g. a click target or moved by item action): leave it
    if (isVisibleFocusable(prevFocus.current)) {
      prevFocus.current.focus({ preventScroll: true });
      if (document.activeElement === prevFocus.current) return;
    }
    if (isVisibleFocusable(anchor ?? null)) {
      (anchor as HTMLElement).focus({ preventScroll: true });
      if (document.activeElement === anchor) return;
      // A right-clicked row (.boring-conv-line) is a plain div (focus() is a no-op): fall back to its own ⋯ button.
      const rowBtn = (anchor as HTMLElement).querySelector?.<HTMLElement>(".boring-row-menu-btn");
      if (isVisibleFocusable(rowBtn ?? null)) rowBtn!.focus({ preventScroll: true });
    }
  };
  useEffect(() => {
    const isCtxDown = (e: MouseEvent) => e.button === 2 || (e.button === 0 && e.ctrlKey);
    const clearPre = () => { preRightClickFocus.current = null; };
    const onPointerDown = (e: PointerEvent) => {
      if (isCtxDown(e)) {
        const a = document.activeElement;
        preRightClickFocus.current = isVisibleFocusable(a) ? a : null;
      } else {
        preRightClickFocus.current = null;
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (isCtxDown(e)) {
        if (!preRightClickFocus.current) {
          const a = document.activeElement;
          preRightClickFocus.current = isVisibleFocusable(a) ? a : null;
        }
      } else {
        preRightClickFocus.current = null;
      }
    };
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    const onContextMenu = () => {
      // Drop the captured focus on the next tick if this right-click opened no app menu (e.g. native browser menu).
      // Use a macrotask (not queueMicrotask): browsers flush microtasks after each capture listener, before React's #root handler runs.
      const seq = ctxOpenSeq;
      if (clearTimer !== null) clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        clearTimer = null;
        if (ctxOpenSeq === seq) preRightClickFocus.current = null;
      }, 0);
    };
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Element | null;
      // The browser can focus a tabindex=-1 ancestor on right-click (e.g. the workspace main).
      if (meaningful(t) && (t === preRightClickFocus.current || !t.contains(preRightClickFocus.current))) clearPre();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("contextmenu", onContextMenu, true);
    window.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", clearPre, true);
    window.addEventListener("pointercancel", clearPre, true);
    window.addEventListener("blur", clearPre);
    return () => {
      if (clearTimer !== null) clearTimeout(clearTimer);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("contextmenu", onContextMenu, true);
      window.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", clearPre, true);
      window.removeEventListener("pointercancel", clearPre, true);
      window.removeEventListener("blur", clearPre);
    };
  }, []);
  const isCtxOpen = Boolean(s);
  usePhoneBackLayer(isCtxOpen, () => {
    setCtx(null);
    clearCtxAnchor();
    restoreFocus(s?.anchor);
  });
  useEffect(() => {
    if (!s) {
      wasOpenRef.current = false;
      prevFocus.current = null;
      rightClickAncestor.current = null;
      return;
    }
    const capturedRightClick = preRightClickFocus.current;
    preRightClickFocus.current = null;
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      const active = document.activeElement;
      const captured = s.fromContextMenu && !s.kbd && isVisibleFocusable(capturedRightClick) ? capturedRightClick : null;
      rightClickAncestor.current = captured && active !== captured && active?.contains(captured) ? active : null;
      prevFocus.current = rightClickAncestor.current || !isVisibleFocusable(active) ? captured : active;
    }
    const close = () => {
      setCtx(null);
      clearCtxAnchor(); // dismissed without an item: a later confirm must not return focus here
    };
    const onWinClick = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.('[data-testid="custom-context-menu"]')) close();
    };
    const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="custom-context-menu"] [role="menuitem"]:not(:disabled)')];
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || e.isComposing) return;
        // Capture phase + preventDefault/stopPropagation matches FilesPanel menus so Escape closes only the menu, not chat Tools or the drawer underneath.
        e.preventDefault();
        e.stopPropagation();
        close();
        restoreFocus(); // menu unmounts after commit, so a focused item is still active here; restore regardless of kbd
      } else if (e.key === "Tab") {
        // idea-528 m7: Tab never drops focus to the document: close the menu and hand focus back to its trigger.
        close();
        if (ctxTabAction(s.anchor).refocusAnchor) {
          e.preventDefault();
          (s.anchor as HTMLElement).focus();
        }
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const its = menuItems();
        if (!its.length) return;
        e.preventDefault();
        const i = its.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === "ArrowDown" ? (i + 1) % its.length : i <= 0 ? its.length - 1 : i - 1;
        its[next].focus();
      } else if (e.key === "ArrowRight") {
        const allBtns = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="custom-context-menu"] [role="menuitem"]')];
        const idx = allBtns.indexOf(document.activeElement as HTMLButtonElement);
        const sub = idx >= 0 ? s.items[idx]?.submenu : undefined;
        if (sub) {
          e.preventDefault();
          setCtx({ ...s, items: sub, kbd: true, pointer: null });
        }
      }
    };
    if (s.kbd) {
      const its = menuItems();
      const pt = s.pointer;
      const hovered = pt
        ? (its.find((b) => b.matches(":hover")) ??
          // Fallback when :hover has not been recomputed yet after a submenu swap. pt (clientX/Y) and getBoundingClientRect are both viewport px,
          // so no rootZoom() scaling is needed here (rootZoom only converts to the zoomed CSS px of the fixed top/left below).
          its.find((b) => {
            const r = b.getBoundingClientRect();
            return pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom;
          }))
        : undefined;
      (hovered ?? its[0])?.focus({ preventScroll: true });
    }
    // idea-528 m6: the trigger (or right-clicked row) stays marked while its menu is open.
    const unmarkAnchor = markCtxAnchor(s.anchor);
    window.addEventListener("click", onWinClick);
    const onScroll = (e: Event) => scrollClosesCtxMenu(e.target, s.anchor) && close();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey, true);
    return () => {
      unmarkAnchor();
      window.removeEventListener("click", onWinClick);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [s]);
  // The menu's real size in zoomed CSS px, plus a gap to the window edge. The guess below only places the first, never painted, frame.
  const menuRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const box = menuRef.current?.getBoundingClientRect();
    const zoom = rootZoom();
    setSize(box ? { w: box.width / zoom + CTX_MENU_GAP, h: box.height / zoom + CTX_MENU_GAP } : null);
  }, [s]);
  if (!s) return null;
  const pos = clampCtxMenu(s.x, s.y, size ?? { w: 250, h: 40 * s.items.length + 12 }, { w: window.innerWidth, h: window.innerHeight }, rootZoom());
  // Its natural width even beside the right edge (long folder names would wrap there); it scrolls only when taller than the window.
  const viewHeight = window.innerHeight / rootZoom();
  const fit: CSSProperties = {
    width: "max-content",
    maxWidth: window.innerWidth / rootZoom() - 2 * CTX_MENU_GAP,
    ...(size && size.h + CTX_MENU_GAP > viewHeight && { maxHeight: viewHeight - 2 * CTX_MENU_GAP, overflowY: "auto" }),
  };
  return (
    <div ref={menuRef} className="ctx-menu" data-testid="custom-context-menu" role="menu" style={{ ...pos, ...fit }} onContextMenu={(e) => e.preventDefault()}>
      {s.items.map((it) => (
        <button
          key={it.label}
          role="menuitem"
          aria-haspopup={it.submenu ? "menu" : undefined}
          disabled={it.disabled}
          className={[it.danger ? "ctx-danger" : "", it.separatorBefore ? "ctx-sep" : "", it.submenu ? "ctx-has-sub" : ""].filter(Boolean).join(" ") || undefined}
          onMouseEnter={(e) => hoverFocus(e.currentTarget, it.disabled)}
          onPointerMove={(e) => hoverFocus(e.currentTarget, it.disabled)}
          onClick={(e) => {
            if (it.submenu) {
              e.stopPropagation(); // the clicked row unmounts on the swap; without this onWinClick sees a detached target and closes the menu
              const pointer = e.detail > 0 ? { x: e.clientX, y: e.clientY } : null;
              setCtx({ ...s, items: it.submenu, kbd: true, pointer });
              return;
            }
            const anchor = s.anchor;
            setCtx(null);
            it.run();
            // A confirm requested by the item captured the trigger synchronously inside run(); anything else must not keep it.
            const confirmCaptured = Boolean(anchor) && !clearCtxAnchor();
            if (!confirmCaptured) restoreFocus(anchor);
          }}
        >
          {it.submenu ? <><span>{it.label}</span><span className="ctx-sub-arrow" aria-hidden="true">▸</span></> : it.label}
        </button>
      ))}
    </div>
  );
}

// ---- delete / bulk-stop confirm -----------------------------------------------------------

function AgentOpConfirmHost() {
  const req = useSyncExternalStore(subscribeOpRequest, getOpRequest);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    setBusy(false);
    setErr("");
  }, [req]);
  useEffect(() => {
    if (!req) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      requestAgentOp(null);
      restoreFocusReturn(req.returnTo);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);
  if (!req) return null;
  const close = () => requestAgentOp(null);
  const cancel = () => {
    close();
    restoreFocusReturn(req.returnTo);
  };
  const isDelete = req.kind === "delete";
  const warning = req.kind === "delete" ? deleteGuard(req.agent).warning : null;
  const run = async () => {
    setBusy(true);
    setErr("");
    try {
      if (req.kind === "delete") await hardDeleteAgent(req.agent.id);
      else {
        const failed = await stopAgents(req.agents.map((a) => a.id));
        if (failed.length) {
          setErr(`Could not ${req.verb === "Interrupt" ? "interrupt" : "stop"} ${failed.length} of ${req.agents.length}.`);
          setBusy(false);
          return;
        }
      }
      close();
    } catch (e) {
      setErr(String((e as Error)?.message ?? e));
      setBusy(false);
    }
  };
  return (
    <div className="modal-back" onMouseDown={cancel}>
      <div className="shortcut-modal" data-testid={isDelete ? "agent-delete-confirm" : "bulk-stop-confirm"} role="alertdialog" aria-label={isDelete ? "Delete agent" : `${req.verb ?? "Stop"} agents`} onMouseDown={(e) => e.stopPropagation()}>
        {req.kind === "delete" ? (
          <>
            <h3>Delete agent permanently?</h3>
            <p>
              <b>{cleanTitle(req.agent.title) || req.agent.id.slice(0, 8)}</b> and its history will be removed from the daemon. This cannot be undone. Archive keeps it recoverable.
            </p>
            {warning && (
              <p className="dup-warning" role="alert" data-testid="agent-delete-warning">
                {warning}
              </p>
            )}
          </>
        ) : (
          <>
            <h3>{req.title}</h3>
            <p>
              {req.verb === "Interrupt" ? "Interrupts" : "Stops"} the current run of {req.agents.length} agent{req.agents.length === 1 ? "" : "s"}. They stay available and can be prompted again.
            </p>
            <ul data-testid="bulk-stop-list" style={{ maxHeight: 220, overflow: "auto", paddingLeft: 18, margin: "6px 0" }}>
              {req.agents.map((a) => (
                <li key={a.id}>
                  {cleanTitle(a.title) || a.id.slice(0, 8)}
                  {a.labels?.role === "lead" || a.labels?.role === "brainstorm" ? <span className="muted small"> · {a.labels.role === "lead" ? "Lead" : "Brainstorm"}</span> : null}
                </li>
              ))}
            </ul>
          </>
        )}
        {err && (
          <p className="dup-warning" role="alert">
            {err}
          </p>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
          <button className="btn" onClick={cancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn bad" data-testid="agent-op-confirm" onClick={() => void run()} disabled={busy}>
            {busy ? "Working…" : req.kind === "delete" ? "Delete permanently" : `${req.verb ?? "Stop"} ${req.agents.length}`}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Team ⋯ menu entries (stop / interrupt all running agents in the team, each with a confirm). Both cancel the current turn through stopAgents: the runner has no bare-interrupt route. */
export function teamCtxItems(view: TeamView, opts?: { folders: FolderDef[]; onNewFolder: (team: TeamDef) => void;
  /** Called after a folder move with the message to show ("" when it worked). Without it a failure uses the browser's own box. */
  onFolderResult?: (error: string) => void }): CtxItem[] {
  const targets = bulkStopTargets(
    view.members.map((m) => ({ agent: m.agent, teamId: view.team.id })),
    { teamId: view.team.id },
  );
  const items: CtxItem[] = [
    {
      label: targets.length ? `Stop All Running (${targets.length})…` : "Stop All Running (none running)",
      disabled: !targets.length,
      run: () => {
        if (targets.length) requestAgentOp({ kind: "stop", title: `Stop all running agents in ${view.team.name}?`, agents: targets });
      },
    },
    {
      label: targets.length ? `Interrupt All Running (${targets.length})…` : "Interrupt All Running (none running)",
      disabled: !targets.length,
      run: () => {
        if (targets.length) requestAgentOp({ kind: "stop", verb: "Interrupt", title: `Interrupt all running agents in ${view.team.name}?`, agents: targets });
      },
    },
  ];
  if (opts) {
    // B11b: folder actions (Normal sidebar). Current folder is shown checked and inert.
    const fail = (r: { ok: boolean; error?: string }) => {
      if (opts.onFolderResult) opts.onFolderResult(r.ok ? "" : `${view.team.name} did not move: ${r.error ?? "unknown error"}`);
      else if (!r.ok) window.alert(`Folder change failed: ${r.error ?? "unknown error"}`);
    };
    const cur = view.team.folder;
    const last = !cur ? getLastFolder(view.team.id) : undefined;
    const back = last && opts.folders.some((f) => f.name === last) ? last : undefined;
    if (back) items.push({
      label: `Back to ${back}`,
      separatorBefore: true,
      run: () => void patchTeamsFolder({ op: "setTeamFolder", teamId: view.team.id, folder: back }).then((r) => { if (r.ok) setLastFolder(view.team.id, null); fail(r); }),
    });
    const rows = opts.folders.filter((f) => f.name !== back);
    rows.forEach((f, i) => items.push({
      label: f.name === cur ? `✓ In ${f.name}` : `Move to ${f.name}`,
      disabled: f.name === cur,
      separatorBefore: i === 0 && !back,
      run: () => void patchTeamsFolder({ op: "setTeamFolder", teamId: view.team.id, folder: f.name }).then((r) => { if (r.ok) setLastFolder(view.team.id, null); fail(r); }),
    }));
    items.push({
      label: "New folder…",
      separatorBefore: rows.length === 0 && !back,
      run: () => opts.onNewFolder(view.team),
    });
    // PLAN_PROJECT_ORDER O1: Main flag + keyboard/phone reorder inside the folder/list (Normal sidebar only: Psycho passes no folders).
    const known = knownFolderNames(opts.folders);
    const order = getTeams();
    const isMain = view.team.main === true;
    items.push({ label: isMain ? "Unset main project" : "Make main project", separatorBefore: true, run: () => void projectOrder.setMain(view.team.id, !isMain) });
    if (!isMain) {
      items.push({ label: "Move up", disabled: !canMove(order, view.team.id, "up", known), run: () => void projectOrder.move(view.team.id, "up", known) });
      items.push({ label: "Move down", disabled: !canMove(order, view.team.id, "down", known), run: () => void projectOrder.move(view.team.id, "down", known) });
    }
    if (cur) items.push({ label: "Remove from folder", run: () => void patchTeamsFolder({ op: "setTeamFolder", teamId: view.team.id, folder: null }).then((r) => { if (r.ok) setLastFolder(view.team.id, cur); fail(r); }) });
  }
  return items;
}

/** Lane ⋯ menu: Stop All Running scoped to one lane (labels.lane), per-lane Crunch override, plus Kill / remove lane when the caller allows it (non-hub feature lanes). `displayName` is the name the sidebar row shows (laneDisplayName), never the pin/topic name. */
export function laneCtxItems(
  view: TeamView,
  pin: Pin,
  opts?: {
    onRemove?: () => void;
    displayName?: string;
    setLaneCrunch?: (teamId: string, laneId: string, val: boolean | undefined, fallbackName?: string) => unknown;
  },
): CtxItem[] {
  const name = opts?.displayName || pin.lane.name;
  const targets = bulkStopTargets(
    view.members.map((m) => ({ agent: m.agent, teamId: view.team.id })),
    { teamId: view.team.id, laneId: pin.lane.id },
  );
  const items: CtxItem[] = [
    {
      label: targets.length ? `Stop All Running (${targets.length})…` : "Stop All Running (none running)",
      disabled: !targets.length,
      run: () => {
        if (targets.length) requestAgentOp({ kind: "stop", title: `Stop all running agents in ${name}?`, agents: targets });
      },
    },
  ];
  if (view.team.id !== UNASSIGNED.id && pin.lane.state !== "removed" && !isLaneRemoved(view.team, pin.lane.id)) {
    const squadOn = view.team.vibeMode === true;
    const cur = laneCrunchValue(view.team, pin.lane.id, pin.lane);
    const inheritLabel = `Inherit (Squad ${squadOn ? "on" : "off"})`;
    const stateLabel = cur === true ? "On" : cur === false ? "Off" : inheritLabel;
    const write = opts?.setLaneCrunch ?? setLaneCrunchMode;
    const apply = (val: boolean | undefined) => { void write(view.team.id, pin.lane.id, val, name); };
    items.push({
      label: `Crunch: ${stateLabel}`,
      separatorBefore: true,
      run: () => apply(nextLaneCrunch(view.team, pin.lane.id, pin.lane)),
      submenu: [
        { label: `Crunch for ${name}`, disabled: true, run: () => {} },
        { label: cur === undefined ? `✓ ${inheritLabel}` : inheritLabel, disabled: cur === undefined, run: () => apply(undefined) },
        { label: cur === true ? "✓ On" : "On", disabled: cur === true, run: () => apply(true) },
        { label: cur === false ? "✓ Off" : "Off", disabled: cur === false, run: () => apply(false) },
      ],
    });
  }
  if (opts?.onRemove) items.push({ label: "Kill / remove lane…", run: opts.onRemove, danger: true, separatorBefore: true });
  return items;
}

// ---- shortcut cheat sheet -----------------------------------------------------------------

/** Effective (rebindable) bindings first, then the fixed ones, as [row key, keys, label]. Unbound commands are left out. */
export function shortcutRows(b: Bindings, plain = false): [string, string, string][] {
  const bound = KEY_COMMANDS.flatMap<[string, string, string]>((c) => (bindingLabel(b, c.id) ? [[c.id, bindingLabel(b, c.id), commandLabel(c, plain)]] : []));
  return [...bound, ...FIXED_SHORTCUTS.map<[string, string, string]>(([k, d]) => [`fixed:${k}`, k, d])];
}

function ShortcutSheet({ onClose, bindings, onEdit }: { onClose: () => void; bindings: Bindings; onEdit: () => void }) {
  const plain = useSkin();
  return (
    <div className="modal-back" onMouseDown={onClose}>
      <div className="shortcut-modal" data-testid="shortcut-cheat-sheet" role="dialog" aria-label="Keyboard shortcuts" onMouseDown={(e) => e.stopPropagation()}>
        <h3>Keyboard shortcuts</h3>
        <table>
          <tbody>
            {shortcutRows(bindings, plain).map(([id, k, d]) => (
              <tr key={id}>
                <td>
                  <kbd>{k}</kbd>
                </td>
                <td>{d}</td>
              </tr>
            ))}
            <tr data-testid="shortcut-shift-click">
              <td>
                <kbd>Shift+click</kbd>
              </td>
              <td>open an agent in the right pane (Normal mode split)</td>
            </tr>
          </tbody>
        </table>
        <button className="btn ghost small" data-testid="shortcut-sheet-edit" onClick={onEdit}>
          Edit keybindings…
        </button>
      </div>
    </div>
  );
}

// ---- transcript search --------------------------------------------------------------------

/** The chat's latest messages, or null when they could not be read in time. */
async function textsFor(agentId: string): Promise<string[] | null> {
  if (DEMO) return [];
  try {
    const p = Promise.race([
      runnerFetchTimeline(agentId, { limit: 60 }),
      new Promise<null>((r) => setTimeout(() => r(null), 600)),
    ]);
    const t = (await p) as any;
    if (!t || t.error || !Array.isArray(t.entries)) return null;
    return (t.entries as any[])
      .map((e) => e?.item)
      .filter((it) => it && (it.type === "user_message" || it.type === "assistant_message") && typeof it.text === "string")
      .map((it) => it.text as string);
  } catch {
    return null;
  }
}

const SEARCH_BATCH = 12;

type SearchBatch = { hits: SearchHit[]; read: string[]; unread: string[] };

/** Searches the next batch of chats, leaving out the ids in `done`. `read` and `unread` name the chats that could and could not be read. */
export async function searchTranscripts(members: Member[], q: string, done: readonly string[] = []): Promise<SearchBatch> {
  const query = q.trim();
  const out: SearchBatch = { hits: [], read: [], unread: [] };
  if (!query) return out;
  const skip = new Set(done);
  const per = await Promise.all(
    members.filter((m) => !skip.has(m.agent.id)).slice(0, SEARCH_BATCH).map(async (m) => {
      const id = m.agent.id;
      const title = cleanTitle(m.agent.title) || id.slice(0, 8);
      const own = snippetAround(title, query);
      const texts = own ? [] : await textsFor(id);
      (texts ? out.read : out.unread).push(id);
      const snippet = own ?? texts?.map((text) => snippetAround(text, query)).find(Boolean);
      return snippet ? { agentId: id, title, team: m.team.name, snippet } : null;
    }),
  );
  out.hits = per.filter((h): h is SearchHit => !!h);
  return out;
}

function TranscriptSearch({ members, onPick, onClose }: { members: Member[]; onPick: (m: Member) => void; onClose: () => void }) {
  const plain = useSkin();
  const [q, setQ] = useState("");
  const [found, setFound] = useState<SearchBatch | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const run = useRef(0); // a newer search makes older answers stale
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // New look: a routine roster refresh must not throw away the extra chats already searched.
  const roster = plain ? members.length : members;
  useEffect(() => {
    setSel(0);
    const id = ++run.current;
    if (!q.trim()) {
      setFound(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    const h = setTimeout(() => {
      void searchTranscripts(members, q).then((r) => {
        if (run.current !== id) return;
        setFound(r);
        setBusy(false);
      });
    }, 250);
    return () => {
      run.current++;
      clearTimeout(h);
    };
  }, [q, roster]);
  const hits = found?.hits;
  const activeSel = hits?.length ? Math.min(sel, hits.length - 1) : 0;
  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>(".cmd-item.on");
    active?.scrollIntoView?.({ block: "nearest" });
  }, [activeSel, hits?.length]);
  // Counted by chat id, because the list reorders while people work.
  const searched = members.filter((m) => found?.read.includes(m.agent.id)).length;
  const unread = members.filter((m) => found?.unread.includes(m.agent.id)).length;
  const left = members.length - searched - unread;
  const searchMore = () => {
    if (!found || busy) return;
    const id = run.current;
    setBusy(true);
    input.current?.focus(); // the button goes away while searching
    void searchTranscripts(members, q, [...found.read, ...found.unread]).then((r) => {
      if (run.current !== id) return;
      setFound({ hits: [...found.hits, ...r.hits], read: [...found.read, ...r.read], unread: [...found.unread, ...r.unread] });
      setBusy(false);
    });
  };
  const openHit = (h: SearchHit) => {
    const m = members.find((x) => x.agent.id === h.agentId);
    if (m) onPick(m);
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (hits?.length) setSel((s) => Math.min(hits.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter" && hits?.[activeSel]) {
      e.preventDefault();
      openHit(hits[activeSel]);
    }
  };
  const box = <input ref={input} autoFocus data-testid="transcript-search-input" value={q} placeholder={plain ? "Search chats…" : "Search all transcripts…"} aria-label={plain ? "Search chats" : undefined} onChange={(e) => setQ(e.target.value)} onKeyDown={onKeyDown} />;
  return (
    <div className="modal-back" onMouseDown={onClose}>
      <div className="cmd-palette cmd-chat-search" data-testid="transcript-search" role={plain ? "dialog" : undefined} aria-label={plain ? "Search chats" : undefined} onMouseDown={(e) => e.stopPropagation()}>
        {plain ? <div className="boring-palette-input">{box}</div> : box}
        <div className="cmd-list" ref={listRef}>
          {busy && <div className="cmd-empty muted">Searching…</div>}
          {!plain && !busy && hits && hits.length === 0 && (
            <div className="cmd-empty" data-testid="transcript-search-empty">
              No results found
            </div>
          )}
          {(!busy || plain) &&
            hits?.map((h, i) => (
              <button
                key={h.agentId}
                className={`cmd-item${i === activeSel ? " on" : ""}`}
                data-testid="transcript-search-result"
                onMouseEnter={() => setSel(i)}
                onClick={() => openHit(h)}
              >
                <b>{h.title}</b> <span className="muted small">{h.team}</span>
                <div className="small muted">{h.snippet}</div>
              </button>
            ))}
          {plain && !busy && found && (
            <div className="cmd-empty small" role="status" data-testid="transcript-search-scope">
              {found.hits.length === 0 && (left > 0 ? "Nothing found so far. " : "Nothing found. ")}
              Searched the latest messages in {searched} of {members.length} {members.length === 1 ? "chat" : "chats"}.{" "}
              {unread > 0 && `${unread} ${unread === 1 ? "chat" : "chats"} could not be read. `}
              {left > 0 && (
                <button type="button" className="btn small" data-testid="transcript-search-more" onClick={searchMore}>
                  Search {Math.min(left, SEARCH_BATCH)} more
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---- host ---------------------------------------------------------------------------------

export type PaletteActions = {
  newAgent: () => void;
  /** With a target: open Settings at that setting (a SettingHit id from src/prefs.ts). */
  settings: (target?: string) => void;
  toggleFocus: () => void;
  /** Ctrl+J: open the top NEEDS YOU agent. */
  needsYou?: () => void;
  conference?: () => void;
};

type Overlay = "palette" | "search" | "shortcuts" | "quickOpen" | "findInFiles";
export const openOverlay = (which: Overlay) => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: which }));

/** Keymap commands this host doesn't run (focus-scoped ones such as block 4's inline edit) go out as this event. */
export const KEY_COMMAND_EVENT = "vs:key-command";

/** The agent shown in the active pane: quick open / find in files work in its cwd. */
function activeNavAgent(all: Member[]): NavAgent | null {
  const s = getPanes();
  const id = s.split && s.activePane === "right" ? s.rightActiveId : s.leftActiveId;
  const m = id ? all.find((x) => x.agent.id === id) : undefined;
  if (!m?.agent.cwd) return null;
  return { id: m.agent.id, cwd: m.agent.cwd, title: cleanTitle(m.agent.title) || m.agent.id.slice(0, 8) };
}

function memberRecipient(member: Member) {
  return { id: member.agent.id, name: cleanTitle(member.agent.title) || member.agent.id };
}

function paletteRecipients(views: TeamView[], members: Member[]) {
  const agents = new Map(members.filter(isLive).map((m) => [m.agent.id, memberRecipient(m)]));
  const lanes = new Map<string, ReturnType<typeof memberRecipient>>();
  const projects = new Map<string, ReturnType<typeof memberRecipient>>();
  for (const view of views) {
    const hub = hubPinForSquad(view);
    const owner = isLive(hub?.brainstorm) ? hub.brainstorm : hub?.lead;
    if (isLive(owner)) projects.set(view.team.id, memberRecipient(owner));
    for (const { lane, brainstorm } of view.lanes) {
      if (!isRemovedLane(lane) && isLive(brainstorm)) {
        lanes.set(`${view.team.id}/${lane.id}`, memberRecipient(brainstorm));
      }
    }
  }
  return { agents, lanes, projects };
}

type PlanLogRow = { type: string; lane: string; plan?: string; text?: string };

async function loadPalettePlans(squadId: string, signal: AbortSignal): Promise<PaletteItem[]> {
  try {
    const response = await fetch(`/__vibesquad/log?team=${encodeURIComponent(squadId)}`, { signal });
    const rows: PlanLogRow[] = response.ok ? await response.json() : [];
    const plans = new Map<string, PaletteItem>();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row?.type !== "handoff" && row?.type !== "done") continue;
      const planPath = row.plan ?? row.text?.match(/\bplan=(docs\/PLAN_[\w.-]+\.md)/i)?.[1];
      if (!row.lane || !planPath || !/^docs\/PLAN_[\w.-]+\.md$/i.test(planPath)) continue;
      const objectRef = formatObjectRef("plan", planPath);
      const id = `${squadId}/${row.lane}/${objectRef}`;
      plans.set(id, { id, kind: "plan", label: planPath, hint: `${row.lane} ${squadId}`, objectRef, squadId, laneId: row.lane, planPath });
    }
    return [...plans.values()];
  } catch {
    return [];
  }
}

export function CommandPaletteHost(props: {
  members: Member[];
  archived: Member[];
  views: TeamView[];
  cards: InboxCard[];
  decisions: DecisionItem[];
  onOpen: () => void;
  onAgent: (m: Member) => void;
  onTeam: (id: string) => void;
  onLane: (squadId: string, laneId: string) => void;
  onCard: (squadId: string, cardId: string) => void;
  onDecision: () => void;
  actions: PaletteActions;
}) {
  const [mode, setMode] = useState<"palette" | Overlay | null>(null);
  const laneStages = useLaneStages(mode === "palette");
  const [navAgent, setNavAgent] = useState<NavAgent | null>(null);
  const { bindings } = useKeyBindings();
  const plain = useSkin();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const [bound, setBound] = useState<PaletteItem | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const pending = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const session = useRef(0);
  const closed = useRef<string[]>([]);
  const opener = useRef<HTMLElement | null>(null);
  // Capture during render: autoFocus children focus at commit, before any effect would run.
  if (mode && !opener.current) opener.current = document.activeElement as HTMLElement | null;
  useEffect(() => {
    if (!mode && !restoreOnClose.current) opener.current = null;
  }, [mode]);
  const restoreOnClose = useRef(false);
  const modeRef = useRef(mode);
  const dismissRef = useRef<() => void>(() => {});
  const dismiss = () => {
    restoreOnClose.current = true;
    setMode(null);
    setTimeout(() => {
      const el = opener.current;
      opener.current = null;
      restoreOnClose.current = false;
      const cur = document.activeElement;
      if (el && el.isConnected && el !== document.body && (!cur || cur === document.body)) el.focus();
    }, 0);
  };

  const openMode = (m: Overlay) => {
    if (m === "quickOpen" || m === "findInFiles") setNavAgent(activeNavAgent(allRef.current));
    if (m === "palette" && modeRef.current !== "palette") {
      session.current += 1;
      props.onOpen();
      setBound(null);
      setFeedback(null);
      setQ("");
      setSel(0);
    }
    setMode(m);
  };
  const openModeRef = useRef(openMode);
  openModeRef.current = openMode;

  // Remember closed tabs so "Reopen Closed Tab" has something to reopen.
  useEffect(() => {
    let prev = new Set(getPanes().leftTabs.concat(getPanes().rightTabs ?? []));
    return subscribePanes(() => {
      const p = getPanes();
      const now = new Set(p.leftTabs.concat(p.rightTabs ?? []));
      prev.forEach((id) => !now.has(id) && closed.current.push(id));
      prev = now;
    });
  }, []);

  // One keymap dispatcher (src/keymap.ts): defaults + Settings › Keybindings overrides. A focus-scoped
  // binding (data-keyscope on an ancestor of the focused element) wins over a global one.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (modeRef.current) e.preventDefault();
        return dismissRef.current();
      }
      if (e.isComposing) return;
      const combo = comboFromEvent(e);
      if (!combo) return;
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
      if (typing && !firesWhileTyping(combo)) return;
      const scope = el?.closest?.("[data-keyscope]")?.getAttribute("data-keyscope") as KeyScope | null | undefined;
      const id = resolveCommand(combo, bindingsRef.current, scope ? [scope] : []);
      if (!id) return;
      e.preventDefault();
      runCommandRef.current(id, el);
    };
    const onOpen = (e: Event) => openModeRef.current((e as CustomEvent<string>).detail as Overlay);
    window.addEventListener("keydown", onKey);
    window.addEventListener("vs:open-overlay", onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("vs:open-overlay", onOpen);
    };
  }, []);

  dismissRef.current = dismiss;
  modeRef.current = mode;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;

  const paletteOpen = mode === "palette";
  const searchOpen = mode === "search";
  const archivedOpts = useMemo(
    () => (paletteOpen
      ? { slim: true, q: q.trim() || undefined, sort: "updated" as const, limit: 50 }
      : searchOpen
        ? { slim: true, sort: "updated" as const, limit: 50 }
        : null),
    [paletteOpen, searchOpen, q],
  );
  const archivedQuery = useArchivedQuery(archivedOpts, { debounceMs: 150 });
  const archivedAll = useMemo(
    () => mergeArchivedMembers(props.archived, archivedQuery.members),
    [props.archived, archivedQuery.members],
  );
  const all = useMemo(() => [...props.members, ...archivedAll], [props.members, archivedAll]);
  const allRef = useRef(all);
  allRef.current = all;

  const storybookProbeRev = useStorybookProbes(props.views.map((v) => v.team.id), mode === "palette");

  const { cards, decisions } = props;
  const [plans, setPlans] = useState<PaletteItem[]>([]);
  const squadKey = JSON.stringify(props.views.filter((v) => v.team.id !== UNASSIGNED.id).map((v) => v.team.id));
  useEffect(() => {
    if (!paletteOpen) return;
    setPlans([]);
    const controller = new AbortController();
    const squadIds: string[] = JSON.parse(squadKey);
    for (const squadId of squadIds) {
      void loadPalettePlans(squadId, controller.signal).then((items) => {
        if (!controller.signal.aborted) setPlans((current) => [...current, ...items]);
      });
    }
    return () => controller.abort();
  }, [paletteOpen, squadKey]);
  const items = useMemo<PaletteItem[]>(() => {
    // E2 (bug-1206e): only the open palette lists items; building them for ~1200 agents on every roster event while closed cost
    // 40-80 ms/s of main thread (docs/lanes/bug-chaser/perf-1206e.md).
    if (!paletteOpen) return [];
    if (bound) return [];
    const act = (id: string, label: string, keywords?: string): PaletteItem => {
      const keys = bindingLabel(bindings, id);
      return { id: `action:${id}`, kind: "action", label: keys ? `${label} (${keys})` : label, hint: "", keywords };
    };
    const agents = all.map<PaletteItem>((m) => {
      const label = cleanTitle(m.agent.title) || m.agent.id.slice(0, 8);
      let rankKey = label;
      if (rankKey.startsWith("★ ")) rankKey = rankKey.slice(2);
      const ord = m.agent.labels?.ord;
      const suffix = ord ? ` ord${ord}` : "";
      if (suffix && rankKey.toLowerCase().endsWith(suffix.toLowerCase())) rankKey = rankKey.slice(0, -suffix.length);
      return {
        id: `agent:${m.agent.id}`,
        kind: "agent",
        agentId: m.agent.id,
        objectRef: formatObjectRef("agent", m.agent.id),
        label,
        rankKey: rankKey.trim().toLowerCase(),
        hint: `${m.team.name} ${AGENT_TYPE_LABEL[m.agentType]} ${m.agent.status}${m.agent.archivedAt ? " archived" : ""}`,
        ts: m.agent.updatedAt,
      };
    });
    const teams = props.views.map<PaletteItem>((v) => ({
      id: `team:${v.team.id}`, kind: "team", label: v.team.name, hint: "squad team",
      objectRef: formatObjectRef("project", v.team.id), squadId: v.team.id,
    }));
    const names = new Map(props.views.map((v) => [v.team.id, v.team.name]));
    const laneItems = props.views.flatMap((v) => v.lanes
      .filter(({ lane }) => lane.id !== "_other" && !isRemovedLane(lane))
      .map<PaletteItem>(({ lane }) => {
        const objectRef = formatObjectRef("lane", `${v.team.id}/${lane.id}`);
        return { id: objectRef, kind: "lane", label: lane.name, hint: `${v.team.name} @${laneCode(v.team, lane.id)}`, objectRef, squadId: v.team.id, laneId: lane.id };
      }));
    const cardItems = cards.map<PaletteItem>((card) => {
      const objectRef = formatObjectRef("card", card.id);
      return { id: objectRef, kind: "card", label: card.title || card.id, hint: `${card.id} · ${card.laneId} · ${names.get(card.teamId) ?? card.teamId}`, objectRef, squadId: card.teamId, laneId: card.laneId, cardId: card.id };
    });
    const decisionItems = decisions.map<PaletteItem>((d) => {
      const objectRef = formatObjectRef("decision", d.id);
      return { id: objectRef, kind: "decision", label: d.ask, hint: `${d.id} · ${d.lane} · ${d.squadName ?? d.squad}`, objectRef, squadId: d.squad, laneId: d.lane, decisionId: d.id };
    });
    const ops = all.flatMap<PaletteItem>((m) => {
      const t = cleanTitle(m.agent.title) || m.agent.id.slice(0, 8);
      const del: PaletteItem = { id: `action:delete:${m.agent.id}`, kind: "action", label: `Delete Agent: ${t}`, hint: "permanent" };
      const rel: PaletteItem = { id: `action:reload:${m.agent.id}`, kind: "action", label: `Reload Agent: ${t}`, hint: "" };
      return m.agent.archivedAt ? [del] : [del, rel];
    });
    // T2: Storybook is reached via the Code | Storybook tabs (Normal) and this command (keyboard / Psycho); hidden once a project is known-missing.
    // Pure cache read (no fetch during render); useStorybookProbes triggers throttled probes in an effect and bumps storybookProbeRev on resolution.
    const storybooks = props.views.filter((v) => !isStorybookMissing(v.team.id)).map<PaletteItem>((v) => ({ id: `action:storybook:${v.team.id}`, kind: "action", label: `Open Storybook: ${v.team.name}`, hint: "storybook" }));
    const curSquadId = getCurrentSquadId();
    const crunches = crunchPaletteItems(props.views.filter((v) => getTeams().some((t) => t.id === v.team.id)).map((v) => ({ id: v.team.id, name: v.team.name, on: getTeams().find((t) => t.id === v.team.id)?.vibeMode === true })), curSquadId, q);
    const curTeam = curSquadId ? getTeams().find((t) => t.id === curSquadId) : undefined;
    const curView = curSquadId ? props.views.find((v) => v.team.id === curSquadId) : undefined;
    const laneCrunches = curTeam
      ? crunchLanePaletteItems({
          id: curTeam.id,
          name: curTeam.name,
          vibeMode: curTeam.vibeMode,
          lanes: [
            ...(curTeam.lanes ?? []),
            ...(curView?.lanes ?? []).map((x) => x.lane).filter((l) => l.dynamic && !isLaneRemoved(curTeam, l.id)),
          ].map((l) => ({
            ...l,
            name: laneDisplayName(curTeam, l.id, [l]),
            code: laneCode(curTeam, l.id),
          })),
        }, q)
      : [];
    const stopCandidates = props.members.map((m) => ({
      agent: m.agent,
      teamId: m.team.id,
      teamName: m.team.id === UNASSIGNED.id ? undefined : m.team.name,
    }));
    const stops = runningCwds(props.members.map((m) => m.agent)).map<PaletteItem>((c) => ({
      id: `action:stopcwd:${c.cwd}`,
      kind: "action",
      label: `Stop Running Agents in ${stopCwdLabel(c.cwd, stopCandidates)} (${c.count})`,
      hint: "bulk stop workspace",
    }));
    const hasQuery = Boolean(q.trim());
    return [
      act("new", "New Agent"),
      act("conference", "Conference Room"),
      act("quickOpen", "Quick Open File…"),
      act("findInFiles", "Find in Files…"),
      plain ? act("search", "Search Chats…", "transcripts") : act("search", "Search All Transcripts…"),
      act("shortcuts", "Keyboard Shortcuts"),
      act("settings", "Settings"),
      act("focus", "Toggle Focus Mode"),
      act("reopen", "Reopen Closed Tab"),
      ...stops,
      ...props.views.map<PaletteItem>((v) => ({ id: `action:darkroom:${v.team.id}`, kind: "action", label: `Open Darkroom: ${v.team.name}`, hint: "darkroom" })),
      ...props.views.map<PaletteItem>((v) => ({ id: `action:blueprint:${v.team.id}`, kind: "action", label: `Open Blueprint: ${v.team.name}`, hint: "blueprint" })),
      ...storybooks,
      ...crunches,
      ...(hasQuery ? laneCrunches : []),
      ...teams,
      ...laneItems,
      ...cardItems,
      ...decisionItems,
      ...plans,
      ...agents,
      ...ops,
      ...(hasQuery ? [] : laneCrunches),
      // Last so an empty query still lists agents first; typing "settings" or a setting name finds them.
      ...settingsPaletteItems().map<PaletteItem>((s) => ({ id: `action:${s.id}`, kind: "action", label: s.label, hint: "settings", keywords: s.keywords })),
    ];
  }, [all, props.members, props.views, bindings, paletteOpen, q, storybookProbeRev, bound, cards, decisions, plans, plain]);

  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    if (mode !== "palette") setShowAll(false);
  }, [mode]);
  const canOpenConference = Boolean(props.actions.conference);
  const win = useMemo(() => {
    const available = canOpenConference ? items : items.filter(item => item.id !== "action:conference");
    const matches = filterPalette(available, q);
    const term = q.trim().toLowerCase();
    const rank = (item: PaletteItem) => {
      if (item.objectRef?.toLowerCase() === term) return 3;
      // A lead named for its lane still gets the jump via its structured alias (no title pattern matching).
      if (item.rankKey && item.rankKey === term) return 2;
      return item.label.toLowerCase() === term ? 1 : 0;
    };
    if (term) matches.sort((a, b) => rank(b) - rank(a));
    return paletteWindow(matches, q, showAll);
  }, [items, q, showAll, canOpenConference]);
  const shown = win.rows;
  const expand = () => {
    setShowAll(true);
    setSel(shown.length); // first row that was hidden
  };

  /** The jumped-to drawer mounts after the palette closes; retry until its visible composer exists. Inactive panes stay mounted (display:none), so scope by agent and visibility. */
  const focusComposer = (agentId: string, tries = 20) => {
    const cur = document.activeElement as HTMLElement | null;
    if (cur && cur !== document.body && !cur.closest(".cmd-palette, .modal-back") && (/^(INPUT|TEXTAREA|SELECT)$/.test(cur.tagName) || cur.isContentEditable)) return;
    const ta = document.querySelector<HTMLTextAreaElement>(`.pane-slot[data-agent="${CSS.escape(agentId)}"] .composer-row textarea`);
    if (ta && ta.offsetParent !== null) ta.focus({ preventScroll: true });
    else if (tries > 0) setTimeout(() => focusComposer(agentId, tries - 1), 50);
  };

  const run = (it: PaletteItem) => {
    setMode(null);
    const id = it.id.slice(it.id.indexOf(":") + 1);
    if (it.kind === "agent") {
      const m = all.find((x) => x.agent.id === id);
      if (m) {
        props.onAgent(m);
        focusComposer(m.agent.id);
      }
    } else if (it.kind === "team") {
      props.onTeam(id);
      openDraftProject(id);
    }
    else if (it.kind === "lane" && it.squadId && it.laneId) props.onLane(it.squadId, it.laneId);
    else if (it.kind === "card" && it.squadId && it.cardId) props.onCard(it.squadId, it.cardId);
    else if (it.kind === "decision") props.onDecision();
    else if (it.kind === "plan" && it.planPath && it.squadId && it.laneId) {
      const lane = props.views.find((v) => v.team.id === it.squadId)?.lanes.find((l) => l.lane.id === it.laneId);
      const member = isLive(lane?.brainstorm) ? lane.brainstorm : lane?.lead;
      if (isLive(member)) {
        props.onAgent(member);
        openInFiles(member.agent.id, it.planPath);
      } else props.onLane(it.squadId, it.laneId);
    }
    else if (id.startsWith("delete:") || id.startsWith("reload:")) {
      const target = all.find((x) => x.agent.id === id.slice(id.indexOf(":") + 1));
      if (!target) return;
      if (id.startsWith("delete:")) requestAgentOp({ kind: "delete", agent: target.agent });
      else void reloadAgent(target.agent.id).catch((e) => alert(`Could not reload: ${e}`));
    } else if (id.startsWith("crunch-lane:")) {
      const rest = id.slice("crunch-lane:".length);
      const sep = rest.indexOf(":");
      if (sep > 0) {
        const tid = rest.slice(0, sep);
        const lid = rest.slice(sep + 1);
        const t = getTeams().find((x) => x.id === tid);
        if (t) void setLaneCrunchMode(tid, lid, nextLaneCrunch(t, lid), laneDisplayName(t, lid));
      }
    } else if (id.startsWith("crunch:")) {
      const tid = id.slice("crunch:".length);
      void setCrunchMode(tid, !(getTeams().find((t) => t.id === tid)?.vibeMode === true));
    } else if (id.startsWith("blueprint:")) {
      const v = props.views.find((x) => x.team.id === id.slice("blueprint:".length));
      if (v) openBlueprint(v.team.id, v.team.name);
    } else if (id.startsWith("darkroom:")) {
      const v = props.views.find((x) => x.team.id === id.slice("darkroom:".length));
      if (v) openDarkroom(v.team.id, v.team.name);
    } else if (id.startsWith("storybook:")) {
      const v = props.views.find((x) => x.team.id === id.slice("storybook:".length));
      if (v) openStorybook(v.team.id, v.team.name);
    } else if (id.startsWith("stopcwd:")) {
      const cwd = id.slice("stopcwd:".length);
      const agents = bulkStopTargets(props.members.map((m) => ({ agent: m.agent, teamId: m.team.id })), { cwd });
      if (agents.length) requestAgentOp({ kind: "stop", title: `Stop all running agents in ${cwd}?`, agents });
    } else runAction(id);
  };

  const pick = (item: PaletteItem, bindOnly = false) => {
    if (!item.objectRef || (!bindOnly && jumpsOnPick(item))) return run(item);
    setBound(item);
    setQ("");
    setFeedback(null);
    input.current?.focus();
  };

  const unbind = () => {
    setBound(null);
    setQ("");
    setSel(0);
    setFeedback(null);
    input.current?.focus();
  };

  const boundRouting = useMemo(() => {
    if (!bound) return null;
    const card = bound.cardId ? cards.find((item) => item.id === bound.cardId) : undefined;
    if (bound.kind === "card" && !card) return null;
    const decision = bound.decisionId ? decisions.find((item) => item.id === bound.decisionId) : undefined;
    if (bound.kind === "decision" && !decision) return null;
    const target = {
      ...bound,
      squadId: card?.teamId ?? bound.squadId,
      laneId: card?.laneId ?? bound.laneId,
      recipientName: decision?.asker?.live ? cleanTitle(decision.asker.title) : undefined,
      buttonOnly: Boolean(decision?.buttonOnly || decision?.kind === "action" || decision?.action || decision?.cardType === "owner-confirm"),
    };
    const recipients = paletteRecipients(props.views, props.members);
    const destination = resolvePaletteDestination(target, recipients);
    // F13: an ask is drafted in the One Chat of the object's project. Decision replies still go to the Decision Desk.
    // An agent in UNASSIGNED has no project page or Overlord of its own, so resolve to the fallback chat's project (e.g. hub).
    const rawProjectId = target.squadId ?? props.members.find((m) => m.agent.id === bound.agentId)?.team.id ?? null;
    const projectId = rawProjectId === UNASSIGNED.id ? null : rawProjectId;
    const chat = destination?.kind === "send" ? resolveRightChatTarget(props.views, projectId) : null;
    return { target, recipients, destination, chat: chat?.agent ? { agentId: chat.agent.id, label: chat.label, projectId: projectId ?? chat.view.team.id } : null };
  }, [bound, cards, decisions, props.views, props.members]);
  // Read at render and again at Enter, so a shell switch or the fold flag changing while the palette is open is honoured.
  const currentDraft = (): { agentId: string; label: string; projectId: string } | null => (boundRouting?.chat && paletteFoldOn() && oneChatOnScreen() ? boundRouting.chat : null);
  const draftNow = currentDraft();
  const recipientPreview = boundRouting?.target.buttonOnly
    ? "Click Yes or No on the Decision Desk card"
    : draftNow
      ? `Draft to ${draftNow.label} (not sent)${q.trim() ? " · Enter to draft" : ""}`
      : boundRouting?.destination?.recipientName;

  const openDraftProject = (projectId: string) => {
    // Through the URL, like the Decision Desk jump: onTeam alone leaves an open lane chat (and its project's One Chat) on screen.
    const nextSearch = serializeUrlState({ team: projectId, agent: null }, location.search);
    if (nextSearch !== location.search) {
      navigateFromPhoneLayersToUrl(`${location.pathname}${nextSearch}${location.hash}`);
    }
  };

  const submitAsk = async () => {
    if (!bound || pending.current || !q.trim()) return;
    if (boundRouting?.target.buttonOnly) {
      setFeedback({ error: true, text: "This approval card requires clicking Yes or No directly on the Decision Desk card." });
      return;
    }
    const route = boundRouting && routePaletteAsk(boundRouting.target, q, boundRouting.recipients);
    if (!route) {
      setFeedback({ error: true, text: "No live recipient for this object." });
      return;
    }
    // F13: where One Chat is on screen (fold flag on), an ask drafts into the project's One Chat and opens it.
    const draft = currentDraft();
    if (route.kind === "send" && draft) {
      // The palette named this recipient, so a project without an Overlord shows that chat instead of its start screen.
      chooseFallbackChat(draft.projectId, draft.agentId);
      setMode(null);
      draftInOneChat(draft.agentId, draftContextPrefix(bound.kind, bound.label) + route.text, () => openDraftProject(draft.projectId));
      return;
    }
    // Cockpit guard: with the fold on but no One Chat on screen, the cockpit grid still never sends from the palette, it only stages a draft.
    // Stage under the same resolved One Chat agent (boundRouting.chat) that draftInOneChat uses, with draftContextPrefix, so opening that
    // project's One Chat shows the text and its subject. With no resolvable chat, keep the ask in the box instead of staging it.
    // The F13 "off" flag is the explicit opt-out back to direct send. Pages with neither a One Chat nor the cockpit grid (classic, Psycho, phone) send on Enter.
    if (route.kind === "send" && paletteFoldOn() && document.querySelector(".shell-v2-cockpit-grid")) {
      const chat = boundRouting?.chat;
      if (!chat) {
        setFeedback({ text: `No ${route.recipientName} chat to draft in here. Nothing was sent.` });
        return;
      }
      chooseFallbackChat(chat.projectId, chat.agentId);
      prefillOverlordChat(chat.agentId, draftContextPrefix(bound.kind, bound.label) + route.text);
      if (parseUrlState(location.search).team?.toLowerCase() !== chat.projectId.toLowerCase()) {
        openDraftProject(chat.projectId);
      }
      setQ("");
      setFeedback({ text: `Added to the ${chat.label} chat draft. Nothing was sent.` });
      return;
    }
    const openSession = session.current;
    pending.current = true;
    setSending(true);
    setFeedback(null);
    try {
      let recipient = route.recipientName;
      if (route.kind === "send") await sendMessage(route.agentId, route.text);
      else {
        const response = await dispatchAnswerBatch([route.answer]);
        const result = response.results.find((item) => item.id === route.answer.id);
        if (result?.status !== "delivered" || result.already) {
          throw new Error(result?.error ?? response.error ?? "This decision is no longer open.");
        }
        if (result.target) recipient = boundRouting?.recipients.agents.get(result.target)?.name ?? recipient;
      }
      if (session.current === openSession) {
        setQ("");
        setFeedback({ text: `Sent to ${recipient}` });
      }
    } catch (error) {
      if (session.current === openSession) setFeedback({ error: true, text: `Could not send: ${(error as Error).message}` });
    } finally {
      pending.current = false;
      setSending(false);
    }
  };

  /** Palette actions by id; the keymap runs the same ones. */
  const runAction = (id: string) => {
    setMode(null);
    if (id === "new") props.actions.newAgent();
    else if (id === "conference") props.actions.conference?.();
    else if (id === "search") setMode("search");
    else if (id === "shortcuts") setMode("shortcuts");
    else if (id === "settings") props.actions.settings();
    else if (id.startsWith("setting:")) props.actions.settings(id.slice("setting:".length));
    else if (id === "focus") props.actions.toggleFocus();
    else if (id === "reopen") {
      const last = closed.current.pop();
      if (last) openAgent(last);
    } else if (id === "quickOpen" || id === "findInFiles") openMode(id);
  };

  const runCommandRef = useRef<(id: string, target: HTMLElement | null) => void>(() => {});
  runCommandRef.current = (id, target) => {
    if (id === "palette") {
      setQ("");
      setSel(0);
      if (modeRef.current === "palette") dismissRef.current();
      else openMode("palette");
    } else if (id === "quickOpen" || id === "findInFiles") {
      if (modeRef.current === id) dismissRef.current();
      else openMode(id);
    } else if (id === "needsYou") props.actions.needsYou?.();
    else if (KEY_COMMANDS.some((c) => c.id === id && (c.scope ?? "global") === "global")) runAction(id);
    else window.dispatchEvent(new CustomEvent(KEY_COMMAND_EVENT, { detail: { id, target } }));
  };

  return (
    <>
      <ContextMenuHost />
      <AgentOpConfirmHost />
      {mode === "shortcuts" && <ShortcutSheet onClose={dismiss} bindings={bindings} onEdit={() => runAction("setting:keybindings")} />}
      {mode === "quickOpen" && <QuickOpen agent={navAgent} onClose={dismiss} />}
      {mode === "findInFiles" && <FindInFiles agent={navAgent} onClose={dismiss} />}
      {mode === "search" && (
        <TranscriptSearch
          members={all}
          onPick={(m) => {
            setMode(null);
            props.onAgent(m);
            focusComposer(m.agent.id);
          }}
          onClose={dismiss}
        />
      )}
      {mode === "palette" && (
        <div className="modal-back" onMouseDown={dismiss}>
          <div className="cmd-palette" data-testid="command-palette" role="dialog" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()}>
            <div className="boring-palette-input">
              {bound && (
                <span className="boring-palette-chip" title={bound.label}>
                  <span className="boring-palette-chip-kind">{bound.kind === "team" ? "project" : bound.kind} ·</span>
                  <span>{bound.label}</span>
                  <button type="button" aria-label="Remove selected object" disabled={sending} onClick={unbind}>×</button>
                </span>
              )}
              <input
                autoFocus
                ref={input}
                data-testid="command-palette-input"
                aria-label={bound ? "Ask" : "Search commands and objects"}
                value={q}
                readOnly={sending && Boolean(bound)}
                placeholder={bound ? "Type an ask and press Enter…" : "Search commands or pick an object…"}
                onChange={(e) => {
                  setQ(e.target.value);
                  setSel(0);
                  setFeedback(null);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (bound) {
                    if (sending) return;
                    if (e.key === "Backspace" && !q) unbind();
                    if (e.key === "Enter") {
                      e.preventDefault();
                      if (q.trim()) void submitAsk();
                      else if (!feedback && !e.repeat) run(bound);
                    }
                    return;
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (win.count > 0) setSel((s) => Math.min(win.count - 1, s + 1));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSel((s) => Math.max(0, s - 1));
                  } else if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && shown[sel]?.objectRef)) {
                    e.preventDefault();
                    if (shown[sel]) pick(shown[sel], e.key === "Tab");
                    else if (win.hidden > 0 && sel === shown.length) expand();
                  }
                }}
              />
            </div>
            {bound && (
              <div className="boring-palette-footer">
                <span className={feedback ? "boring-palette-toast" : "boring-palette-preview"} role={feedback?.error ? "alert" : "status"} data-error={feedback?.error || undefined}>
                  {feedback?.text ?? (sending ? "Sending…" : recipientPreview ? `→ ${recipientPreview}` : "No live recipient — jump only")}
                </span>
                <button type="button" disabled={sending} onClick={() => run(bound)}>
                  {bound.kind === "decision" ? "Open Decision Desk" : `Jump to ${bound.kind === "team" ? "project" : bound.kind}`}
                  {!feedback && !sending && !q.trim() && <kbd aria-hidden="true">Enter</kbd>}
                </button>
              </div>
            )}
            {!bound && <div className="cmd-list">
              {shown.length === 0 && <div className="cmd-empty muted">No matches</div>}
              {shown.map((it, i) => (
                <button key={it.id} className={`cmd-item ${i === sel ? "on" : ""}`} data-testid="command-palette-item" onMouseEnter={() => setSel(i)} onClick={() => pick(it)}>
                  <span className="cmd-item-label">
                    <span className="cmd-kind">{it.kind}</span> <b>{it.label}</b>
                    {(it.kind === "lane" || it.kind === "card") && it.squadId && it.laneId && (
                      <LaneStageBadges summary={laneStages?.[it.squadId]?.[it.laneId]} />
                    )}
                    {it.hint && (
                      <span className="muted small">
                        {" "}
                        · {it.hint}{it.kind === "agent" && <> · <Ago iso={it.ts} /></>}
                      </span>
                    )}
                  </span>
                  {i === sel && <span className="cmd-key-hint">{!it.objectRef ? "Enter to run" : jumpsOnPick(it) ? "Enter to jump · Tab to ask" : "Enter / Tab to ask"}</span>}
                </button>
              ))}
              {win.hidden > 0 && (
                <button className={`cmd-item cmd-show-all ${sel === shown.length ? "on" : ""}`} data-testid="command-palette-show-all" onMouseEnter={() => setSel(shown.length)} onClick={expand}>
                  <b>Show all ({shown.length + win.hidden})</b>
                </button>
              )}
              {archivedQuery.loading && (
                <div className="cmd-empty muted small" role="status" data-testid="command-palette-archived-loading">
                  Searching archived agents…
                </div>
              )}
              {!archivedQuery.loading && archivedQuery.hasMore && (
                <button type="button" className="cmd-item muted small" data-testid="command-palette-archived-more" onClick={archivedQuery.loadMore}>
                  Load more archived ({archivedQuery.agents.length} of {archivedQuery.total})
                </button>
              )}
            </div>}
          </div>
        </div>
      )}
    </>
  );
}
