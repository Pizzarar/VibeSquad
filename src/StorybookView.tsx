// Storybook view (SB5, docs/PLAN_STORYBOOK_V1.md). READ-ONLY: quest web per trader chain, per-location, per-character,
// findings list. Data: GET /api/storybook/:project (SB4) in the SB1 snapshot shape. All grouping/filter/Mermaid logic is in storybookLogic.ts.
// Entry: the Code | Storybook tabs, the "Open Storybook: <project>" palette command, the phone ⋯ entry → openStorybook(); App renders this instead of the cockpit.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { MermaidView } from "./MermaidView";
import { rootZoom } from "./pinMenuPlace";
import {
  SB_CATEGORIES, SB_CATEGORY_LABEL, NO_STORYBOOK,
  SB_CATEGORY_HELP, signalCard, buildListItems, chainToMermaid, checkLabel, characterViews, groupCharacterViews, countByCategory, entityCard, entityNavTarget, filterItems, fmtSource,
  FINDING_SCOPE_HELP, FINDING_SCOPE_LABEL, effectiveScope, findingCategory, isDevTodoFinding, isProblem, partitionDismissedItems, problemCount, scopeCounts, scopeItems,
  CHECK_REASON_MAX_LEN, type DismissedListEntry, type FindingScope, type SbCheckDismissal, type SbCheckDismissalsState,
  entityKey, indexEntities, auditCounts, buildTextChanges, canMarkChangesSeen, type SbChanges, interpretLoad, interpretRefresh, questChains, shortSha, describeFreshness, refDisplayLabel, snapshotUrl, toggleCategory, cleanTodo,
  speakerKeyOf,
  EMPTY_SB_SEL, initialSbNav, isSameSbNav, nextSbNav, readSbNav, sbCloseSteps, sheetBackLabel, type SbNavState, type SbQuestMode, type SbStationView, type SbTab,
  type EntityIndex, type LoadState, type SbCategory, type SbEntity, type SbFinding, type SbSnapshot, type ListItem,
} from "./storybookLogic";
import { closeBlueprint, getBlueprintTarget, takeBlueprintReplace } from "./blueprintNavigation";
import { closeDarkroom, getDarkroomTarget, takeDarkroomReplace } from "./darkroomNavigation";
import { ProjectTabs } from "./ProjectTabs";
import { StorybookHome } from "./StorybookHome";
import { StorybookReadBackoff } from "./storybookReadBackoff";
import { createDefaultVaultUiState, StorybookVault, type VaultStatus, type VaultUiState } from "./StorybookVault";
import type { TextChanges, TextPreset } from "./StorybookText";
import { StorybookText, type TextFocus } from "./StorybookText";
import { buildReviewRows } from "./storybookReview";
import { StorybookArc } from "./StorybookArc";
import { AuthorResultBanner, MarkBatch, MarkButtons, MarksBar, useMarks, type AuthorBeforeResult, type MarksApi } from "./StorybookMarks";
import { StorybookItems } from "./StorybookItems";
import { StorybookGlossary } from "./StorybookGlossary";
import { CharacterSheet, EnemySheet, MapSheet, type ChipRenderer } from "./StorybookSheet";
import { applyLiveMarks, liveLineBucket, type ProgressAreaId, type ProgressTextBucket, type SbProgress } from "./storybookProgressLogic";
import { StorybookGuide } from "./StorybookGuide";
import { setGuideDismissed, shouldAutoOpenGuide, type GuideStep } from "./storybookGuideLogic";
import { entityTarget, hasSessionError } from "./storybookMarksLogic";
import { buildAdoptMark, matchSuggestions, prepareAdoptGroup, type FlaggedCardItem, type MatchedSuggestion, type SbSuggestionsPayload } from "./storybookSuggestionsLogic";
import { noStorybookReason, plainBreak, taskWords } from "./storybookPlain";
import { BreakFixPanel, BreakFixResultBanner, type ResolvedFixState } from "./StorybookBreakFix";
import { breakMatchKey, classifyBreakFix, codeBreakReason, groupStoryBreaks, type BreakFixPlan, type BreakGroup, type BreakLike } from "./storybookBreakFixLogic";
import { vsListProjectMedia } from "./vsFiles";
import { TEAMS, getTeams, subscribeTeams, teamsSettledNow, useTeams } from "./teams";
import { StudioWorkspace } from "./storybook/StudioWorkspace";
import { storybookProjectFromSearch, storybookUrlWithProject } from "./storybook/studioGraphModel";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import { useSkin } from "./useSkin";
import { isPhoneBackPop, navigateFromPhoneLayers, usePhoneBackLayer, withoutPhoneLayers } from "./phoneBack";
import { opensWhen, placesOf, playerKnows, questReadingOrder, routeTo } from "./storybookPlaythrough";
import "./storybook.css";

// ── open/close store (module-level, like openOverlay) ───────────────────────────
type Target = { projectId: string; name: string } | null;
let target: Target = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
// The open Storybook is mirrored in the URL (?sb=<project>, or a Studio finding's squad/ws/node link).
const urlProject = (): string | null => (typeof location === "undefined" ? null : storybookProjectFromSearch(location.search));
const withSb = (projectId: string | null): string => storybookUrlWithProject(location.href, projectId);
let pushed = false;
let popped = false; // U2: the open Storybook is a ?sb= entry Back/Forward landed on (not openStorybook's push, not a cold link)
let replaceUntil = 0;
let stripOnPop = false; // cold close: the popstate that lands on the first Storybook entry strips ?sb= in place instead of reopening
let backUntil = 0; // U1 r2: a close's history.back() is in flight until its popstate (bounded, in case it never arrives)
/** After a forward-nav close ("replace"), the next URL sync should replaceState (the stripped entry is reused, so history has no duplicate). */
export function takeStorybookReplace(): boolean {
  const r = Date.now() < replaceUntil;
  replaceUntil = 0;
  return r;
}
export function openStorybook(projectId: string, name?: string, opts?: { replace?: boolean }): void {
  const switching = Boolean(getDarkroomTarget() || getBlueprintTarget());
  const owned = !switching || Boolean(history.state?.dr || history.state?.bp);
  if (switching) {
    closeBlueprint("replace");
    takeBlueprintReplace();
    closeDarkroom("replace");
    takeDarkroomReplace();
  }
  target = { projectId, name: name || projectId };
  if (switching) history.replaceState(owned ? { sb: projectId } : null, "", withSb(projectId));
  else if (opts?.replace === true) history.replaceState({ sb: projectId }, "", withSb(projectId));
  else history.pushState({ sb: projectId }, "", withSb(projectId));
  pushed = owned;
  popped = false;
  stripOnPop = false;
  emit();
}
/**
 * mode "back" (user Back/Esc): undo our own pushed entry with history.back() while it is still the current entry.
 * mode "replace" (forward navigation: palette/sidebar/Ctrl+J, which push their own entry next): strip ?sb= and our entry state
 * in place, synchronously, never history.back() (it is async and would land after, and undo, the navigation).
 * Re-entry safe: target/pushed are cleared before anything async, so a second call (double Esc / double click) is a no-op.
 */
export function closeStorybook(mode?: unknown): void {
  if (!target) return;
  const replace = mode === "replace"; // anything else (a click event handed in as a handler, undefined) means user Back
  const mine = Boolean(urlProject()) && ((pushed && history.state?.sb === target.projectId) || popped);
  const depth = readSbNav(history.state)?.depth ?? 0;
  target = null;
  pushed = false;
  popped = false;
  if (replace) replaceUntil = Date.now() + 1000;
  const steps = sbCloseSteps(mine, depth, replace);
  const strip = () => { if (urlProject() || history.state?.sb) history.replaceState(null, "", withSb(null)); };
  if (steps.go !== 0) {
    backUntil = Date.now() + 1000;
    // cold link / reload: rewind to the first Storybook entry, then strip it in place (popstate handler) so Back can't reopen a leftover ?sb= entry
    stripOnPop = steps.strip;
    // Single-step rewind uses history.back() directly (Desk nav-history R33 M1 / idea-971 contract); deeper rewinds jump with history.go().
    if (steps.go === -1) history.back();
    else history.go(steps.go); // popstate finds no ?sb= and target already null: nothing more to do
  } else if (steps.strip) strip();
  emit();
}
if (typeof window !== "undefined") {
  const id0 = urlProject();
  target = id0 ? { projectId: id0, name: id0 } : null; // reload / shared link
  window.addEventListener("popstate", () => {
    backUntil = 0;
    if (stripOnPop) {
      stripOnPop = false;
      if (urlProject() || history.state?.sb) history.replaceState(null, "", withSb(null));
      return;
    }
    const id = urlProject();
    if (!id) { if (target) { target = null; pushed = false; popped = false; emit(); } return; }
    // U2 (idea-971): a ?sb= entry reached by Back/Forward is one of this session's entries, so Esc / Close on it goes Back, as right after
    // opening. Stripping ?sb= in place (the cold-link close) could leave two identical entries side by side: a dead Back press.
    if (target?.projectId !== id) { popped = true; target = { projectId: id, name: id }; emit(); }
  });
}
/** Live value (module state) for effects that run in the commit that opened / closed the takeover (App's URL sync). */
export const getStorybookTarget = (): Target => target;
/** U1 r2: true between a close's history.back() and its popstate. BoringApp remounts (target already null) before the pop lands, and
 * the URL still names the Storybook entry: App's URL sync must not write until the pop re-lands the screen (B1 then replaces). */
export const storybookBackInFlight = (): boolean => Date.now() < backUntil;
export function useStorybookTarget(): Target {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => target, () => null);
}

const studioEnabledFor = (projectId: string | null) =>
  projectId != null && TEAMS.some(team => team.id.toLowerCase() === projectId.toLowerCase() && team.studioEnabled === true);

/** One shared probe status per project behind the ⋯ menu, the topbar tabs and the phone drawer:
 *  unknown = not fetched yet; present = HEAD 2xx; missing = HEAD 404. Non-2xx / network errors clear the entry so the next read retries. */
const probe = new Map<string, "unknown" | "present" | "missing">();
const probeBackoffs = new Map<string, StorybookReadBackoff>();
// A probe can resolve after the ⋯ menu / phone drawer first reads it (slow host): notify subscribers so consumers re-render
// (same subscribe/notify shape as the `target` store above).
const probeSubs = new Set<() => void>();
const subscribeProbe = (cb: () => void) => { probeSubs.add(cb); return () => { probeSubs.delete(cb); }; };
const probeEmit = () => probeSubs.forEach((f) => f());
// Until the registry settles a Studio Squad can look like an EFI one; probing then would HEAD the EFI route and cache its 404.
// Probes requested before that wait here and run once the registry settles (Studio Squads then skip the probe).
const deferredProbes = new Set<string>();
let stopDeferredProbes: (() => void) | null = null;
function deferProbe(projectId: string): void {
  deferredProbes.add(projectId);
  stopDeferredProbes ??= subscribeTeams(() => {
    if (!teamsSettledNow()) return;
    stopDeferredProbes?.();
    stopDeferredProbes = null;
    const ids = [...deferredProbes];
    deferredProbes.clear();
    for (const id of ids) probeStorybook(id);
    probeEmit();
  });
}
/** Known-missing probe (UX R18 m6): true once a project is known to have no Storybook (404), so the ⋯ menu can hide. */
export function probeStorybook(projectId: string): boolean {
  if (!teamsSettledNow()) { deferProbe(projectId); return false; }
  if (studioEnabledFor(projectId)) return false;
  const backoff = probeBackoffs.get(projectId);
  if (!probe.has(projectId) && (!backoff || backoff.retryDue())) {
    probe.set(projectId, "unknown");
    const failed = () => {
      const retry = probeBackoffs.get(projectId) ?? new StorybookReadBackoff();
      retry.failed();
      probeBackoffs.set(projectId, retry);
      probe.delete(projectId);
      probeEmit();
    };
    // An empty probe (204) or a legacy 404 is a definite answer.
    void fetch(`${api(projectId)}?probe=1`, { method: "HEAD" }).then((r) => {
      if (!r.ok && r.status !== 204 && r.status !== 404) { failed(); return; }
      probeBackoffs.delete(projectId);
      probe.set(projectId, r.status === 204 || r.status === 404 ? "missing" : "present");
      probeEmit();
    }, failed);
  }
  return probe.get(projectId) === "missing";
}

/** Pure cache read (no fetch): true once a project is known to have no Storybook (404). */
export function isStorybookMissing(projectId: string): boolean {
  return !studioEnabledFor(projectId) && probe.get(projectId) === "missing";
}

/** Probe a project when its retry window allows. Call from effects only. */
export function ensureStorybookProbe(projectId: string): void {
  if (!probe.has(projectId)) probeStorybook(projectId);
}

/** Subscribe to probe store updates and trigger throttled probes for a list of projects in an effect. */
export function useStorybookProbes(projectIds: readonly string[], active = true): number {
  const [rev, setRev] = useState(0);
  useEffect(() => subscribeProbe(() => setRev((n) => n + 1)), []);
  const key = projectIds.join("\n");
  useEffect(() => {
    if (!active || !key) return;
    for (const id of key.split("\n")) ensureStorybookProbe(id);
  }, [active, key]);
  return rev;
}

function useStorybookProbe(projectId: string | null): void {
  useEffect(() => {
    if (!projectId) return;
    ensureStorybookProbe(projectId);
    const onFocus = () => ensureStorybookProbe(projectId);
    const onVis = () => { if (document.visibilityState === "visible") ensureStorybookProbe(projectId); };
    if (typeof window !== "undefined") window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, [projectId]);
}

/** Subscribe to the known-missing probe and re-render when it resolves (useStorybookTarget pattern). */
export function useStorybookMissing(projectId: string | null): boolean {
  useTeams();
  const studio = studioEnabledFor(projectId);
  const isMissing = useSyncExternalStore(
    subscribeProbe,
    () => (projectId ? probe.get(projectId) === "missing" : false),
    () => false,
  );
  useStorybookProbe(studio ? null : projectId);
  return !studio && isMissing;
}

/** True only once a project is KNOWN to have a Storybook (HEAD 2xx) — never optimistic, so the topbar tabs
 *  don't flicker for projects that have none. Built on the same probe store/emitter as useStorybookMissing. */
export function useStorybookPresent(projectId: string | null): boolean {
  useTeams();
  const studio = studioEnabledFor(projectId);
  const isPresent = useSyncExternalStore(
    subscribeProbe,
    () => (projectId ? probe.get(projectId) === "present" : false),
    () => false,
  );
  useStorybookProbe(studio ? null : projectId);
  return studio || isPresent;
}

// ── data ─────────────────────────────────────────────────────────────────────────
const api = (projectId: string) => `/api/storybook/${encodeURIComponent(projectId)}`;
async function call(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init);
  let body: any = null;
  try { body = await res.json(); } catch { /* non-JSON body */ }
  return { status: res.status, body };
}

// ── card popover (RefPopover look + placement: same .ref-popover classes, rootZoom clamp, hover desktop / tap coarse) ──
type CardState = { entity: SbEntity; anchor: DOMRect } | null;
const coarse = (): boolean => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

function useCard(idx: EntityIndex, onGo?: (e: SbEntity, replace?: boolean, fromCard?: boolean) => void, isSameNav?: (e: SbEntity) => boolean) {
  const [card, setCard] = useState<CardState>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  const hide = useCallback(() => { clear(); setCard(null); }, []);
  // After a programmatic jump the pointer may sit over whatever lands beneath it: drop any armed hover timer and ignore hover until
  // the pointer really moves (synthetic post-scroll mouse events carry no movement), with a 3s safety release.
  const quietUntil = useRef(0);
  const quiet = useCallback(() => {
    clear();
    quietUntil.current = Date.now() + 3000;
    const release = (e: PointerEvent) => { if (e.movementX || e.movementY) { quietUntil.current = 0; window.removeEventListener("pointermove", release); } };
    window.addEventListener("pointermove", release);
    setTimeout(() => window.removeEventListener("pointermove", release), 3100);
  }, []);
  const show = useCallback((entity: SbEntity, el: Element, delay = 0) => {
    clear();
    if (delay && Date.now() < quietUntil.current) return; // hover left under the pointer after a jump must not open a wrong card
    const anchor = el.getBoundingClientRect();
    if (delay) timer.current = setTimeout(() => setCard({ entity, anchor }), delay);
    else setCard({ entity, anchor });
  }, []);
  const cancel = useCallback(() => clear(), []);
  useEffect(() => clear, []);
  const node = card ? <CardPopover entity={card.entity} anchor={card.anchor} idx={idx} onClose={hide} onGo={onGo} isSameNav={isSameNav} /> : null;
  return { show, hide, cancel, quiet, node };
}

function CardPopover({ entity, anchor, idx, onClose, onGo, isSameNav }: { entity: SbEntity; anchor: DOMRect; idx: EntityIndex; onClose: () => void; onGo?: (e: SbEntity, replace?: boolean, fromCard?: boolean) => void; isSameNav?: (e: SbEntity) => boolean }) {
  const pop = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const c = useMemo(() => entityCard(entity, idx), [entity, idx]);
  const canNav = Boolean(onGo && entityNavTarget(entity));
  usePhoneBackLayer(true, onClose);
  useLayoutEffect(() => {
    const p = pop.current;
    if (!p) return;
    const z = rootZoom();
    const w = p.offsetWidth, h = p.offsetHeight, vw = window.innerWidth / z, vh = window.innerHeight / z, m = 4;
    const left = Math.max(m, Math.min(anchor.left / z, vw - w - m));
    const below = anchor.bottom / z + m, above = anchor.top / z - m - h;
    setPos({ left, top: below + h <= vh - m ? below : above >= m ? above : Math.max(m, vh - h - m) });
  }, [anchor, entity]);
  useEffect(() => {
    const away = (e: PointerEvent) => { if (pop.current && !pop.current.contains(e.target as Node) && !(e.target as Element).closest?.("[data-sb-card-trigger]")) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc);
    window.addEventListener("scroll", onClose, true);
    return () => { window.removeEventListener("pointerdown", away); window.removeEventListener("keydown", esc); window.removeEventListener("scroll", onClose, true); };
  }, [onClose]);
  return createPortal(
    <div ref={pop} className="ref-popover sb-card" role="dialog" aria-label={`${c.title} details`} data-testid="sb-card"
      style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
      onMouseLeave={() => { if (!coarse()) onClose(); }}>
      <div className="ref-popover-body">
        <div className="ref-popover-title">{c.title} <span className="sb-kind">{c.kindLabel}</span></div>
        {c.text && <div className="ref-popover-text">{c.text}</div>}
        <dl className="sb-card-meta">
          {c.speaker && <><dt>Speaker</dt><dd>{c.speaker}</dd></>}
          {c.area && <><dt>Area</dt><dd>{c.area}</dd></>}
          {c.status && <><dt>Status</dt><dd>{c.status}</dd></>}
          {c.ownerNote && <><dt>Owner note</dt><dd>{c.ownerNote}</dd></>}
          {c.source && <><dt>Source</dt><dd className="sb-mono">{c.source}</dd></>}
        </dl>
      </div>
      {(canNav || coarse()) && (
        <div className="ref-popover-foot">
          {canNav && (
            <button type="button" className="btn ghost small sb-btn" data-testid="sb-card-open-sheet" onClick={() => {
              const run = (replace: boolean) => { onClose(); onGo?.(entity, replace, true); };
              if (isSameNav?.(entity)) run(false);
              else navigateFromPhoneLayers(run);
            }}>Open sheet →</button>
          )}
          {coarse() && <button type="button" className="btn ghost small sb-btn" onClick={onClose}>Close</button>}
        </div>
      )}
    </div>,
    document.body,
  );
}

type CardApi = ReturnType<typeof useCard>;

/** Entity chip: hover/focus (desktop) previews the card; click navigates to the entity's sheet (or opens card if no sheet). */
function Chip({ e, card, onGo, label }: { e: SbEntity; card: CardApi; onGo?: (e: SbEntity) => void; label?: string }) {
  const canGo = Boolean(onGo && entityNavTarget(e));
  return (
    <button type="button" className={`sb-chip sb-k-${e.kind}`} data-sb-card-trigger data-sb-chip={`${e.kind}\u0000${e.id}`} data-testid={`sb-chip-${e.kind}-${e.id}`}
      onMouseEnter={(ev) => { if (!coarse()) card.show(e, ev.currentTarget, 250); }}
      onMouseLeave={() => { if (!coarse()) card.cancel(); }}
      onFocus={(ev) => { if (!coarse()) card.show(e, ev.currentTarget); }}
      onBlur={(ev) => { if (!coarse() && !(ev.relatedTarget as Element | null)?.closest?.(".sb-card")) card.hide(); }}
      onClick={(ev) => { ev.stopPropagation(); if (canGo && onGo) { card.hide(); onGo(e); } else card.show(e, ev.currentTarget); }}>
      {label ?? cleanTodo(e.display)}
    </button>
  );
}

// ── tabs ─────────────────────────────────────────────────────────────────────────
// Tab registry: fixed slots in nav order. A slot with `built: false` is hidden, so V3/V6 (Review), V4 (Items) and V10 (Glossary) each
// flip one entry and add one render case instead of re-editing the nav.
type Tab = SbTab;
const TABS: { id: Tab; label: string; built: boolean }[] = [
  { id: "home", label: "Home", built: true },
  { id: "review", label: "Review", built: true }, // hosts "Text to review" until V3/V6 fill it
  { id: "quests", label: "Quests", built: true }, // Quest web now; arcs + play order land here (V5)
  { id: "world", label: "World", built: true }, // maps (Locations)
  { id: "cast", label: "Cast", built: true }, // characters + enemies
  { id: "items", label: "Items", built: true }, // V4
  { id: "problems", label: "Problems", built: true },
  { id: "glossary", label: "Glossary", built: true }, // V10
];
const NO_SEL: Record<Tab, string | null> = EMPTY_SB_SEL;

function QuestWeb({ idx, card, sel, setSel, onGo }: { idx: EntityIndex; card: CardApi; sel: string | null; setSel: (s: string) => void; onGo: (e: SbEntity) => void }) {
  const chains = useMemo(() => questChains(idx), [idx]);
  const chain = chains.find((c) => c.traderId === sel) ?? chains[0];
  const graph = useMemo(() => (chain ? chainToMermaid(chain, idx) : null), [chain, idx]);
  if (!chain || !graph) return <p className="sb-empty">No quest steps in this snapshot.</p>;
  const onGraph = (ev: React.MouseEvent, hover: boolean) => {
    const g = (ev.target as Element).closest?.("[data-node-id]");
    const e = g ? graph.nodes[g.getAttribute("data-node-id") ?? ""] : null;
    if (!g || !e) return;
    if (hover) { if (!coarse()) card.show(e, g, 250); }
    else if (entityNavTarget(e)) { card.hide(); onGo(e); }
    else card.show(e, g);
  };
  return (
    <div>
      <div className="sb-seg" role="tablist" aria-label="Trader chains">
        {chains.map((c) => (
          <button key={c.traderId} type="button" role="tab" aria-selected={c.traderId === chain.traderId} className="sb-seg-btn" onClick={() => setSel(c.traderId)}>
            {c.trader?.display ?? c.traderId} <span className="sb-count">{c.steps.length}</span>
          </button>
        ))}
      </div>
      <div className="sb-graph" data-testid="sb-quest-graph" data-sb-card-trigger onMouseOver={(e) => onGraph(e, true)} onMouseOut={() => card.cancel()} onClick={(e) => onGraph(e, false)}>
        <MermaidView code={graph.code} />
      </div>
      <h3 className="sb-h">Steps</h3>
      <ol className="sb-steps">
        {chain.steps.map((s) => (
          <li key={s.id} className="sb-step">
            <Chip e={s} card={card} onGo={onGo} label={`${s.data?.index ?? ""}. ${cleanTodo(s.display)}`} />
            {s.links.filter((l) => l.rel !== "trader").map((l) => { const t = idx.get(l.kind, l.id); return t ? <span key={`${l.rel}\u0000${l.kind}\u0000${l.id}`} className="sb-rel"><span className="sb-rel-name">{l.rel.replace(/_/g, " ")}</span><Chip e={t} card={card} onGo={onGo} /></span> : null; })}
          </li>
        ))}
      </ol>
    </div>
  );
}

type QuestMode = SbQuestMode;
const QUEST_MODES: [QuestMode, string][] = [["arcs", "Story arcs"], ["order", "Play order"], ["web", "Quest web"]];
function QuestsTab({ snap, idx, card, sel, setSel, onGo, openLine, renderChip, marks, mode, setMode, onMarkSeen, seenBusy, canMarkSeen, breaks, onSendToLane }: { snap: SbSnapshot; idx: EntityIndex; card: CardApi; sel: string | null; setSel: (s: string) => void; onGo: (e: SbEntity) => void; openLine: (e: SbEntity) => void; renderChip: ChipRenderer; marks?: MarksApi; mode: QuestMode; setMode: (m: QuestMode) => void; onMarkSeen?: () => void; seenBusy?: boolean; canMarkSeen?: boolean; breaks?: readonly BreakLike[]; onSendToLane?: (b: BreakLike) => void }) {
  const chip = renderChip;
  return (
    <div>
      <div className="sb-seg" role="tablist" aria-label="Quest views">
        {QUEST_MODES.map(([m, l]) => <button key={m} type="button" role="tab" aria-selected={mode === m} className="sb-seg-btn" onClick={() => setMode(m)}>{l}</button>)}
      </div>
      {mode === "web" ? <QuestWeb idx={idx} card={card} sel={sel} setSel={setSel} onGo={onGo} /> : <StorybookArc arc={snap.arc} idx={idx} chip={chip} openLine={openLine} mode={mode} marks={marks} breaks={breaks} snapSha={snap.sha} onSendToLane={onSendToLane}
        actions={marks ? (l) => <MarkButtons e={l} m={marks} /> : undefined} batch={marks ? (ls, label) => <MarkBatch entities={ls} label={label} m={marks} /> : undefined} />}
      {marks && mode === "arcs" && <MarksBar m={marks} onMarkSeen={onMarkSeen} seenBusy={seenBusy} canMarkSeen={canMarkSeen} />}
    </div>
  );
}

function Locations({ idx, findings, sel, setSel, renderChip, onReview, progress, onProgressEntity, marks }: {
  idx: EntityIndex; findings: SbFinding[]; sel: string | null; setSel: (s: string) => void; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  marks?: MarksApi; progress?: SbProgress | null; onProgressEntity?: (entityKey: string, label: string, status?: ProgressTextBucket | null) => void;
}) {
  const locs = useMemo(() => idx.byKind("location"), [idx]);
  const loc = locs.find((l) => l.id === sel) ?? locs[0];
  if (!loc) return <p className="sb-empty">No locations in this snapshot.</p>;
  return (
    <div>
      <div className="sb-seg" role="tablist" aria-label="Locations">
        {locs.map((l) => <button key={l.id} type="button" role="tab" aria-selected={l.id === loc.id} className="sb-seg-btn" onClick={() => setSel(l.id)}>{l.display}</button>)}
      </div>
      <MapSheet loc={loc} idx={idx} findings={findings} renderChip={renderChip} onReview={onReview} marks={marks}
        progress={progress?.entities[`location:${loc.id}`] ?? null}
        onProgress={onProgressEntity ? (st) => onProgressEntity(`location:${loc.id}`, loc.display, st) : undefined} />
    </div>
  );
}

function Characters({ idx, findings, sel, setSel, renderChip, onReview, progress, onProgressEntity, marks }: {
  idx: EntityIndex; findings: SbFinding[]; sel: string | null; setSel: (s: string) => void; renderChip: ChipRenderer; onReview: (e: SbEntity) => void;
  marks?: MarksApi; progress?: SbProgress | null; onProgressEntity?: (entityKey: string, label: string, status?: ProgressTextBucket | null) => void;
}) {
  const chars = useMemo(() => characterViews(idx), [idx]);
  const grouped = useMemo(() => groupCharacterViews(chars), [chars]);
  const ordered = useMemo(() => [...grouped.traders, ...grouped.squad, ...grouped.screens], [grouped]);
  const enemies = useMemo(() => idx.byKind("enemy").sort((a, b) => a.display.localeCompare(b.display)), [idx]);
  const isEnemySel = Boolean(sel && sel.startsWith("enemy:"));
  const [group, setGroup] = useState<"characters" | "enemies">(isEnemySel ? "enemies" : "characters");
  const [screensOpen, setScreensOpen] = useState(false);
  const [scrollTick, setScrollTick] = useState(0);
  const sheetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (sel?.startsWith("enemy:")) setGroup("enemies");
    else if (sel) setGroup("characters");
  }, [sel]);
  const enemy = isEnemySel ? enemies.find((e) => `enemy:${e.id.toLowerCase()}` === sel) ?? enemies[0] : enemies[0];
  const ch = !isEnemySel ? ordered.find((c) => c.id === sel) ?? ordered[0] : ordered[0];
  const chInScreens = Boolean(ch && grouped.screens.some((s) => s.id === ch.id));
  useEffect(() => {
    if (chInScreens) setScreensOpen(true);
  }, [chInScreens]);
  useEffect(() => {
    if (!scrollTick) return;
    const el = sheetRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.top < 0 || r.top > window.innerHeight * 0.6) el.scrollIntoView({ block: "start" });
  }, [scrollTick]);
  const pickCast = (id: string) => { setSel(id); setScrollTick((n) => n + 1); };
  if (!chars.length && !enemies.length) return <p className="sb-empty">No characters or enemies in this snapshot.</p>;
  const chipBtn = (c: typeof chars[number]) => (
    <button key={c.id} type="button" role="tab" aria-selected={c.id === ch?.id} className="sb-seg-btn" onClick={() => pickCast(c.id)}>
      {c.speaker}{c.lines.length > 0 && <span className="sb-count">{c.lines.length}</span>}
    </button>
  );
  return (
    <div>
      <div className="sb-seg" role="group" aria-label="Cast group" data-testid="sb-cast-group">
        <button type="button" className="sb-seg-btn" aria-pressed={group === "characters"} data-testid="sb-cast-characters" onClick={() => { setGroup("characters"); if (ch) setSel(ch.id); }}>
          Characters <span className="sb-count">{chars.length}</span>
        </button>
        <button type="button" className="sb-seg-btn" aria-pressed={group === "enemies"} data-testid="sb-cast-enemies" onClick={() => { setGroup("enemies"); if (enemy) setSel(`enemy:${enemy.id.toLowerCase()}`); }}>
          Enemies <span className="sb-count">{enemies.length}</span>
        </button>
      </div>
      {group === "enemies" ? (
        enemies.length === 0 ? <p className="sb-empty">No enemies in this snapshot.</p> : (
          <>
            <div className="sb-seg" role="tablist" aria-label="Enemies">
              {enemies.map((e) => {
                const key = `enemy:${e.id.toLowerCase()}`;
                return <button key={key} type="button" role="tab" aria-selected={enemy?.id === e.id} className="sb-seg-btn" onClick={() => pickCast(key)}>{e.display}{e.data?.boss ? " ★" : ""}</button>;
              })}
            </div>
            <div ref={sheetRef} className="sb-cast-sheet" data-testid="sb-cast-sheet">
              {enemy && <EnemySheet enemy={enemy} idx={idx} findings={findings} renderChip={renderChip} onReview={onReview} marks={marks}
                progress={progress?.entities[`enemy:${enemy.id.toLowerCase()}`] ?? null}
                onProgress={onProgressEntity ? (st) => onProgressEntity(`enemy:${enemy.id.toLowerCase()}`, enemy.display, st) : undefined} />}
            </div>
          </>
        )
      ) : (
        chars.length === 0 ? <p className="sb-empty">No speakers in this snapshot.</p> : (
          <>
            {grouped.traders.length > 0 && (
              <div className="sb-cast-sec" data-testid="sb-cast-traders">
                <h4 className="sb-cast-lbl">Traders <span className="sb-count">{grouped.traders.length}</span></h4>
                <div className="sb-seg" role="tablist" aria-label="Traders">{grouped.traders.map(chipBtn)}</div>
              </div>
            )}
            {grouped.squad.length > 0 && (
              <div className="sb-cast-sec" data-testid="sb-cast-squad">
                <h4 className="sb-cast-lbl">Squad <span className="sb-count">{grouped.squad.length}</span></h4>
                <div className="sb-seg" role="tablist" aria-label="Squad">{grouped.squad.map(chipBtn)}</div>
              </div>
            )}
            {grouped.screens.length > 0 && (
              <details className="sb-cast-screens" data-testid="sb-cast-screens" open={screensOpen} onToggle={(ev) => setScreensOpen(ev.currentTarget.open)}>
                <summary className="sb-cast-lbl">Screens &amp; system <span className="sb-count">{grouped.screens.length}</span></summary>
                <div className="sb-seg" role="tablist" aria-label="Screens and system">{grouped.screens.map(chipBtn)}</div>
              </details>
            )}
            <div ref={sheetRef} className="sb-cast-sheet" data-testid="sb-cast-sheet">
              <AuthorResultBanner m={marks} match={(slot) => Boolean(slot && slot.startsWith("char:") && slot !== (ch ? `char:${ch.id}` : ""))} />
              {ch && <CharacterSheet key={`${ch.kind}:${ch.id}`} ch={ch} idx={idx} findings={findings} renderChip={renderChip} onReview={onReview} marks={marks}
                progress={progress?.entities[ch.id] ?? null}
                onProgress={onProgressEntity ? (st) => onProgressEntity(ch.id, ch.speaker, st) : undefined} />}
            </div>
          </>
        )
      )}
    </div>
  );
}

const PAGE = 200; // the text inventory is thousands of rows; render a page at a time

type LaneOption = { id: string; name: string; code: string | null };
type ActionResult = { ok: boolean; error?: string; reused?: boolean; backupName?: string };

function Findings({
  items: allItems,
  dismissedItems = [],
  dismissalsDamaged = null,
  onDismiss,
  onUndoDismiss,
  onResetDamaged,
  lanes = [],
  onSendToLane,
  idx,
  card,
  active,
  setActive,
  scope: scopeIn,
  setScope,
  scopes: allowed,
  goTo,
  checks = null,
  clearChecks,
}: {
  checks?: ReadonlySet<string> | null;
  clearChecks?: () => void;
  items: ListItem[];
  dismissedItems?: DismissedListEntry[];
  dismissalsDamaged?: string | null;
  onDismiss?: (dismissId: string, reason: string) => Promise<ActionResult>;
  onUndoDismiss?: (dismissId: string) => Promise<ActionResult>;
  onResetDamaged?: () => Promise<ActionResult>;
  lanes?: LaneOption[];
  onSendToLane?: (dismissId: string, laneId: string) => Promise<ActionResult>;
  idx: EntityIndex;
  card: CardApi;
  active: ReadonlySet<SbCategory>;
  setActive: (s: Set<SbCategory>) => void;
  scope: FindingScope;
  setScope: (s: FindingScope) => void;
  scopes: FindingScope[];
  goTo: (e: SbEntity) => void;
}) {
  const scope = effectiveScope(scopeIn, checks);
  const items = allItems;
  const scoped = useMemo(() => scopeItems(items, scope).filter((it) => !checks || (it.check != null && checks.has(it.check))), [items, scope, checks]);
  const scopes = useMemo(() => scopeCounts(items), [items]);
  const counts = useMemo(() => countByCategory(scoped), [scoped]);
  const filtered = useMemo(() => filterItems(scoped, active), [scoped, active]);
  const [limit, setLimit] = useState(PAGE);
  const [showDismissed, setShowDismissed] = useState(false);
  const [dismissKey, setDismissKey] = useState<string | null>(null);
  const [reasonDraft, setReasonDraft] = useState("");
  const [sendKey, setSendKey] = useState<string | null>(null);
  const [sendLane, setSendLane] = useState<string>("");
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetNotice, setResetNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [rowNotice, setRowNotice] = useState<Record<string, { kind: "ok" | "err"; text: string }>>({});
  const dismissBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const sendBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  useEffect(() => setLimit(PAGE), [scope, active, items]);
  useEffect(() => {
    if (dismissedItems.length === 0 && showDismissed) setShowDismissed(false);
  }, [dismissedItems.length, showDismissed]);
  const handleResetDamaged = async () => {
    if (!onResetDamaged || resetBusy) return;
    setResetBusy(true);
    setResetNotice(null);
    const res = await onResetDamaged();
    setResetBusy(false);
    if (res.ok) {
      const kept = res.backupName ? ` The damaged copy was kept aside as ${res.backupName}.` : "";
      setResetNotice({ kind: "ok", text: `Started fresh.${kept}` });
    } else {
      setResetNotice({ kind: "err", text: res.error ?? "Could not start fresh." });
    }
  };
  const shown = useMemo(() => filtered.slice(0, limit), [filtered, limit]);
  const cats = SB_CATEGORIES.filter((c) => counts[c] > 0 || active.has(c));
  const openDismiss = (it: ListItem) => {
    setSendKey(null);
    setDismissKey(it.key);
    setReasonDraft("");
    setRowNotice((prev) => { const next = { ...prev }; delete next[it.key]; return next; });
  };
  const closeDismiss = (key: string) => {
    setDismissKey(null);
    setReasonDraft("");
    dismissBtnRefs.current.get(key)?.focus();
  };
  const confirmDismiss = async (it: ListItem) => {
    if (!onDismiss || !it.dismissId || rowBusy) return;
    setRowBusy(it.key);
    const res = await onDismiss(it.dismissId, reasonDraft);
    setRowBusy(null);
    if (res.ok) {
      setDismissKey(null);
      setReasonDraft("");
      setRowNotice((prev) => { const next = { ...prev }; delete next[it.key]; return next; });
    } else {
      setRowNotice((prev) => ({ ...prev, [it.key]: { kind: "err", text: res.error ?? "Could not save." } }));
    }
  };
  const undoDismiss = async (entry: DismissedListEntry) => {
    if (!onUndoDismiss || !entry.item.dismissId || rowBusy) return;
    setRowBusy(entry.item.key);
    const res = await onUndoDismiss(entry.item.dismissId);
    setRowBusy(null);
    if (!res.ok) {
      setRowNotice((prev) => ({ ...prev, [entry.item.key]: { kind: "err", text: res.error ?? "Could not undo." } }));
    } else {
      setRowNotice((prev) => { const next = { ...prev }; delete next[entry.item.key]; return next; });
    }
  };
  const openSend = (it: ListItem) => {
    setDismissKey(null);
    setSendKey(it.key);
    setSendLane((cur) => (lanes.some((l) => l.id === cur) ? cur : (lanes[0]?.id ?? "")));
    setRowNotice((prev) => { const next = { ...prev }; delete next[it.key]; return next; });
  };
  const closeSend = (key: string) => {
    setSendKey(null);
    sendBtnRefs.current.get(key)?.focus();
  };
  const confirmSend = async (it: ListItem) => {
    if (!onSendToLane || !it.dismissId || !sendLane || rowBusy) return;
    setRowBusy(it.key);
    const res = await onSendToLane(it.dismissId, sendLane);
    setRowBusy(null);
    if (res.ok) {
      const lane = lanes.find((l) => l.id === sendLane);
      const label = lane?.name || sendLane;
      setSendKey(null);
      setRowNotice((prev) => ({
        ...prev,
        [it.key]: { kind: "ok", text: res.reused ? `Already queued for ${label}.` : `Sent to ${label}.` },
      }));
    } else {
      setRowNotice((prev) => ({ ...prev, [it.key]: { kind: "err", text: res.error ?? "Could not send." } }));
    }
  };
  return (
    <div>
      {dismissalsDamaged && (
        <div className="sb-notice sb-dismiss-damaged" role="alert" data-testid="sb-dismiss-damaged">
          <p className="sb-dismiss-damaged-msg">{dismissalsDamaged}</p>
          {onResetDamaged && (
            <button
              type="button"
              className="sb-btn sb-finding-inline-btn"
              data-testid="sb-dismiss-reset"
              disabled={resetBusy}
              onClick={() => void handleResetDamaged()}
            >
              {resetBusy ? "Starting fresh…" : "Keep damaged copy aside and start fresh"}
            </button>
          )}
          {resetNotice?.kind === "err" && (
            <p className="sb-finding-note sb-err" role="alert">{resetNotice.text}</p>
          )}
        </div>
      )}
      {!dismissalsDamaged && resetNotice?.kind === "ok" && (
        <p className="sb-notice sb-dismiss-damaged" role="status" data-testid="sb-dismiss-reset-done">
          {resetNotice.text}
        </p>
      )}
      {allowed.length > 1 && <div className="sb-seg" role="group" aria-label="Findings scope" data-testid="sb-scope">
        {allowed.filter((s) => s === "problems" || s === "story" || scopes[s] > 0 || scope === s).map((s) => (
          <button key={s} type="button" className="sb-seg-btn" aria-pressed={scope === s} data-testid={`sb-scope-${s}`} title={FINDING_SCOPE_HELP[s]} onClick={() => { setScope(s); setActive(new Set()); clearChecks?.(); }}>
            {FINDING_SCOPE_LABEL[s]} <span className="sb-count">{scopes[s]}</span>
          </button>
        ))}
      </div>}
      <p className="sb-scope-help">{FINDING_SCOPE_HELP[scope]}</p>
      <div className="sb-filter" role="group" aria-label="Filter findings" data-testid="sb-filter">
        {cats.length > 1 && cats.map((c) => (
          <button key={c} type="button" className="sb-fbtn" aria-pressed={active.has(c)} data-testid={`sb-filter-${c}`} title={SB_CATEGORY_HELP[c]} onClick={() => setActive(toggleCategory(active, c))}>
            {SB_CATEGORY_LABEL[c]} <span className="sb-count">{counts[c]}</span>
          </button>
        ))}
        {checks && <button type="button" className="sb-fbtn" aria-pressed="true" data-testid="sb-checks-chip" title="Filtered to the checks behind the Home signal card (click to clear)" onClick={() => clearChecks?.()}>Checks {[...checks].join(" ")} <span className="sb-count">{scoped.length}</span></button>}
        {(active.size > 0 || checks) && <button type="button" className="sb-fbtn sb-fclear" onClick={() => { setActive(new Set()); clearChecks?.(); }}>Clear</button>}
        {dismissedItems.length > 0 && (
          <button
            type="button"
            className="sb-fbtn sb-dismiss-toggle"
            aria-pressed={showDismissed}
            data-testid="sb-show-dismissed"
            onClick={() => setShowDismissed((v) => !v)}
          >
            {showDismissed ? "Hide dismissed" : "Show dismissed"} <span className="sb-count">{dismissedItems.length}</span>
          </button>
        )}
      </div>
      <dl className="sb-legend" data-testid="sb-legend">
        {cats.map((c) => <div key={c}><dt>{SB_CATEGORY_LABEL[c]}</dt><dd>{SB_CATEGORY_HELP[c]}</dd></div>)}
      </dl>
      {shown.length === 0 ? <p className="sb-empty">{items.length === 0 ? "No findings." : scope === "story" && scoped.length === 0 ? "No story issues." : "No findings match this filter."}</p> : (
        <ul className="sb-findings" data-testid="sb-findings">
          {shown.map((it) => {
            const ent = it.entityRef ? idx.get(it.entityRef.kind, it.entityRef.id) : null;
            const canAct = Boolean(it.dismissId && (onDismiss || (onSendToLane && lanes.length > 0)));
            const isDismissOpen = dismissKey === it.key;
            const isSendOpen = sendKey === it.key;
            const note = rowNotice[it.key];
            return (
              <li key={it.key} className={`sb-finding sb-sev-${it.severity}${isDismissOpen || isSendOpen ? " sb-finding-editing" : ""}`} data-dismiss-id={it.dismissId}>
                <div className="sb-finding-top">
                  <span className={`sb-tag sb-cat-${it.category}`}>{SB_CATEGORY_LABEL[it.category]}</span>
                  {it.check && <span className="sb-tag sb-check" title={`Check ${it.check}`}>{checkLabel(it.check)}</span>}
                  <span className="sb-tag">{it.severity}</span>
                </div>
                <p className="sb-finding-msg">{it.msg}</p>
                <div className="sb-finding-foot">
                  {ent ? <button type="button" className="sb-link" data-testid="sb-finding-entity" onClick={() => goTo(ent)}>→ {ent.kind.replace(/_/g, " ")}: {cleanTodo(ent.display)}</button>
                    : it.entityRef ? <span className="sb-dangling">{it.entityRef.kind}:{it.entityRef.id} (not in snapshot)</span> : null}
                  {ent && <Chip e={ent} card={card} label="Open card" />}
                  {it.source && <span className="sb-mono">{fmtSource(it.source)}</span>}
                  {canAct && (
                    <span className="sb-finding-actions">
                      {onDismiss && (
                        <button
                          ref={(el) => { if (el) dismissBtnRefs.current.set(it.key, el); else dismissBtnRefs.current.delete(it.key); }}
                          type="button"
                          className="sb-finding-act"
                          data-testid="sb-finding-dismiss"
                          disabled={Boolean(dismissalsDamaged) || rowBusy === it.key}
                          onClick={() => openDismiss(it)}
                        >
                          Yes, that’s intended
                        </button>
                      )}
                      {onSendToLane && lanes.length > 0 && (
                        <button
                          ref={(el) => { if (el) sendBtnRefs.current.set(it.key, el); else sendBtnRefs.current.delete(it.key); }}
                          type="button"
                          className="sb-finding-act"
                          data-testid="sb-finding-send"
                          disabled={rowBusy === it.key}
                          onClick={() => openSend(it)}
                        >
                          Send to a team
                        </button>
                      )}
                    </span>
                  )}
                </div>
                {isDismissOpen && (
                  <form
                    className="sb-finding-inline"
                    data-testid="sb-finding-dismiss-form"
                    onSubmit={(e) => { e.preventDefault(); void confirmDismiss(it); }}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeDismiss(it.key); } }}
                  >
                    <input
                      type="text"
                      className="sb-finding-reason"
                      aria-label="Short reason (optional)"
                      placeholder="Short reason (optional)"
                      maxLength={CHECK_REASON_MAX_LEN}
                      value={reasonDraft}
                      onChange={(e) => setReasonDraft(e.target.value)}
                      autoFocus
                    />
                    <button type="submit" className="sb-btn sb-finding-inline-btn" data-testid="sb-finding-dismiss-save" disabled={rowBusy === it.key}>
                      {rowBusy === it.key ? "Saving…" : "Mark intended"}
                    </button>
                    <button type="button" className="sb-btn sb-finding-inline-btn" onClick={() => closeDismiss(it.key)}>Cancel</button>
                  </form>
                )}
                {isSendOpen && (
                  <form
                    className="sb-finding-inline"
                    data-testid="sb-finding-send-form"
                    onSubmit={(e) => { e.preventDefault(); void confirmSend(it); }}
                    onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeSend(it.key); } }}
                  >
                    <select
                      className="sb-finding-select"
                      aria-label="Team"
                      value={sendLane}
                      onChange={(e) => setSendLane(e.target.value)}
                      autoFocus
                    >
                      {lanes.map((l) => (
                        <option key={l.id} value={l.id}>{l.code ? `${l.name} (@${l.code})` : l.name}</option>
                      ))}
                    </select>
                    <button type="submit" className="sb-btn sb-finding-inline-btn" data-testid="sb-finding-send-confirm" disabled={!sendLane || rowBusy === it.key}>
                      {rowBusy === it.key ? "Sending…" : "Send"}
                    </button>
                    <button type="button" className="sb-btn sb-finding-inline-btn" onClick={() => closeSend(it.key)}>Cancel</button>
                  </form>
                )}
                {note && (
                  <p className={`sb-finding-note${note.kind === "err" ? " sb-err" : ""}`} role={note.kind === "err" ? "alert" : "status"} data-testid="sb-finding-note">
                    {note.text}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {filtered.length > shown.length && <button type="button" className="sb-btn sb-more" data-testid="sb-more" onClick={() => setLimit((n) => n + PAGE)}>Show {Math.min(PAGE, filtered.length - shown.length)} more ({filtered.length - shown.length} left)</button>}
      {showDismissed && dismissedItems.length > 0 && (
        <section className="sb-dismissed-section" aria-label="Dismissed findings" data-testid="sb-dismissed-list">
          <h3 className="sb-h">Dismissed as intended ({dismissedItems.length})</h3>
          <ul className="sb-findings">
            {dismissedItems.map((entry) => {
              const { item: it, dismissal } = entry;
              const note = rowNotice[it.key];
              return (
                <li key={it.key} className="sb-finding sb-finding-dismissed" data-dismiss-id={it.dismissId}>
                  <div className="sb-finding-top">
                    <span className="sb-tag">Intended</span>
                    {it.check && <span className="sb-tag sb-check" title={`Check ${it.check}`}>{checkLabel(it.check)}</span>}
                    <span className="sb-tag">{it.severity}</span>
                  </div>
                  <p className="sb-finding-msg">{it.msg}</p>
                  <div className="sb-finding-foot">
                    {dismissal.reason ? <span className="sb-dismiss-reason">Reason: {dismissal.reason}</span> : <span className="sb-dismiss-reason">No reason given</span>}
                    {it.source && <span className="sb-mono">{fmtSource(it.source)}</span>}
                    {onUndoDismiss && (
                      <span className="sb-finding-actions sb-finding-actions-always">
                        <button
                          type="button"
                          className="sb-finding-act"
                          data-testid="sb-finding-undo"
                          disabled={Boolean(dismissalsDamaged) || rowBusy === it.key}
                          onClick={() => void undoDismiss(entry)}
                        >
                          Undo
                        </button>
                      </span>
                    )}
                  </div>
                  {note && (
                    <p className={`sb-finding-note${note.kind === "err" ? " sb-err" : ""}`} role="alert">
                      {note.text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

// ── the view ─────────────────────────────────────────────────────────────────────
type StorybookViewProps = {
  projectId: string; name: string; onClose: () => void; initial?: SbSnapshot;
  needsYou?: number; onNeedsYou?: () => void;
};

export function StorybookView(props: StorybookViewProps) {
  useTeams();
  // Cold load: the Squad's mode is unknown until the registry settles; mounting EFI first fires 404 requests.
  if (!teamsSettledNow()) return <StorybookLoading onClose={props.onClose} />;
  return studioEnabledFor(props.projectId)
    ? <StudioWorkspace key={props.projectId} {...props} />
    : <EfiStorybookView {...props} />;
}

function useLightTheme(): boolean {
  const read = () => typeof document !== "undefined" && document.documentElement.dataset.theme === "light";
  const [light, setLight] = useState(read);
  useEffect(() => {
    const sync = () => setLight(read());
    sync();
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo?.disconnect();
  }, []);
  return light;
}

function storyLineSpeaker(e: SbEntity, idx: EntityIndex): string {
  const link = e.links.find((l) => l.rel === "spoken_by");
  if (link) {
    const target = idx.get(link.kind, link.id);
    if (target?.display) return cleanTodo(target.display);
    return link.id;
  }
  return typeof e.data?.speaker === "string" && e.data.speaker.trim() ? e.data.speaker.trim() : "Speaker";
}

function storyLineSpeakerKey(e: SbEntity): string {
  return speakerKeyOf(e) ?? normalizeSpeakerKey(String(e.data?.speaker ?? "speaker"));
}

const CAST_MASCOT_ROLES = ["coordinator", "implementer", "reviewer", "art-spatial", "side-chores", "ui-designer"] as const;
/** One portrait per cast member, picked from the name; nobody shares one until every portrait is taken. */
export function castPortraitRoles(cast: readonly StoryMapCast[]): Map<string, string> {
  const roles = new Map<string, string>();
  let used = new Set<string>();
  for (const { key } of cast) {
    const k = key.trim().toLowerCase();
    let h = 0;
    for (let i = 0; i < k.length; i++) h = ((h * 31) + k.charCodeAt(i)) >>> 0;
    if (used.size === CAST_MASCOT_ROLES.length) used = new Set();
    let at = h % CAST_MASCOT_ROLES.length;
    while (used.has(CAST_MASCOT_ROLES[at])) at = (at + 1) % CAST_MASCOT_ROLES.length;
    used.add(CAST_MASCOT_ROLES[at]);
    roles.set(key, CAST_MASCOT_ROLES[at]);
  }
  return roles;
}

export type StoryMapLine = {
  id: string;
  speaker: string;
  speakerKey: string;
  text: string;
  entity: SbEntity | null;
};

export type StoryMapChoice = {
  label: string;
  to: string;
  sets: string | null;
  needs: string | null;
  note: string | null;
};

export type StoryMapCast = {
  key: string;
  label: string;
};

export type StoryMapChangedLine = {
  id: string;
  oldText: string | null;
  newText: string;
};

export type StoryMapNode = {
  id: string;
  title: string;
  subtitle: string;
  col: number;
  row: number;
  x: number;
  y: number;
  entity: SbEntity;
  speakers: string[];
  lines: StoryMapLine[];
  choices: StoryMapChoice[];
  nextStepIds: string[];
  ending: boolean;
  unreachable: boolean;
  deadEnd: boolean;
  hasError: boolean;
  offVoice: boolean;
  changed: boolean;
  changedLines: StoryMapChangedLine[];
  minutes: number | null;
  task: Record<string, any> | null;
  /** The quest title's own text row, so the title can be edited where it is read. */
  titleLine?: SbEntity | null;
  /** What must be true before this opens, in plain words. */
  opens?: string[];
  places?: string[];
};

export type StoryMapEdge = {
  id: string;
  from: string;
  to: string;
  dashed: boolean;
  broken: boolean;
};

export type StoryMapBreak = {
  id: string;
  title: string;
  desc: string;
  /** The checker's own message, when the title and desc say it in plain words. "Fix it" sends this too. */
  raw?: string;
  nodeId: string | null;
  entity: SbEntity | null;
  check: string | null;
  severity: "error" | "warn" | "info";
  fix?: BreakFixPlan;
};

export type StoryMapData = {
  mode: "scenes" | "quests" | "empty";
  startId: string | null;
  nodes: StoryMapNode[];
  edges: StoryMapEdge[];
  cast: StoryMapCast[];
  breaks: StoryMapBreak[];
  width: number;
  height: number;
  endingCount: number;
  /** Scene ids in reading order. */
  order: string[];
  /** Low-priority notes left out of `breaks`; they stay in the Problems view. */
  noteCount: number;
};

const SM_NODE_W = 164; // fits "Mechanic, Customs Depot"
const SM_NODE_H = 48;
const SM_COL_STEP = 186;
const SM_COL_STEP_MAX = 260;
const SM_COL_PAD = 12;

/** Longest route from the start to each scene, so every choice reads left to right. Choices that loop back are ignored. */
function sceneColumns(startId: string, ids: readonly string[], next: (id: string) => string[]): Map<string, number> {
  const order: string[] = [];
  const state = new Map<string, "open" | "done">();
  const back = new Set<string>();
  for (const root of [startId, ...ids]) {
    if (state.has(root)) continue;
    state.set(root, "open");
    const stack = [{ id: root, todo: next(root) }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const to = top.todo.shift();
      if (to === undefined) {
        state.set(top.id, "done");
        order.push(top.id);
        stack.pop();
      } else if (state.get(to) === "open") back.add(`${top.id}->${to}`);
      else if (!state.has(to)) {
        state.set(to, "open");
        stack.push({ id: to, todo: next(to) });
      }
    }
  }
  const col = new Map<string, number>(ids.map(id => [id, id === startId ? 0 : 1]));
  for (const id of order.reverse()) {
    for (const to of next(id)) {
      if (to === startId || back.has(`${id}->${to}`)) continue;
      col.set(to, Math.max(col.get(to) ?? 1, (col.get(id) ?? 0) + 1));
    }
  }
  return col;
}

/** Spreads the columns over the room there is; long stories keep the smallest step and scroll. */
export function spreadStoryMap(map: StoryMapData, available: number): StoryMapData {
  const maxCol = map.nodes.reduce((max, n) => Math.max(max, n.col), 0);
  if (maxCol === 0) return map;
  const room = Math.floor((available - SM_COL_PAD * 2 - SM_NODE_W) / maxCol);
  const step = Math.max(SM_COL_STEP, Math.min(SM_COL_STEP_MAX, room));
  return {
    ...map,
    nodes: map.nodes.map(n => ({ ...n, x: SM_COL_PAD + n.col * step })),
    width: SM_COL_PAD * 2 + maxCol * step + SM_NODE_W,
  };
}

function layoutNodes(nodes: StoryMapNode[]): { width: number; height: number } {
  const byCol = new Map<number, StoryMapNode[]>();
  let maxCol = 0;
  for (const n of nodes) {
    maxCol = Math.max(maxCol, n.col);
    const list = byCol.get(n.col);
    if (list) list.push(n);
    else byCol.set(n.col, [n]);
  }
  const cols = Math.max(1, maxCol + 1);
  let maxRows = 1;
  for (const list of byCol.values()) maxRows = Math.max(maxRows, list.length);
  const height = maxRows <= 3 ? 250 : Math.max(250, 12 + maxRows * 58 + 12);
  const width = SM_COL_PAD * 2 + (cols - 1) * SM_COL_STEP + SM_NODE_W;
  for (const [col, list] of byCol.entries()) {
    list.forEach((node, row) => {
      node.row = row;
      node.x = SM_COL_PAD + col * SM_COL_STEP;
      const count = list.length;
      if (count === 1) node.y = Math.round((height - SM_NODE_H) / 2);
      else if (count === 2) node.y = Math.round(row === 0 ? height * 0.2 : height * 0.61);
      else if (count === 3) node.y = Math.round(row === 0 ? 20 : row === 1 ? (height - SM_NODE_H) / 2 : height - SM_NODE_H - 20);
      else node.y = 12 + row * 58;
    });
  }
  return { width, height };
}

function normalizeSpeakerKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "_");
}

function buildEdgePath(from: StoryMapNode, to: StoryMapNode, nodes: readonly StoryMapNode[], bottomY: number): string {
  const x1 = from.x + SM_NODE_W;
  const y1 = from.y + SM_NODE_H / 2;
  const x2 = to.x;
  const y2 = to.y + SM_NODE_H / 2;
  if (to.col === from.col + 1) return `M${x1} ${y1}H${x2 - 15}V${y2}H${x2}`;
  if (to.col > from.col) {
    // Passing over other columns: take the nearest height where no scene is in the way.
    const between = nodes.filter(n => n.col > from.col && n.col < to.col);
    const clear = (y: number) => y >= 4 && y <= bottomY - 4 && between.every(n => y < n.y - 5 || y > n.y + SM_NODE_H + 5);
    const lane = [y1, y2, ...between.flatMap(n => [n.y - 10, n.y + SM_NODE_H + 10])]
      .filter(clear)
      .sort((a, b) => Math.abs(a - y1) + Math.abs(a - y2) - Math.abs(b - y1) - Math.abs(b - y2))[0] ?? y1;
    return `M${x1} ${y1}H${x1 + 15}V${lane}H${x2 - 15}V${y2}H${x2}`;
  }
  const loopY = Math.min(bottomY - 6, Math.max(from.y, to.y) + SM_NODE_H + 14);
  return `M${x1} ${y1}H${x1 + 14}V${loopY}H${x2 - 14}V${y2}H${x2}`;
}

/** A never-says finding names who broke character; anything else keeps its check name. */
function findingTitle(f: SbSnapshot["findings"][number], ent: SbEntity | null | undefined, cast: ReadonlyMap<string, string>): string {
  if (/never-says/i.test(f.msg)) {
    const who = [...cast.values()].filter(label => f.msg.includes(label)).sort((a, b) => b.length - a.length)[0];
    if (who) return `${who} breaks character`;
  }
  const label = checkLabel(f.check) === "dangling reference" ? "Points to something missing" : checkLabel(f.check).replace(/^[a-z]/, c => c.toUpperCase());
  return ent ? `${label}: ${cleanTodo(ent.display)}` : label;
}

/** The design notes (quest audit, voice guide) disagree with the game: the notes need fixing, not the story. */
const STALE_NOTES_CHECK = "#3";
/** Include all real Problems (even info severity) plus any other warn/error findings. Only non-problem info rows become `noteCount`. */
function findingBreaks(snap: SbSnapshot, idx: EntityIndex, cast: ReadonlyMap<string, string>, nodeOf: (key: string) => string | null): { breaks: StoryMapBreak[]; noteCount: number } {
  const breaks: StoryMapBreak[] = [];
  let noteCount = 0;
  snap.findings.forEach((f, i) => {
    const cat = findingCategory(f.check);
    const asItem: ListItem = {
      key: `f:${i}`,
      category: cat ?? "inconsistent",
      check: f.check,
      severity: f.severity,
      msg: f.msg,
      entityRef: f.entityRef,
      source: f.source,
      ...(isDevTodoFinding(f) ? { dev: true } : {}),
    };
    const realProblem = Boolean(cat && isProblem(asItem));
    if (f.severity === "info" && !realProblem) { noteCount++; return; }
    const ent = f.entityRef ? idx.get(f.entityRef.kind, f.entityRef.id) : null;
    const plain = plainBreak(f, ent, idx);
    breaks.push({
      id: `f:${i}`,
      title: plain?.title ?? findingTitle(f, ent, cast),
      desc: plain?.desc ?? f.msg,
      ...(plain && plain.desc !== f.msg ? { raw: f.msg } : {}),
      nodeId: f.entityRef ? nodeOf(entityKey(f.entityRef.kind, f.entityRef.id)) : null,
      entity: ent ?? null,
      check: f.check,
      severity: f.severity,
      fix: classifyBreakFix(f, ent, idx),
    });
  });
  const rank = { error: 0, warn: 1, info: 2 };
  // Inside each level: fixable data breaks first, then breaks in the game before stale notes, then those the map can show.
  const stale = (b: StoryMapBreak) => Number(b.check === STALE_NOTES_CHECK);
  const fixRank = (b: StoryMapBreak) => (b.fix?.kind === "fixable" ? 0 : 1);
  breaks.sort((a, b) => fixRank(a) - fixRank(b) || rank[a.severity] - rank[b.severity] || stale(a) - stale(b) || Number(!a.nodeId) - Number(!b.nodeId));
  return { breaks, noteCount };
}

export function buildStoryMap(
  snap: SbSnapshot,
  idx: EntityIndex,
  changes: SbChanges | null,
  textChanges: TextChanges,
): StoryMapData {
  const scenes = idx.byKind("scene");
  const changedByLineId = new Map<string, StoryMapChangedLine>();
  if (changes && !changes.first) {
    for (const r of changes.changed ?? []) {
      const id = r.id ?? r.key;
      if (!id) continue;
      changedByLineId.set(entityKey("line", id), {
        id,
        oldText: typeof r.old === "string" ? r.old : null,
        newText: typeof r.new === "string" ? r.new : (typeof r.text === "string" ? r.text : ""),
      });
    }
    for (const r of changes.new ?? []) {
      const id = r.id ?? r.key;
      if (!id) continue;
      changedByLineId.set(entityKey("line", id), {
        id,
        oldText: null,
        newText: typeof r.text === "string" ? r.text : (typeof r.new === "string" ? r.new : ""),
      });
    }
  }
  const isLineChanged = (e: SbEntity | null): boolean => {
    if (!e) return false;
    const ek = entityKey(e.kind, e.id);
    return changedByLineId.has(ek) || Boolean(textChanges?.changedIds.has(ek)) || Boolean(textChanges?.added.has(ek));
  };
  const findingSeverityOrder: Record<string, number> = { error: 0, warn: 1, info: 2 };
  const entityToNodeId = new Map<string, string>();
  const castMap = new Map<string, string>();
  const addCast = (label: string, keyIn?: string): string => {
    const clean = label.trim() || "Speaker";
    const key = (keyIn || normalizeSpeakerKey(clean)).toLowerCase();
    if (!castMap.has(key)) castMap.set(key, clean);
    return key;
  };

  if (scenes.length > 0) {
    const sceneIds = new Set(scenes.map(s => s.id));
    const rawChoices = (s: SbEntity): StoryMapChoice[] => {
      const arr = Array.isArray(s.data?.choices) ? s.data.choices : [];
      const out: StoryMapChoice[] = [];
      for (const c of arr) {
        if (!c || typeof c !== "object") continue;
        const to = typeof c.to === "string" ? c.to : typeof c.next === "string" ? c.next : "";
        if (!to || !sceneIds.has(to)) continue;
        out.push({
          label: String(c.label ?? c.text ?? c.title ?? to),
          to,
          sets: typeof c.sets === "string" && c.sets.trim() ? c.sets.trim() : null,
          needs: typeof c.needs === "string" && c.needs.trim() ? c.needs.trim() : null,
          note: typeof c.note === "string" && c.note.trim() ? c.note.trim() : null,
        });
      }
      if (out.length === 0) {
        for (const l of s.links) {
          if ((l.rel === "choice" || l.rel === "next" || l.rel === "leads_to") && sceneIds.has(l.id)) {
            const target = idx.get("scene", l.id);
            out.push({ label: target ? cleanTodo(target.display) : l.id, to: l.id, sets: null, needs: null, note: null });
          }
        }
      }
      return out;
    };

    const flagSetters = new Map<string, boolean>();
    const choicesById = new Map<string, StoryMapChoice[]>();
    for (const s of scenes) {
      const ch = rawChoices(s);
      choicesById.set(s.id, ch);
      for (const c of ch) if (c.sets) flagSetters.set(c.sets, true);
    }

    const explicitStart = scenes.find(s => s.data?.start === true || s.data?.isStart === true);
    const incoming = new Set<string>();
    for (const ch of choicesById.values()) for (const c of ch) incoming.add(c.to);
    const startId = explicitStart?.id ?? scenes.find(s => !incoming.has(s.id))?.id ?? scenes[0].id;

    const colOf = sceneColumns(startId, scenes.map(s => s.id), id => (choicesById.get(id) ?? []).map(c => c.to));
    const isEnding = (s: SbEntity) => s.data?.ending === true || s.data?.type === "ending";
    // Endings line up at the right edge, as long as nothing leads on from them.
    const lastCol = Math.max(...colOf.values());
    for (const s of scenes) {
      if (s.id !== startId && isEnding(s) && !choicesById.get(s.id)?.length) colOf.set(s.id, lastCol);
    }
    // Recompute true reachability excluding choices whose required flag is never set anywhere
    const trulyReachable = new Set<string>([startId]);
    const rq = [startId];
    while (rq.length > 0) {
      const id = rq.shift()!;
      for (const c of choicesById.get(id) ?? []) {
        if (c.needs && !flagSetters.has(c.needs)) continue;
        if (!trulyReachable.has(c.to)) {
          trulyReachable.add(c.to);
          rq.push(c.to);
        }
      }
    }
    const nodes: StoryMapNode[] = scenes.map(s => {
      entityToNodeId.set(entityKey(s.kind, s.id), s.id);
      const ch = choicesById.get(s.id) ?? [];
      const lines: StoryMapLine[] = [];
      const rawLines = Array.isArray(s.data?.lines) ? s.data.lines : [];
      rawLines.forEach((l: any, i: number) => {
        if (!l || typeof l !== "object") return;
        const who = String(l.speaker ?? l.who ?? "Speaker");
        const key = addCast(who, typeof l.speakerId === "string" ? l.speakerId : undefined);
        lines.push({
          id: `${s.id}:l${i}`,
          speaker: who,
          speakerKey: key,
          text: cleanTodo(String(l.text ?? l.line ?? "")),
          entity: null,
        });
      });
      if (lines.length === 0) {
        for (const e of idx.byKind("line")) {
          if (e.links.some(lk => lk.kind === "scene" && lk.id === s.id)) {
            const who = storyLineSpeaker(e, idx);
            const key = addCast(who, storyLineSpeakerKey(e));
            lines.push({
              id: e.id,
              speaker: who,
              speakerKey: key,
              text: cleanTodo(String(e.data?.text ?? e.display)),
              entity: e,
            });
          }
        }
      }
      const speakers = [...new Set(lines.map(l => l.speakerKey))];
      const ending = isEnding(s);
      const unreachable = !trulyReachable.has(s.id);
      const deadEnd = !ending && ch.length === 0;
      const changedLines: StoryMapChangedLine[] = [];
      let changed = Boolean(s.data?.changed);
      for (const l of lines) {
        if (isLineChanged(l.entity)) {
          changed = true;
          const cl = l.entity ? changedByLineId.get(entityKey(l.entity.kind, l.entity.id)) : null;
          if (cl) changedLines.push(cl);
        }
      }
      if (s.data?.diff && typeof s.data.diff === "object" && typeof s.data.diff.newText === "string") {
        changed = true;
        changedLines.push({
          id: s.id,
          oldText: typeof s.data.diff.oldText === "string" ? s.data.diff.oldText : null,
          newText: s.data.diff.newText,
        });
      }
      const ownFindings = snap.findings.filter(f => f.entityRef?.kind === "scene" && f.entityRef.id === s.id);
      const hasError = ownFindings.some(f => f.severity === "error");
      const offVoice = ownFindings.some(f => f.check === "#11" || f.check === "#12" || f.check === "#13" || /voice|character|never-says/i.test(f.msg));
      const baseSub = String(s.data?.when ?? s.data?.location ?? s.data?.subtitle ?? (ending ? "Ending" : ""));
      const subtitle = unreachable ? "Can’t be reached"
        : deadEnd ? "Dead end"
        : offVoice ? "Off voice"
        : changed ? "Changed"
        : ending ? "Ending"
        : baseSub;
      const minutes = typeof s.data?.minutes === "number" && Number.isFinite(s.data.minutes) ? s.data.minutes : null;
      return {
        id: s.id,
        title: cleanTodo(s.display),
        subtitle,
        col: colOf.get(s.id) ?? 0,
        row: 0,
        x: 0,
        y: 0,
        entity: s,
        speakers,
        lines,
        choices: ch,
        nextStepIds: ch.map(c => c.to),
        ending,
        unreachable,
        deadEnd,
        hasError,
        offVoice,
        changed,
        changedLines,
        minutes,
        task: null,
        places: placesOf(s, idx),
      };
    });

    const nodeById = new Map(nodes.map(n => [n.id, n]));
    const { width, height } = layoutNodes(nodes);
    const edges: StoryMapEdge[] = [];
    const seenEdge = new Set<string>();
    for (const s of scenes) {
      for (const c of choicesById.get(s.id) ?? []) {
        const key = `${s.id}->${c.to}`;
        if (seenEdge.has(key)) continue;
        seenEdge.add(key);
        const lockedUnreachable = Boolean(c.needs && !flagSetters.has(c.needs));
        const tgt = nodeById.get(c.to);
        edges.push({
          id: key,
          from: s.id,
          to: c.to,
          dashed: lockedUnreachable || Boolean(tgt?.unreachable),
          broken: lockedUnreachable || Boolean(tgt?.unreachable),
        });
      }
    }

    const breaks: StoryMapBreak[] = [];
    for (const n of nodes) {
      if (n.unreachable) {
        const incomingChoice = [...choicesById.entries()]
          .flatMap(([, list]) => list)
          .find(c => c.to === n.id && c.needs && !flagSetters.has(c.needs));
        breaks.push({
          id: `unreachable:${n.id}`,
          title: `Nobody can reach ${n.title}`,
          desc: incomingChoice?.needs
            ? `It needs “${incomingChoice.needs}”, and no scene ever sets that.`
            : "No choice leads to this scene.",
          nodeId: n.id,
          entity: n.entity,
          check: null,
          severity: "error",
          fix: { kind: "code", reason: codeBreakReason(null, n.entity) },
        });
      }
      if (n.deadEnd) {
        breaks.push({
          id: `deadend:${n.id}`,
          title: `${n.title} goes nowhere`,
          desc: "No choices, and it isn’t marked as an ending.",
          nodeId: n.id,
          entity: n.entity,
          check: null,
          severity: "error",
          fix: { kind: "code", reason: codeBreakReason(null, n.entity) },
        });
      }
    }
    const found = findingBreaks(snap, idx, castMap, key => entityToNodeId.get(key) ?? null);
    breaks.push(...found.breaks);
    breaks.sort((a, b) => (findingSeverityOrder[a.severity] ?? 3) - (findingSeverityOrder[b.severity] ?? 3));

    return {
      mode: "scenes",
      startId,
      nodes,
      edges,
      cast: [...castMap.entries()].map(([key, label]) => ({ key, label })),
      breaks,
      width,
      height,
      endingCount: nodes.filter(n => n.ending).length,
      order: [...nodes].sort((a, b) => a.col - b.col || a.row - b.row).map(n => n.id),
      noteCount: found.noteCount,
    };
  }

  // Fallback for real EFI snapshots: render quest_step chains honestly without inventing dialogue choices or endings.
  const chains = questChains(idx);
  if (chains.length === 0) {
    const { breaks, noteCount } = findingBreaks(snap, idx, castMap, () => null);
    return { mode: "empty", startId: null, nodes: [], edges: [], cast: [], breaks, width: 1000, height: 250, endingCount: 0, order: [], noteCount };
  }

  const linesByStep = new Map<string, SbEntity[]>();
  for (const l of idx.byKind("line")) {
    for (const lk of l.links) {
      if (lk.kind === "quest_step") {
        const list = linesByStep.get(lk.id);
        if (list) list.push(l);
        else linesByStep.set(lk.id, [l]);
      }
    }
  }
  const arcStepById = new Map<string, { stage: number; lines: { id: string; field: string }[]; gates: any[] }>();
  for (const arc of snap.arc?.arcs ?? []) {
    for (const st of arc.steps) arcStepById.set(st.id, st);
  }

  const nodes: StoryMapNode[] = [];
  const edges: StoryMapEdge[] = [];
  const errorStepIds = new Set(
    snap.findings.filter(f => f.severity === "error" && f.entityRef?.kind === "quest_step").map(f => f.entityRef!.id),
  );
  const offVoiceStepIds = new Set(
    snap.findings.filter(f => f.entityRef?.kind === "quest_step" && (f.check === "#11" || f.check === "#12" || f.check === "#13")).map(f => f.entityRef!.id),
  );

  const order = questReadingOrder(chains, snap.arc);
  const rowOf = new Map<string, string>();
  for (const chain of chains) {
    const traderName = chain.trader?.display ?? chain.traderId;
    const traderKey = addCast(traderName, `trader:${chain.traderId}`); // same key their lines carry, so nobody is listed twice
    let prevId: string | null = null;
    let prevCol = -1;
    chain.steps.forEach((step, idxInChain) => {
      rowOf.set(step.id, chain.traderId);
      entityToNodeId.set(entityKey("quest_step", step.id), step.id);
      const speakers = new Set<string>([traderKey]);
      const stepLines: StoryMapLine[] = [];
      const arcStep = arcStepById.get(step.id);
      const seenLineIds = new Set<string>();
      const pushLineEntity = (e: SbEntity) => {
        if (seenLineIds.has(e.id)) return;
        seenLineIds.add(e.id);
        const who = storyLineSpeaker(e, idx);
        const sk = addCast(who, storyLineSpeakerKey(e));
        speakers.add(sk);
        stepLines.push({
          id: e.id,
          speaker: who,
          speakerKey: sk,
          text: cleanTodo(String(e.data?.text ?? e.display)),
          entity: e,
        });
      };
      let titleLine: SbEntity | null = null;
      for (const al of arcStep?.lines ?? []) {
        const le = idx.get("line", al.id);
        if (!le) continue;
        if (al.field === "title") { titleLine = le; seenLineIds.add(le.id); } // the heading, not something anyone says
        else pushLineEntity(le);
      }
      for (const le of linesByStep.get(step.id) ?? []) pushLineEntity(le);
      if (stepLines.length === 0 && typeof step.data?.story === "string" && step.data.story.trim()) {
        stepLines.push({
          id: `${step.id}:story`,
          speaker: traderName,
          speakerKey: traderKey,
          text: cleanTodo(step.data.story),
          entity: null,
        });
      }
      const changedLines: StoryMapChangedLine[] = [];
      let changed = false;
      for (const le of [titleLine, ...stepLines.map(l => l.entity)]) {
        if (isLineChanged(le)) {
          changed = true;
          const cl = le ? changedByLineId.get(entityKey(le.kind, le.id)) : null;
          if (cl) changedLines.push(cl);
        }
      }
      const hasError = errorStepIds.has(step.id);
      const offVoice = offVoiceStepIds.has(step.id);
      const stepIdx = step.data?.index != null ? `Step ${step.data.index}` : `Step ${idxInChain + 1}`;
      const locLink = step.links.find(l => l.kind === "location");
      const locName = locLink ? idx.get("location", locLink.id)?.display : null;
      const baseSub = locName ? `${traderName}, ${locName}` : `${traderName}, ${stepIdx}`;
      const subtitle = hasError ? "Broken ref"
        : offVoice ? "Off voice"
        : changed ? "Changed"
        : baseSub;
      const col = Math.max(prevCol + 1, arcStep?.stage ?? 0);
      prevCol = col;
      nodes.push({
        id: step.id,
        title: cleanTodo(step.display),
        subtitle,
        col,
        row: 0,
        x: 0,
        y: 0,
        entity: step,
        speakers: [...speakers],
        lines: stepLines,
        choices: [],
        nextStepIds: [],
        ending: false,
        unreachable: false,
        deadEnd: false,
        hasError,
        offVoice,
        changed,
        changedLines,
        minutes: null,
        task: step.data?.task ?? null,
        titleLine,
        opens: opensWhen(arcStep?.gates ?? [], idx),
        places: placesOf(step, idx),
      });
      if (prevId) {
        const prevNode = nodes.find(n => n.id === prevId);
        if (prevNode) prevNode.nextStepIds.push(step.id);
        edges.push({ id: `${prevId}->${step.id}`, from: prevId, to: step.id, dashed: false, broken: hasError });
      }
      prevId = step.id;
    });
  }

  // One row per character, so each story reads straight across; a column is a stage of the game, or one past the step before.
  const rowOrder = [...new Set(order.map(id => rowOf.get(id)!))];
  for (const n of nodes) {
    n.row = rowOrder.indexOf(rowOf.get(n.id)!);
    n.x = SM_COL_PAD + n.col * SM_COL_STEP;
    n.y = 12 + n.row * 58;
  }
  const width = SM_COL_PAD * 2 + Math.max(...nodes.map(n => n.col)) * SM_COL_STEP + SM_NODE_W;
  const height = Math.max(250, 24 + rowOrder.length * 58);
  const { breaks, noteCount } = findingBreaks(snap, idx, castMap, key => entityToNodeId.get(key) ?? null);

  return {
    mode: "quests",
    startId: order[0] ?? null,
    nodes,
    edges,
    cast: [...castMap.entries()].map(([key, label]) => ({ key, label })),
    breaks,
    width,
    height,
    endingCount: 0,
    order,
    noteCount,
  };
}

function FinalMockStorybookFrame({ name, onClose, children }: { name: string; onClose: () => void; children: React.ReactNode }) {
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(inMockFrame ? (name ? `Storybook: ${name}` : "Storybook") : null);
  return (
    <section className={inMockFrame ? "sb-root sb-mock-win" : "sb-root sb-mock-win mock-win"} data-testid="storybook-view" data-skin-view="final-mock" aria-label={name ? `Storybook: ${name}` : "Storybook"}>
      {!inMockFrame && (
        <header className="mock-ramp sb-mock-ramp">
          <span className="mock-px sb-mock-ramp-title">{name ? `Storybook: ${name}` : "Storybook"}</span>
          <span className="mock-win-btns" aria-hidden="true">
            <i className="mock-win-btn-min" />
            <i className="mock-win-btn-max" />
            <i className="mock-win-btn-close" />
          </span>
        </header>
      )}
      {!inMockFrame && (
        <div className="sb-mock-subbar">
          <div className="sb-mock-subbar-left">
            <button type="button" className="mock-t sb-mock-standalone-only" data-testid="sb-back" onClick={() => onClose()}>← Back</button>
          </div>
        </div>
      )}
      <div className="sb-mock-state-body">{children}</div>
    </section>
  );
}

function FinalMockStorybookTask({ task, idx, renderChip }: { task: Record<string, any>; idx: EntityIndex; renderChip: ChipRenderer }) {
  const item = task.item_id ? idx.get("item", String(task.item_id)) : null;
  const enemy = task.enemy_id ? idx.get("enemy", String(task.enemy_id)) : null;
  const loc = task.location ? idx.get("location", String(task.location)) : null;
  const room = task.room ? idx.get("room", String(task.room)) : null;
  const skill = task.skill ? idx.get("skill", String(task.skill)) : null;
  const { verb, place } = taskWords(task);
  return (
    <div className="sb-mock-task" data-testid="sb-mock-task">
      <span className="sb-mock-task-lbl">What to do</span>
      {verb && <span>{verb}</span>}
      {task.item_id && (item ? renderChip(item) : <span>{String(task.item_id).replace(/_/g, " ")}</span>)}
      {task.enemy_id && (enemy ? renderChip(enemy) : <span>{String(task.enemy_id).replace(/_/g, " ")}</span>)}
      {task.location && verb && <span>{place}</span>}
      {task.location && (loc ? renderChip(loc) : <span>{String(task.location).replace(/_/g, " ")}</span>)}
      {task.room && (room ? renderChip(room) : <span>{String(task.room).replace(/_/g, " ")}</span>)}
      {task.skill && (skill ? renderChip(skill) : <span>{String(task.skill).replace(/_/g, " ")}</span>)}
      {(task.room || task.skill) && task.level ? <span>level {task.level}</span> : null}
    </div>
  );
}

function FinalMockStorybookMap({
  map: baseMap,
  idx,
  lightTheme,
  path,
  currentFlags,
  followKey,
  setFollowKey,
  onSelectNode,
  onChoose,
  onStepTo,
  onRestart,
  onBackStep,
  onRiff,
  onFixBreak,
  onOpenViews,
  onOpenReview,
  onOpenNotes,
  renderChip,
  marks,
  snapSha,
  projectId,
}: {
  map: StoryMapData;
  idx: EntityIndex;
  lightTheme: boolean;
  path: string[];
  currentFlags: string[];
  followKey: string | null;
  setFollowKey: (next: string | null) => void;
  onSelectNode: (id: string) => void;
  onChoose: (choice: StoryMapChoice) => void;
  onStepTo: (nodeId: string) => void;
  onRestart: () => void;
  onBackStep: () => void;
  onRiff: (node: StoryMapNode | null) => void;
  onFixBreak: (b: StoryMapBreak) => void;
  onOpenViews: () => void;
  onOpenReview: (e: SbEntity) => void;
  onOpenNotes: () => void;
  renderChip: ChipRenderer;
  marks: MarksApi;
  snapSha: string;
  projectId: string;
}) {
  const [mapEl, setMapEl] = useState<HTMLDivElement | null>(null);
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    if (!mapEl) return;
    const measure = () => {
      const cs = getComputedStyle(mapEl);
      setRoom(mapEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(mapEl);
    return () => observer.disconnect();
  }, [mapEl]);
  const map = useMemo(() => spreadStoryMap(baseMap, room), [baseMap, room]);
  const portraits = useMemo(() => castPortraitRoles(map.cast), [map.cast]);
  const portrait = (key: string) => `/ui/shell-v2/mascot-${portraits.get(key) ?? CAST_MASCOT_ROLES[0]}-${lightTheme ? "light" : "dark"}.png`;
  const nodeById = useMemo(() => new Map(map.nodes.map(n => [n.id, n])), [map.nodes]);
  const [openBreakKey, setOpenBreakKey] = useState<string | null>(null);
  const [breakGroupOpen, setBreakGroupOpen] = useState<Partial<Record<BreakGroup["key"], boolean>>>({});
  const [pendingFix, setPendingFix] = useState<{ projectId: string; questId: string; savedOnQuestId: string; fixKey: string; title: string; committed: string; branch: string; matchKey: string; preSha: string } | null>(null);
  const [resolvedFix, setResolvedFix] = useState<ResolvedFixState | null>(null);
  const [recheckingUndo, setRecheckingUndo] = useState<{ projectId: string; preSha: string } | null>(null);
  const breakCountByNode = useMemo(() => {
    const m = new Map<string, number>();
    for (const b of map.breaks) {
      if (!b.nodeId) continue;
      m.set(b.nodeId, (m.get(b.nodeId) ?? 0) + 1);
    }
    return m;
  }, [map.breaks]);
  const breakGroups = useMemo(() => groupStoryBreaks(map.breaks), [map.breaks]);
  useEffect(() => {
    setPendingFix((cur) => (cur && cur.projectId === projectId ? cur : null));
    setResolvedFix((cur) => (cur && cur.projectId === projectId ? cur : null));
    setRecheckingUndo((cur) => (cur && cur.projectId === projectId ? cur : null));
    setBreakGroupOpen({});
  }, [projectId]);
  useEffect(() => {
    if (!recheckingUndo) return;
    if (recheckingUndo.projectId !== projectId || (snapSha && snapSha !== recheckingUndo.preSha)) {
      setRecheckingUndo(null);
    }
  }, [recheckingUndo, projectId, snapSha]);
  useEffect(() => {
    if (!pendingFix || pendingFix.projectId !== projectId || !snapSha || snapSha === pendingFix.preSha) return;
    const still = map.breaks.find(b => breakMatchKey(b) === pendingFix.matchKey);
    setResolvedFix({
      projectId: pendingFix.projectId,
      questId: pendingFix.questId,
      savedOnQuestId: pendingFix.savedOnQuestId,
      fixKey: pendingFix.fixKey,
      title: pendingFix.title,
      committed: pendingFix.committed,
      stillBrokenDesc: still ? still.desc : null,
      branch: pendingFix.branch,
    });
    setPendingFix(null);
  }, [pendingFix, projectId, snapSha, map.breaks]);
  const selectedId = path[path.length - 1] ?? map.startId;
  const selected = selectedId ? (nodeById.get(selectedId) ?? map.nodes[0] ?? null) : null;
  const pathSet = useMemo(() => new Set(path), [path]);
  const flagSet = useMemo(() => new Set(currentFlags), [currentFlags]);

  const nodeMatchesFollow = useCallback((node: StoryMapNode): boolean => {
    if (!followKey) return true;
    return node.speakers.includes(followKey);
  }, [followKey]);

  const nextStepNodes = useMemo(
    () => {
      if (!selected || map.mode !== "quests") return [];
      const after = map.order[map.order.indexOf(selected.id) + 1];
      return [...new Set([after, ...selected.nextStepIds])].map(id => nodeById.get(id)).filter((n): n is StoryMapNode => Boolean(n));
    },
    [selected, map.mode, map.order, nodeById],
  );
  const knows = useMemo(() => {
    const label = new Map(map.cast.map(c => [c.key, c.label]));
    return playerKnows(path.map(id => nodeById.get(id)).filter((n): n is StoryMapNode => Boolean(n)).map(n => ({
      title: n.title, people: n.speakers.map(k => label.get(k) ?? k), quest: map.mode === "quests", places: n.places ?? [],
    })));
  }, [path, nodeById, map.cast, map.mode]);

  // A picked choice or scene button goes away with its scene: keep the keyboard on the page, and start each scene at its top.
  const sceneRef = useRef<HTMLElement | null>(null);
  const shownRef = useRef(selected?.id);
  const selectedNodeId = selected?.id;
  useEffect(() => {
    if (shownRef.current === selectedNodeId) return;
    shownRef.current = selectedNodeId;
    if (sceneRef.current) sceneRef.current.scrollTop = 0;
    if (!document.activeElement || document.activeElement === document.body) sceneRef.current?.focus({ preventScroll: true });
    // Only the map scrolls to the scene, never the page around it.
    const node = mapEl?.querySelector<HTMLElement>("[aria-current='true']");
    if (!mapEl || !node) return;
    if (node.offsetLeft < mapEl.scrollLeft || node.offsetLeft + node.offsetWidth > mapEl.scrollLeft + mapEl.clientWidth) mapEl.scrollLeft = node.offsetLeft - mapEl.clientWidth / 2 + node.offsetWidth / 2;
    if (node.offsetTop < mapEl.scrollTop || node.offsetTop + node.offsetHeight > mapEl.scrollTop + mapEl.clientHeight) mapEl.scrollTop = node.offsetTop - mapEl.clientHeight / 2 + node.offsetHeight / 2;
  }, [selectedNodeId, mapEl]);

  if (map.mode === "empty" || !selected) {
    return (
      <div className="sb-mock-empty-wrap" data-testid="sb-mock-empty">
        <p className="sb-mock-empty">This project has no scenes or quests to read yet.</p>
        <button type="button" className="mock-b2" onClick={onOpenViews}>See everything else in the story</button>
        {map.breaks.length > 0 && (
          <section className="sb-mock-empty-breaks">
            <div className="sb-mock-sec-head">
              <h3 className="mock-px sb-mock-aside-h">Breaks to fix {map.breaks.length}</h3>
              <div className="mock-rule" aria-hidden="true" />
            </div>
            {map.breaks.map(b => (
              <div key={b.id} className="mock-row sb-mock-break-row">
                <button type="button" className="sb-mock-break-pick" onClick={() => onFixBreak(b)}>
                  <b className="sb-mock-break-title">{b.title}</b>
                  <span className="sb-mock-break-desc">{b.desc}</span>
                </button>
                <button type="button" className="mock-t sb-mock-fix-btn" onClick={() => onFixBreak(b)}>Fix it</button>
              </div>
            ))}
          </section>
        )}
      </div>
    );
  }

  const isEnding = selected.ending;
  const isDeadEnd = selected.deadEnd;
  const isChainEnd = map.mode === "quests" && nextStepNodes.length === 0;
  const trail = map.mode === "quests"
    ? `Quest ${map.order.indexOf(selected.id) + 1} of ${map.order.length}: ${selected.title}`
    : path.map(id => nodeById.get(id)?.title ?? id).join(", then ");
  const cutOff = map.mode === "scenes" && path.length === 1 && selected.id !== map.startId;
  const followed = followKey ? map.cast.find(c => c.key === followKey) ?? null : null;
  const followIds = followKey ? map.order.filter(id => nodeById.get(id)?.speakers.includes(followKey)) : [];
  const here = map.order.indexOf(selected.id);
  const followAt = followIds.indexOf(selected.id);
  const followPrev = followIds.filter(id => map.order.indexOf(id) < here).pop();
  const followNext = followIds.find(id => map.order.indexOf(id) > here);
  const unit = map.mode === "scenes" ? "scene" : "quest";
  const renderBreakRow = (b: StoryMapBreak) => {
    const mKey = breakMatchKey(b);
    const isOpen = openBreakKey === mKey;
    const fixable = b.fix?.kind === "fixable";
    const showResultHere = resolvedFix && b.fix?.kind === "fixable" && b.fix.fixKey === resolvedFix.fixKey && resolvedFix.stillBrokenDesc;
    return (
      <div key={b.id} className={`sb-break-item${fixable ? " sb-break-item-fixable" : ""}`} data-testid="sb-mock-break-row" data-fixable={fixable ? "true" : "false"}>
        <div className="sb-break-item-head">
          <button
            type="button"
            className="sb-mock-break-pick"
            onClick={() => {
              if (b.nodeId) onSelectNode(b.nodeId);
              setOpenBreakKey((cur) => (cur === mKey ? null : mKey));
            }}
          >
            <b className="sb-mock-break-title">{b.title}</b>
            <span className="sb-mock-break-desc">{b.desc}</span>
          </button>
          <button
            type="button"
            className="mock-t sb-mock-fix-btn"
            data-testid="sb-mock-fix-btn"
            aria-expanded={isOpen}
            onClick={() => setOpenBreakKey((cur) => (cur === mKey ? null : mKey))}
          >
            {isOpen ? "Hide" : fixable ? "Fix it" : "Details"}
          </button>
        </div>
        {showResultHere && (
          <BreakFixResultBanner
            m={marks}
            resolved={resolvedFix}
            onDismiss={() => setResolvedFix(null)}
            onUndoStart={() => setRecheckingUndo({ projectId, preSha: snapSha })}
            onUndoFail={() => setRecheckingUndo(null)}
            onUndoDone={(r) => {
              setResolvedFix(null);
              if (r?.refreshFailed) setRecheckingUndo(null);
            }}
          />
        )}
        {isOpen && (
          <BreakFixPanel
            item={b}
            marks={marks}
            snapSha={snapSha}
            onSendToLane={(br) => onFixBreak(br as StoryMapBreak)}
            onCancel={() => setOpenBreakKey(null)}
            onSaved={(meta) => {
              const questId = b.nodeId ?? "";
              const savedOnQuestId = selected.id;
              setPendingFix({ ...meta, projectId, questId, savedOnQuestId });
              if (meta.refreshFailed) {
                setResolvedFix({
                  projectId,
                  questId,
                  savedOnQuestId,
                  fixKey: meta.fixKey,
                  title: meta.title,
                  committed: meta.committed,
                  stillBrokenDesc: null,
                  branch: meta.branch,
                  refreshPending: true,
                });
              }
              setOpenBreakKey(null);
            }}
          />
        )}
      </div>
    );
  };
  const canEdit = selected.lines.some(l => entityTarget(l.entity, marks.lines)) || Boolean(entityTarget(selected.titleLine, marks.lines));
  const pickByNumber = (e: React.KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !/^[1-9]$/.test(e.key) || (e.target as HTMLElement).closest("input, textarea, select, .sb-mark")) return;
    const i = Number(e.key) - 1;
    const c = selected.choices[i];
    if (map.mode === "scenes") { if (!c || (c.needs && !flagSet.has(c.needs))) return; e.preventDefault(); onChoose(c); }
    else if (nextStepNodes[i]) { e.preventDefault(); onStepTo(nextStepNodes[i].id); }
  };
  const hasChoices = map.mode === "scenes" && selected.choices.length > 0;
  const hasNextSteps = map.mode === "quests" && nextStepNodes.length > 0;
  const activeStepMinutes = selected.minutes != null ? `About ${selected.minutes} min` : null;

  return (
    <div className="sb-mock-map-layout" data-testid="sb-mock-map-layout" onKeyDown={pickByNumber}>
      {/* Follow cast filter strip */}
      {map.cast.length > 0 && (
        <div className="sb-mock-follow" role="group" aria-label="Follow character" data-testid="sb-mock-follow">
          <span className="mock-px sb-mock-follow-lbl">Follow</span>
          {map.cast.map(person => {
            const on = followKey === person.key;
            return (
              <button
                key={person.key}
                type="button"
                className="mock-t sb-mock-cast-btn"
                aria-pressed={on}
                data-testid={`sb-mock-follow-${person.key}`}
                onClick={() => setFollowKey(on ? null : person.key)}
              >
                <img
                  src={portrait(person.key)}
                  alt=""
                  width={32}
                  height={32}
                  className="sb-mock-portrait-sm"
                />
                <span>{person.label}</span>
              </button>
            );
          })}
          {followed && (
            <span className="sb-mock-follow-nav" data-testid="sb-mock-follow-nav">
              <span role="status">{followAt >= 0 ? `${followed.label}: ${unit} ${followAt + 1} of ${followIds.length}` : `${followed.label} is in ${followIds.length} ${unit}${followIds.length === 1 ? "" : "s"}, not this one`}</span>
              <button type="button" className="mock-t" data-testid="sb-mock-follow-prev" disabled={!followPrev} onClick={() => followPrev && onSelectNode(followPrev)}>Previous</button>
              <button type="button" className="mock-t" data-testid="sb-mock-follow-next" disabled={!followNext} onClick={() => followNext && onSelectNode(followNext)}>Next</button>
            </span>
          )}
        </div>
      )}

      {/* Horizontal node-edge story map */}
      <div ref={setMapEl} className="sb-mock-map" aria-label="Story map" data-testid="sb-mock-map">
        <div
          className="sb-mock-map-inner"
          style={{ width: `${map.width}px`, height: `${map.height}px` }}
        >
          <svg
            aria-hidden="true"
            className="sb-mock-edges"
            width={map.width}
            height={map.height}
            viewBox={`0 0 ${map.width} ${map.height}`}
          >
            {map.edges.map(edge => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              const isPlayed = map.mode === "quests" ? pathSet.has(edge.from) && pathSet.has(edge.to) : path.some((id, i) => id === edge.from && path[i + 1] === edge.to);
              const bothMatch = nodeMatchesFollow(from) && nodeMatchesFollow(to);
              const tone = !bothMatch ? "dim"
                : edge.broken ? "broken"
                : isPlayed ? "active"
                : "default";
              return (
                <path
                  key={edge.id}
                  d={buildEdgePath(from, to, map.nodes, map.height)}
                  className="sb-mock-edge"
                  data-tone={tone}
                  strokeDasharray={edge.dashed ? "6 5" : undefined}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
          </svg>
          {map.nodes.map(node => {
            const cur = node.id === selected.id;
            const visited = !cur && pathSet.has(node.id);
            const dimmed = followKey !== null && !nodeMatchesFollow(node);
            const isBad = node.unreachable || node.deadEnd || node.hasError || node.offVoice;
            const tone = cur ? "current"
              : dimmed ? "dim"
              : isBad ? "bad"
              : visited ? "visited"
              : node.ending ? "ending"
              : node.changed ? "changed"
              : "default";
            const subTone = cur ? "current"
              : dimmed ? "dim"
              : isBad ? "bad"
              : node.changed ? "changed"
              : node.ending ? "ending"
              : "muted";
            return (
              <button
                key={node.id}
                type="button"
                className="sb-mock-node"
                data-tone={tone}
                data-dim={dimmed ? "true" : undefined}
                data-testid={`sb-mock-node-${node.id}`}
                aria-current={cur ? "true" : undefined}
                style={{
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  width: `${SM_NODE_W}px`,
                  height: `${SM_NODE_H}px`,
                }}
                title={[node.title, node.subtitle].filter(Boolean).join("\n")}
                onClick={() => onSelectNode(node.id)}
              >
                <span className="sb-mock-node-title">
                  {node.title}
                  {(breakCountByNode.get(node.id) ?? 0) > 0 && (
                    <span className="sb-break-node-chip" data-testid={`sb-mock-node-breaks-${node.id}`} title={`${breakCountByNode.get(node.id)} break${breakCountByNode.get(node.id) === 1 ? "" : "s"}`}>
                      {breakCountByNode.get(node.id)}
                    </span>
                  )}
                </span>
                {node.subtitle && <span className="sb-mock-node-sub" data-tone={subTone}>{node.subtitle}</span>}
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom 2-column scene inspector + breaks/playthrough rail */}
      <div className="sb-mock-bottom">
        <article ref={sceneRef} tabIndex={-1} className="sb-mock-scene" data-testid="sb-mock-scene" aria-label={selected.title}>
          <div className="sb-mock-scene-head">
            <h3 className="mock-px sb-mock-scene-title">{selected.title}</h3>
            {selected.subtitle && <span className="sb-mock-scene-sub">{selected.subtitle}</span>}
            {activeStepMinutes && <span className="sb-mock-scene-len">{activeStepMinutes}</span>}
          </div>
          {selected.titleLine && <div className="sb-mock-title-edit"><span className="sb-mock-quiet">Title</span><MarkButtons key={selected.titleLine.id} e={selected.titleLine} m={marks} /></div>}
          {selected.opens && selected.opens.length > 0 && <p className="sb-mock-quiet sb-mock-opens" data-testid="sb-mock-opens">Opens when {selected.opens.join(", and ")}.</p>}

          <div className="sb-mock-lines">
            {selected.lines.length === 0 ? (
              <p className="sb-mock-quiet">Nobody says anything in this {unit} yet.</p>
            ) : selected.lines.map(line => (
              <div key={line.id} className="sb-mock-line" data-testid="sb-mock-line">
                <img
                  src={portrait(line.speakerKey)}
                  alt=""
                  width={48}
                  height={48}
                  className="sb-mock-portrait-lg"
                />
                <div className="sb-mock-line-body">
                  <div className="sb-mock-line-meta">
                    <span className="mock-px sb-mock-speaker">{line.speaker}</span>
                    {line.entity && (
                      <button
                        type="button"
                        className="mock-t sb-mock-line-review"
                        onClick={() => onOpenReview(line.entity!)}
                      >
                        Details
                      </button>
                    )}
                  </div>
                  <p className="sb-mock-line-text">{line.text}</p>
                  {line.entity && <MarkButtons key={line.entity.id} e={line.entity} m={marks} />}
                </div>
              </div>
            ))}
          </div>

          {canEdit && (
            <div className="sb-mock-save" data-testid="sb-mock-save">
              {marks.state.exists || marks.starting || marks.error
                ? <MarksBar m={marks} />
                : <p className="sb-mock-quiet">Your changes go to a separate review copy. The game itself does not change until that copy is merged.</p>}
            </div>
          )}

          {selected.task && <FinalMockStorybookTask task={selected.task} idx={idx} renderChip={renderChip} />}

          {hasChoices && (
            <div className="sb-mock-choices-sec" data-testid="sb-mock-choices">
              <h4 className="mock-px sb-mock-subhead">What does the player do?</h4>
              <div className="sb-mock-choices">
                {selected.choices.map((c, i) => {
                  const locked = Boolean(c.needs && !flagSet.has(c.needs));
                  const note = locked
                    ? `Locked, needs “${c.needs}”`
                    : c.sets
                      ? `Remembers “${c.sets}”`
                      : c.note ?? "";
                  return (
                    <button
                      key={`${i}:${c.to}`}
                      type="button"
                      className="mock-row sb-mock-choice"
                      data-locked={locked ? "true" : undefined}
                      data-testid={`sb-mock-choice-${i}`}
                      aria-disabled={locked || undefined}
                      onClick={() => { if (!locked) onChoose(c); }}
                    >
                      <span className="mock-px sb-mock-choice-k">{i + 1}</span>
                      <b className="sb-mock-choice-lbl">{c.label}</b>
                      {note && <span className="sb-mock-choice-note" data-tone={locked ? "locked" : undefined}>{note}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {hasNextSteps && (
            <div className="sb-mock-choices-sec" data-testid="sb-mock-next-steps">
              <h4 className="mock-px sb-mock-subhead">What comes next</h4>
              <div className="sb-mock-choices">
                {nextStepNodes.map((n, i) => (
                  <button
                    key={n.id}
                    type="button"
                    className="mock-row sb-mock-choice"
                    data-testid={`sb-mock-next-${i}`}
                    onClick={() => onStepTo(n.id)}
                  >
                    <span className="mock-px sb-mock-choice-k">{i + 1}</span>
                    <b className="sb-mock-choice-lbl">{n.title}</b>
                    <span className="sb-mock-choice-note">{selected.nextStepIds.includes(n.id) ? `${map.cast.find(c => c.key === n.speakers[0])?.label ?? "Same character"} continues` : n.subtitle}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {isEnding && (
            <div className="sb-mock-endrow" data-testid="sb-mock-ending">
              <b className="sb-mock-ending-txt">Ending reached. {path.length} {path.length === 1 ? "scene" : "scenes"}.</b>
              <button type="button" className="mock-b1" onClick={onRestart}>Play again</button>
            </div>
          )}

          {!isEnding && isDeadEnd && (
            <div className="sb-mock-endrow" data-testid="sb-mock-deadend">
              <b className="sb-mock-deadend-txt">Dead end. No choices lead out of this scene.</b>
              <button type="button" className="mock-b1" onClick={onRestart}>Play again</button>
            </div>
          )}

          {isChainEnd && (
            <div className="sb-mock-endrow" data-testid="sb-mock-chain-end">
              <span className="sb-mock-quiet">That is the last quest in the story.</span>
              <button type="button" className="mock-t" onClick={() => onRiff(selected)}>Riff on this quest</button>
            </div>
          )}
        </article>

        <aside className="sb-mock-aside" data-testid="sb-mock-aside">
          <section>
            <div className="sb-mock-sec-head">
              <h3 className="mock-px sb-mock-aside-h">Breaks to fix {map.breaks.length}</h3>
              <div className="mock-rule" aria-hidden="true" />
            </div>
            {recheckingUndo && recheckingUndo.projectId === projectId && !marks.authorError && (
              <div className="sb-author-result sb-break-result" data-testid="sb-break-rechecking-banner" role="status">
                <span>Re-checking…</span>
              </div>
            )}
            {resolvedFix
              && resolvedFix.projectId === projectId
              && (resolvedFix.savedOnQuestId === selected.id || (resolvedFix.questId && resolvedFix.questId === selected.id))
              && !resolvedFix.stillBrokenDesc && (
              <BreakFixResultBanner
                m={marks}
                resolved={resolvedFix}
                onDismiss={() => setResolvedFix(null)}
                onUndoStart={() => setRecheckingUndo({ projectId, preSha: snapSha })}
                onUndoFail={() => setRecheckingUndo(null)}
                onUndoDone={(r) => {
                  setResolvedFix(null);
                  if (r?.refreshFailed) setRecheckingUndo(null);
                }}
              />
            )}
            {map.breaks.length === 0 ? (
              <p className="sb-mock-quiet">No breaks found.</p>
            ) : (
              <div className="sb-mock-breaks" data-testid="sb-mock-breaks">
                {breakGroups[0]?.presentation === "inline" && !Object.hasOwn(breakGroupOpen, breakGroups[0].key) ? (
                  breakGroups[0].items.map(renderBreakRow)
                ) : (
                  breakGroups.map((g) => {
                    const isOpen = breakGroupOpen[g.key] ?? (g.presentation === "open");
                    return (
                      <details key={g.key} open={isOpen} className="sb-break-group" data-testid={`sb-break-group-${g.key}`}>
                        <summary
                          className="sb-break-group-summary"
                          onClick={(ev) => {
                            ev.preventDefault();
                            setBreakGroupOpen((cur) => ({ ...cur, [g.key]: !(cur[g.key] ?? (g.presentation === "open")) }));
                          }}
                        >
                          {g.label} <span className="sb-count">{g.items.length}</span>
                        </summary>
                        <div className="sb-break-group-list">
                          {g.items.map(renderBreakRow)}
                        </div>
                      </details>
                    );
                  })
                )}
              </div>
            )}
            {map.noteCount > 0 && (
              <button type="button" className="mock-t sb-mock-more" data-testid="sb-mock-notes" onClick={onOpenNotes}>See {map.noteCount} smaller note{map.noteCount === 1 ? "" : "s"}</button>
            )}
          </section>

          {selected.changed && selected.changedLines.length > 0 && (
            <section data-testid="sb-mock-changed">
              <div className="sb-mock-sec-head">
                <h3 className="mock-px sb-mock-aside-h">Changed by agents</h3>
                <div className="mock-rule" aria-hidden="true" />
              </div>
              {selected.changedLines.map(cl => (
                <div key={cl.id} className="sb-mock-changed-item">
                  {cl.oldText && <p className="sb-mock-diff-old">{cl.oldText}</p>}
                  <p className="sb-mock-diff-new">{cl.newText}</p>
                </div>
              ))}
            </section>
          )}

          <section data-testid="sb-mock-playthrough">
            <div className="sb-mock-sec-head">
              <h3 className="mock-px sb-mock-aside-h">This playthrough</h3>
              <div className="mock-rule" aria-hidden="true" />
            </div>
            <p className="sb-mock-trail" data-testid="sb-mock-trail">{trail}</p>
            {cutOff && <p className="sb-mock-quiet" data-testid="sb-mock-cutoff">No route from the start gets here, so nothing is remembered.</p>}
            {currentFlags.length > 0 && (
              <div className="sb-mock-flags" data-testid="sb-mock-flags">
                {currentFlags.map(f => (
                  <span key={f} className="sb-mock-flag" data-testid="sb-mock-flag">{f}</span>
                ))}
              </div>
            )}
            <p className="sb-mock-quiet" data-testid="sb-mock-flags-note">
              {currentFlags.length > 0 ? "What the game remembers so far." : knows.done.length > 0 ? "What the player has done and seen so far." : "Nothing remembered yet."}
            </p>
            <dl className="sb-mock-knows" data-testid="sb-mock-knows">
              {knows.met.length > 0 && <><dt>Has met</dt><dd>{knows.met.join(", ")}</dd></>}
              {knows.places.length > 0 && <><dt>Has been to</dt><dd>{knows.places.join(", ")}</dd></>}
              {knows.done.length > 0 && <><dt>Has finished</dt><dd>{knows.done.join(", ")}</dd></>}
            </dl>
            {map.mode === "quests" && <p className="sb-mock-quiet">Quests from different characters can be done in another order; this is the order the game opens them.</p>}
          </section>
        </aside>
      </div>
    </div>
  );
}

/** Registry not settled yet (slow or unreachable server): still a takeover you can leave with Back or Esc. */
function StorybookLoading({ onClose }: { onClose: () => void }) {
  const finalMock = useSkin();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (document.querySelector(".modal-back, [role='dialog']")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  if (finalMock) {
    return (
      <FinalMockStorybookFrame name="" onClose={onClose}>
        <p role="status" className="sb-mock-empty">Loading Storybook…</p>
      </FinalMockStorybookFrame>
    );
  }
  return (
    <div className="sb-root" data-testid="storybook-view">
      <header className="sb-head">
        <button type="button" className="sb-btn sb-back" data-testid="sb-back" aria-label="Back" onClick={() => onClose()}><span className="sb-back-arrow" aria-hidden="true">←</span><span className="sb-back-text" aria-hidden="true"> Back</span></button>
      </header>
      <p role="status" className="sb-notice">Loading Storybook…</p>
    </div>
  );
}

function EfiStorybookView({ projectId, name, onClose, initial, needsYou = 0, onNeedsYou }: StorybookViewProps) {
  const finalMock = useSkin();
  const lightTheme = useLightTheme();
  const inMockFrame = useStationMockFrame();
  // New-look station: its history entries keep the URL as it is and carry { sbStation }, never ?sb= / { sb }, which mean the full-page
  // takeover (Back onto one would open it over the station). Each entry also says whether the story map or the tabs were showing.
  const inStation = finalMock && inMockFrame;
  useStationFrameTitle(finalMock && inMockFrame ? (name ? `Storybook: ${name}` : "Storybook") : null);
  const [state, setState] = useState<LoadState>(initial ? { kind: "ok", snap: initial } : { kind: "loading" });
  const [mockView, setMockView] = useState<"map" | "tabs">("map");
  const [viewsOpen, setViewsOpen] = useState(false);
  const [followKey, setFollowKey] = useState<string | null>(null);
  const [playPath, setPlayPath] = useState<string[]>([]);
  const [flagsHistory, setFlagsHistory] = useState<string[][]>([[]]);
  const [mockChatNote, setMockChatNote] = useState<string | null>(null);
  const [loadTry, setLoadTry] = useState(0);
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [lastKnownDefaultRef, setLastKnownDefaultRef] = useState<string | null>(null);
  const [lastKnownAvailableRefs, setLastKnownAvailableRefs] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [jump, setJump] = useState<{ key: string; focus: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>("home");
  const [sel, setSelAll] = useState<Record<Tab, string | null>>(NO_SEL);
  const [questMode, setQuestMode] = useState<QuestMode>("arcs");
  const [navView, setNavView] = useState<SbNavState>(initialSbNav());
  // Each findings tab keeps its own category filter (a Problems filter must not leak into Review's text rows).
  const [activeProblems, setActiveProblems] = useState<Set<SbCategory>>(new Set());
  const [textFocus, setTextFocus] = useState<TextFocus>(null); // "→ line": the Review row to open, scroll to and flash
  const clearTextFocus = useCallback(() => setTextFocus(null), []);
  const [reviewChromeFolded, setReviewChromeFolded] = useState(false);
  const [scope, setScope] = useState<FindingScope>("problems"); // Problems tab: problems | story
  const [checks, setChecks] = useState<ReadonlySet<string> | null>(null); // Home signal card -> Problems filtered to that signal's checks
  const [changes, setChanges] = useState<SbChanges | null>(null); // V8
  const [seenBusy, setSeenBusy] = useState(false);
  const [seenError, setSeenError] = useState<string | null>(null);
  const [suggestionsPayload, setSuggestionsPayload] = useState<SbSuggestionsPayload | null>(null); // V13a
  const [checkDismissals, setCheckDismissals] = useState<SbCheckDismissalsState>({ exists: false, damaged: false, error: null, dismissals: [] });
  const teamsRev = useTeams();
  const [preset, setPreset] = useState<TextPreset>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const guideCheckedFor = useRef<string | null>(null);
  // Vault landing state: when a project has an Obsidian vault configured, land on StorybookVault first
  // and keep the existing views one click behind "Checks & browse".
  const [vaultStatus, setVaultStatus] = useState<VaultStatus | null>(null);
  const [vaultCheckedFor, setVaultCheckedFor] = useState<string | null>(null);
  const [showBrowse, setShowBrowse] = useState(false);
  const [vaultUi, setVaultUi] = useState<VaultUiState>(() => createDefaultVaultUiState());
  useEffect(() => {
    setVaultStatus(null);
    setVaultCheckedFor(null);
    setShowBrowse(false);
    setVaultUi(createDefaultVaultUiState());
    if (initial) return;
    let cancelled = false;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 10_000);
    fetch(`${api(projectId)}/vault`, { cache: "no-store", signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => {
        if (cancelled) return;
        if (body && typeof body === "object" && body.configured === true) {
          setVaultStatus(body as VaultStatus);
        }
      })
      .catch(() => { /* ignore network errors or timeout; vault check is non-blocking */ })
      .finally(() => {
        window.clearTimeout(timer);
        if (!cancelled) setVaultCheckedFor(projectId);
      });
    return () => { cancelled = true; window.clearTimeout(timer); ctrl.abort(); };
  }, [projectId, initial]);
  const vaultConfigured = Boolean(vaultStatus?.configured);
  const showVaultLanding = vaultConfigured && !showBrowse;

  // V7 minor 2 (idea-1172): real history entries for in-Storybook tab/sheet navigation + scroll restoration.
  const rootRef = useRef<HTMLDivElement>(null);
  const tabsScrollRef = useRef<HTMLDivElement>(null);
  const scrollContainer = useCallback(() => (finalMock ? tabsScrollRef.current : rootRef.current), [finalMock]);
  const navRef = useRef<SbNavState>(initialSbNav());
  const tabScrollRef = useRef<Partial<Record<Tab, number>>>({});
  const leftScrollRef = useRef<Map<number, number>>(new Map());
  const pendingScrollRef = useRef<number | null>(null);
  const [scrollTick, setScrollTick] = useState(0);

  const applyNav = useCallback((next: SbNavState, restoreScroll: number | null) => {
    navRef.current = next;
    setTab(next.tab);
    setSelAll(next.sel);
    setQuestMode(next.questMode);
    setScope(next.scope);
    setChecks(next.checks ? new Set(next.checks) : null);
    setNavView(next);
    if (next.view) setMockView(next.view);
    if (restoreScroll !== null) {
      pendingScrollRef.current = restoreScroll;
      setScrollTick((n) => n + 1);
    }
  }, []);

  const pushNav = useCallback((
    patch: { tab?: Tab; sel?: Partial<Record<Tab, string | null>>; questMode?: QuestMode; scope?: FindingScope; checks?: string[] | null; view?: SbStationView },
    opts?: { restoreTabScroll?: boolean; skipScroll?: boolean; replaceCurrent?: boolean },
  ) => {
    const cur: SbNavState = inStation ? { ...navRef.current, view: navRef.current.view ?? "map" } : navRef.current;
    const curScroll = scrollContainer()?.scrollTop ?? 0;
    tabScrollRef.current[cur.tab] = curScroll;
    const destTab = patch.tab ?? cur.tab;
    const destScroll = opts?.restoreTabScroll ? (tabScrollRef.current[destTab] ?? 0) : 0;
    // In the station every move lands on the tabs, unless it asks for the map.
    const next = nextSbNav(cur, { ...patch, scrollTop: destScroll, ...(inStation ? { view: patch.view ?? "tabs" } : {}) });
    if (isSameSbNav(cur, next)) return;
    for (const d of leftScrollRef.current.keys()) {
      if (d >= next.depth) leftScrollRef.current.delete(d);
    }
    if (typeof history !== "undefined") {
      if (opts?.replaceCurrent) {
        leftScrollRef.current.set(cur.depth, curScroll);
        if (inStation) history.replaceState({ sbStation: projectId, sbNav: next }, "");
        else history.replaceState({ sb: projectId, sbNav: next }, "", withSb(projectId));
      } else {
        leftScrollRef.current.delete(cur.depth);
        const curState = withoutPhoneLayers(history.state) ?? {};
        const left = { ...cur, scrollTop: curScroll };
        if (inStation) {
          history.replaceState({ ...curState, sbStation: projectId, sbNav: left }, "");
          history.pushState({ sbStation: projectId, sbNav: next }, "");
        } else {
          history.replaceState({ ...curState, sb: projectId, sbNav: left }, "", withSb(projectId));
          history.pushState({ sb: projectId, sbNav: next }, "", withSb(projectId));
        }
      }
    }
    applyNav(next, opts?.skipScroll ? null : destScroll);
  }, [projectId, applyNav, inStation, scrollContainer]);

  useEffect(() => {
    if (typeof history === "undefined") return;
    const st = history.state as { sb?: unknown; sbStation?: unknown } | null;
    const saved = (inStation ? st?.sbStation : st?.sb) === projectId ? readSbNav(history.state) : null; // another project's entry must not seed this one
    if (saved) applyNav(saved, saved.scrollTop);
  }, [projectId, applyNav, inStation]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const applyRestored = (restored: SbNavState) => {
      const rawSaved = leftScrollRef.current.get(restored.depth);
      const effective = rawSaved !== undefined ? { ...restored, scrollTop: rawSaved } : restored;
      if (rawSaved !== undefined && typeof history !== "undefined") {
        const st = history.state && typeof history.state === "object" ? history.state : {};
        if (inStation) history.replaceState({ ...st, sbStation: projectId, sbNav: effective }, "");
        else history.replaceState({ ...st, sb: projectId, sbNav: effective }, "", withSb(projectId));
        leftScrollRef.current.delete(restored.depth);
      }
      applyNav(effective, effective.scrollTop);
    };
    const onPop = (e: PopStateEvent) => {
      if (isPhoneBackPop(e)) return;
      if (inStation) {
        const own = (history.state as { sbStation?: unknown } | null)?.sbStation === projectId ? readSbNav(history.state) : null;
        if (own) applyRestored(own); // any other entry is not ours: App and the station strip land it
        return;
      }
      if (urlProject() !== projectId) return;
      const st = history.state as { sb?: unknown } | null;
      const restored = (st?.sb === projectId ? readSbNav(history.state) : null) ?? initialSbNav();
      applyRestored(restored);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [projectId, applyNav, inStation]);

  // Restore the pending scroll only once the snapshot content is rendered, and retry for a few frames while the page is still too short
  // (a sheet reaching full height, a reload before the snapshot loads), then give up so a stale target never hijacks later scrolling.
  const navReady = state.kind === "ok";
  useLayoutEffect(() => {
    if (pendingScrollRef.current === null || !navReady) return;
    const target = pendingScrollRef.current;
    let frames = 0;
    let raf = 0;
    const apply = () => {
      const el = scrollContainer();
      if (!el) return;
      el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) <= 1 || target === 0 || ++frames > 30) { if (pendingScrollRef.current === target) pendingScrollRef.current = null; return; }
      raf = requestAnimationFrame(apply);
    };
    apply();
    return () => cancelAnimationFrame(raf);
  }, [scrollTick, tab, questMode, mockView, navReady, scrollContainer]);

  const goBackFromSheet = useCallback(() => {
    if (navRef.current.depth > 0 && typeof history !== "undefined") {
      history.back();
      return;
    }
  }, []);

  // Reset selected ref when switching projects so a review branch name never leaks across repos.
  const selectedRefRef = useRef<string | null>(null);
  selectedRefRef.current = selectedRef;
  const curProjectRef = useRef(projectId);
  curProjectRef.current = projectId;
  const skipLoadRef = useRef<{ ref: string; token: number } | null>(null);
  const skipTokenRef = useRef(0);
  const syncedBranchRef = useRef<string | null>(null);
  const syncedApplyShaRef = useRef<string | null>(null);
  const setSelectedRefWithoutLoad = useCallback((nextRef: string) => {
    const token = ++skipTokenRef.current;
    setSelectedRef((cur) => {
      if (cur === nextRef) {
        skipLoadRef.current = null;
        return cur;
      }
      skipLoadRef.current = { ref: nextRef, token };
      return nextRef;
    });
  }, []);
  useEffect(() => {
    setSelectedRef(null);
    setLastKnownDefaultRef(null);
    setLastKnownAvailableRefs([]);
    skipLoadRef.current = null;
    skipTokenRef.current++;
    syncedBranchRef.current = null;
    syncedApplyShaRef.current = null;
  }, [projectId]);

  // One request sequence shared by the initial GET, ref switches, author refetches, and refresh(): only the newest response may write state,
  // and a project change (or unmount) invalidates everything in flight.
  const seq = useRef(0);
  // Dedicated sequence for Refresh's busy spinner so a superseded refresh (e.g. author edit starting mid-refresh) never gets stuck on "Refreshing…".
  const refreshSeq = useRef(0);
  useEffect(() => {
    refreshSeq.current++;
    setBusy(false);
  }, [projectId]);
  useEffect(() => {
    if (initial) { setState({ kind: "ok", snap: initial }); return; }
    const skip = skipLoadRef.current;
    skipLoadRef.current = null;
    if (skip && selectedRef === skip.ref && skip.token === skipTokenRef.current) {
      return;
    }
    const my = ++seq.current;
    setState({ kind: "loading" });
    setNotice(null);
    setChecked(null);
    call(snapshotUrl(projectId, selectedRef))
      .then((r) => { if (seq.current === my) setState(interpretLoad(r.status, r.body)); })
      .catch((e) => { if (seq.current === my) setState({ kind: "error", message: e instanceof Error ? e.message : String(e) }); });
    return () => { seq.current++; };
  }, [projectId, initial, loadTry, selectedRef]);

  const snap = state.kind === "ok" ? state.snap : null;
  const snapObjRef = useRef<SbSnapshot | null>(null);
  snapObjRef.current = snap;
  useEffect(() => {
    if (snap?.defaultRef) setLastKnownDefaultRef(snap.defaultRef);
    if (snap?.availableRefs?.length) setLastKnownAvailableRefs(snap.availableRefs);
  }, [snap?.defaultRef, snap?.availableRefs]);
  const defaultRef = snap?.defaultRef ?? lastKnownDefaultRef;
  const defaultRefRef = useRef<string | null>(null);
  defaultRefRef.current = defaultRef;
  const snapRef = snap?.ref?.trim() || "";
  const availableRefs = useMemo(() => {
    if (snap?.availableRefs?.length) return snap.availableRefs;
    if (lastKnownAvailableRefs.length) return lastKnownAvailableRefs;
    return snapRef ? [snapRef] : [];
  }, [snap?.availableRefs, snapRef, lastKnownAvailableRefs]);
  const freshness = useMemo(() => (snap ? describeFreshness(snap) : null), [snap]);
  const isLoading = state.kind === "loading";
  const activeRefValue = isLoading
    ? (selectedRef ?? defaultRef ?? "")
    : (snapRef || selectedRef || defaultRef || "");
  const isReviewRef = Boolean(freshness?.isReviewBranch);
  const activeRefIsReview = activeRefValue.startsWith("storybook/review-");
  const showRefSelect = availableRefs.length > 1;
  const activeRefLabel = refDisplayLabel(activeRefValue, defaultRef);
  const showFullRefCaption = showRefSelect && activeRefLabel.length > 34;
  const refSelectTitle = activeRefValue
    ? `${activeRefValue}${activeRefIsReview ? " (your review copy: edits go here, not the game)" : ""} — switch Storybook branch`
    : "Switch between the game branch (read-only) and your local review copy";
  const loadingRef = selectedRef ?? defaultRef;
  const loadingRefLabel = refDisplayLabel(loadingRef, defaultRef);
  const loadingText = loadingRefLabel
    ? `Loading ${loadingRefLabel}…${loadingRef?.startsWith("storybook/review-") ? " (your review copy)" : ""}`
    : "Loading Storybook…";
  const defaultRefLabel = refDisplayLabel(defaultRef, defaultRef) || "game branch";
  const snapRefLabel = snapRef ? refDisplayLabel(snapRef, defaultRef) : "";
  const switchRef = useCallback((nextRef: string) => {
    skipLoadRef.current = null;
    const target = !nextRef || (defaultRef && nextRef === defaultRef) ? null : nextRef;
    setSelectedRef(target);
  }, [defaultRef]);
  const changesSeq = useRef(0);
  useEffect(() => {
    changesSeq.current++;
    setChanges(null);
    setSeenError(null);
    return () => { changesSeq.current++; };
  }, [projectId, initial]);
  const loadChanges = useCallback(async () => {
    if (initial) return;
    const my = ++changesSeq.current;
    try {
      const r = await call(`${api(projectId)}/changes`);
      if (changesSeq.current !== my) return;
      setChanges(r.status === 200 && r.body && typeof r.body === "object" && r.body.counts ? (r.body as SbChanges) : null);
    } catch { if (changesSeq.current === my) setChanges(null); }
  }, [projectId, initial]);
  const snapSha = snap?.sha;
  useEffect(() => { if (snapSha) void loadChanges(); }, [snapSha, loadChanges]);
  const suggestionsSeq = useRef(0);
  useEffect(() => {
    suggestionsSeq.current++;
    setSuggestionsPayload(null);
    return () => { suggestionsSeq.current++; };
  }, [projectId, initial]);
  const loadSuggestions = useCallback(async () => {
    if (initial) return;
    const my = ++suggestionsSeq.current;
    try {
      const r = await call(`${api(projectId)}/suggestions`);
      if (suggestionsSeq.current !== my) return;
      setSuggestionsPayload(r.status === 200 && r.body && typeof r.body === "object" && Array.isArray(r.body.suggestions) ? (r.body as SbSuggestionsPayload) : null);
    } catch { if (suggestionsSeq.current === my) setSuggestionsPayload(null); }
  }, [projectId, initial]);
  useEffect(() => { if (snapSha) void loadSuggestions(); }, [snapSha, loadSuggestions]);
  const dismissalsSeq = useRef(0);
  useEffect(() => {
    dismissalsSeq.current++;
    setCheckDismissals({ exists: false, damaged: false, error: null, dismissals: [] });
    return () => { dismissalsSeq.current++; };
  }, [projectId, initial]);
  const loadCheckDismissals = useCallback(async () => {
    if (initial) return;
    const my = ++dismissalsSeq.current;
    try {
      const r = await call(`${api(projectId)}/checks/dismissals`);
      if (dismissalsSeq.current !== my) return;
      if (r.status === 200 && r.body && typeof r.body === "object" && Array.isArray(r.body.dismissals)) {
        setCheckDismissals({
          exists: Boolean(r.body.exists),
          damaged: Boolean(r.body.damaged),
          error: typeof r.body.error === "string" ? r.body.error : null,
          dismissals: r.body.dismissals as SbCheckDismissal[],
        });
      }
    } catch { /* keep prior state */ }
  }, [projectId, initial]);
  useEffect(() => { if (snapSha) void loadCheckDismissals(); }, [snapSha, loadCheckDismissals]);
  // Explicit only: "I've seen up to sha X". Loading Home never marks anything seen.
  const markSeen = useCallback(async () => {
    if (!snapSha) return;
    setSeenBusy(true); setSeenError(null);
    try {
      const r = await call(`${api(projectId)}/changes/seen`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sha: snapSha }) });
      if (r.status !== 200) setSeenError(String(r.body?.error ?? `Could not save (HTTP ${r.status})`));
      else await loadChanges();
    } catch (e) { setSeenError(e instanceof Error ? e.message : String(e)); }
    finally { setSeenBusy(false); }
  }, [projectId, snapSha, loadChanges]);
  const textChanges = useMemo<TextChanges>(() => buildTextChanges(changes), [changes]);
  const idx = useMemo(() => indexEntities(snap?.entities ?? []), [snap]);
  const storyMap = useMemo<StoryMapData | null>(
    () => (finalMock && snap ? buildStoryMap(snap, idx, changes, textChanges) : null),
    [finalMock, snap, idx, changes, textChanges],
  );
  useEffect(() => {
    if (!storyMap || !storyMap.startId) {
      setPlayPath([]);
      setFlagsHistory([[]]);
      setFollowKey(null);
      return;
    }
    const validIds = new Set(storyMap.nodes.map(n => n.id));
    setPlayPath(prev => {
      if (prev.length > 0 && prev.every(id => validIds.has(id))) return prev;
      setFlagsHistory([[]]);
      return [storyMap.startId!];
    });
    setFollowKey(prev => (prev && storyMap.cast.some(c => c.key === prev) ? prev : null));
  }, [storyMap]);
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  // Before editing from another copy (game copy or older review copy), load the active review copy and show it so the
  // owner always edits the rows on screen. If no review copy exists yet, the first edit creates it as before.
  const beforeAuthor = useCallback(async (targetBranch: string | null): Promise<AuthorBeforeResult> => {
    if (initial || !targetBranch) return { proceed: true };
    const curRef = snapObjRef.current?.ref ?? selectedRefRef.current ?? defaultRefRef.current;
    if (curRef === targetBranch) return { proceed: true };
    const myProject = curProjectRef.current;
    const my = ++seq.current;
    try {
      const r = await call(snapshotUrl(myProject, targetBranch, defaultRefRef.current));
      if (seq.current !== my || curProjectRef.current !== myProject) return { proceed: false };
      const next = interpretLoad(r.status, r.body);
      if (next.kind !== "ok") {
        return { proceed: false, error: next.kind === "error" ? next.message : "Could not load your review copy before editing." };
      }
      setSelectedRefWithoutLoad(targetBranch);
      setState(next);
      setMockChatNote(null);
      setNotice("Switched to your review copy. Review these rows, then try your edit again. Your text is still here.");
      return { proceed: false, switched: true };
    } catch (e) {
      if (seq.current !== my || curProjectRef.current !== myProject) return { proceed: false };
      return { proceed: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [initial, setSelectedRefWithoutLoad]);
  // After an author or undo commit succeeds, reload the snapshot from the review branch inline (without flashing loading or
  // losing scroll position / open arc). Switches selectedRef to that branch cleanly if the user was viewing the game copy.
  const syncAfterAuthor = useCallback(async (branch: string) => {
    if (initial) return { ok: true, switched: false };
    const curRefBefore = snapObjRef.current?.ref ?? selectedRefRef.current ?? defaultRefRef.current;
    const switched = curRefBefore !== branch;
    const myProject = curProjectRef.current;
    const my = ++seq.current;
    syncedBranchRef.current = branch;
    try {
      const r = await call(snapshotUrl(myProject, branch, defaultRefRef.current));
      if (seq.current !== my || curProjectRef.current !== myProject) return { ok: true, switched: false };
      const next = interpretLoad(r.status, r.body);
      if (next.kind !== "ok") {
        return { ok: false, error: next.kind === "error" ? next.message : "Could not load the updated snapshot." };
      }
      setSelectedRefWithoutLoad(branch);
      setState(next);
      if (!switched) {
        setNotice((n) => (n && n.startsWith("Switched to your review copy") ? null : n));
      }
      return { ok: true, switched };
    } catch (e) {
      if (seq.current !== my || curProjectRef.current !== myProject) return { ok: true, switched: false };
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [initial, setSelectedRefWithoutLoad]);
  const marks = useMarks(projectId, idx, {
    onAuthorCommitted: syncAfterAuthor,
    onBeforeAuthor: beforeAuthor,
    onRefreshSnapshot: () => refreshRef.current(),
    refreshBusy: busy,
  }); // V6 owner marks
  // Silently refresh snapshot metadata when a review branch first appears (so it shows in the ref selector)
  // or when edits are applied while previewing that review branch.
  useEffect(() => {
    if (initial || !snap || marks.authorBusy || marks.authorStale) return;
    const branch = marks.state.branch;
    const applySha = marks.lastApply?.committed ?? null;
    const applyBranch = marks.lastApply?.branch ?? branch;
    const needsBranchList = Boolean(branch && branch !== syncedBranchRef.current && !availableRefs.includes(branch));
    const needsApplyReload = Boolean(applySha && applySha !== syncedApplyShaRef.current && applyBranch && snap.ref === applyBranch);
    if (!needsBranchList && !needsApplyReload) return;
    if (needsBranchList) syncedBranchRef.current = branch;
    if (needsApplyReload) syncedApplyShaRef.current = applySha;
    const my = ++seq.current;
    call(snapshotUrl(projectId, selectedRef, defaultRef))
      .then((r) => {
        if (seq.current !== my) return;
        const next = interpretLoad(r.status, r.body);
        if (next.kind === "ok") setState(next);
      })
      .catch(() => { /* silent background sync */ });
  }, [initial, projectId, snap, marks.authorBusy, marks.authorStale, marks.state.branch, marks.lastApply?.committed, marks.lastApply?.branch, availableRefs, selectedRef, defaultRef]);
  const allItems = useMemo(() => (snap ? buildListItems(snap, (e) => marks.stateOf(e).kind) : []), [snap, marks.stateOf]);
  const { active: items, dismissed: dismissedItems } = useMemo(
    () => partitionDismissedItems(allItems, checkDismissals.dismissals),
    [allItems, checkDismissals.dismissals],
  );
  const problems = useMemo(() => problemCount(items), [items]);
  const projectLanes = useMemo<LaneOption[]>(() => {
    const team = getTeams().find((t) => t.id.toLowerCase() === projectId.toLowerCase());
    return (team?.lanes ?? [])
      .filter((l) => String(l.state ?? "").toLowerCase() !== "removed" && !(l as { removedAt?: unknown }).removedAt)
      .map((l) => ({ id: l.id, name: l.name || l.id, code: l.code ?? null }));
  }, [projectId, teamsRev]);
  const dismissCheckFinding = useCallback(async (dismissId: string, reason: string, undo = false): Promise<ActionResult> => {
    const my = ++dismissalsSeq.current;
    try {
      const r = await call(`${api(projectId)}/checks/dismiss`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: dismissId, reason, ...(undo ? { undo: true } : {}) }),
      });
      const ok = r.status === 200 && Array.isArray(r.body?.dismissals);
      if (dismissalsSeq.current !== my) {
        return ok ? { ok: true } : { ok: false, error: String(r.body?.error ?? `HTTP ${r.status}`) };
      }
      if (ok) {
        setCheckDismissals({ exists: true, damaged: false, error: null, dismissals: r.body.dismissals as SbCheckDismissal[] });
        return { ok: true };
      }
      if (r.body?.code === "damaged" && r.body?.error) {
        setCheckDismissals((prev) => ({ ...prev, exists: true, damaged: true, error: String(r.body.error) }));
      }
      return { ok: false, error: String(r.body?.error ?? `HTTP ${r.status}`) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [projectId]);
  const undoDismissCheckFinding = useCallback((dismissId: string) => dismissCheckFinding(dismissId, "", true), [dismissCheckFinding]);
  const resetDamagedCheckDismissals = useCallback(async (): Promise<ActionResult> => {
    const my = ++dismissalsSeq.current;
    try {
      const r = await call(`${api(projectId)}/checks/reset-damaged`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const ok = r.status === 200 && Array.isArray(r.body?.dismissals);
      if (dismissalsSeq.current !== my) {
        return ok ? { ok: true, backupName: typeof r.body?.backupName === "string" ? r.body.backupName : undefined } : { ok: false, error: String(r.body?.error ?? `HTTP ${r.status}`) };
      }
      if (ok) {
        setCheckDismissals({ exists: true, damaged: false, error: null, dismissals: r.body.dismissals as SbCheckDismissal[] });
        return { ok: true, backupName: typeof r.body?.backupName === "string" ? r.body.backupName : undefined };
      }
      return { ok: false, error: String(r.body?.error ?? `HTTP ${r.status}`) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [projectId]);
  const sendCheckFindingToLane = useCallback(async (dismissId: string, laneId: string): Promise<ActionResult> => {
    try {
      const r = await call(`${api(projectId)}/checks/send-to-lane`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: dismissId, laneId, ...(snap?.ref ? { ref: snap.ref } : {}) }),
      });
      if (r.status === 200 && r.body?.ok) {
        return { ok: true, reused: Boolean(r.body.reused) };
      }
      return { ok: false, error: String(r.body?.error ?? `HTTP ${r.status}`) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [projectId, snap?.ref]);
  const pick = useCallback((t: Tab) => (s: string) => pushNav({ tab: t, sel: { [t]: s } }), [pushNav]);
  const changeQuestMode = useCallback((m: QuestMode) => pushNav({ tab: "quests", questMode: m }), [pushNav]);
  const isSameCardTarget = useCallback((e: SbEntity) => {
    const nav = entityNavTarget(e);
    if (!nav) return false;
    const patch = nav.tab === "review"
      ? { tab: "review" as Tab }
      : { tab: nav.tab, ...(nav.sel ? { sel: { [nav.tab]: nav.sel } } : {}) };
    const cur: SbNavState = inStation ? { ...navRef.current, view: navRef.current.view ?? "map" } : navRef.current;
    const next = nextSbNav(cur, { ...patch, ...(inStation ? { view: "tabs" } : {}) });
    return isSameSbNav(cur, next);
  }, [inStation]);
  const goToRef = useRef<(e: SbEntity, replace?: boolean, fromCard?: boolean) => void>(() => {});
  const card = useCard(idx, (e, replace, fromCard) => goToRef.current(e, replace, fromCard), isSameCardTarget);
  const reviewRows = useMemo(() => (snap ? buildReviewRows(snap.entities, idx, allItems) : []), [snap, idx, allItems]);
  const suggestionsSummary = useMemo(
    () => matchSuggestions(suggestionsPayload, reviewRows, idx, marks.lines, marks.stateOf),
    [suggestionsPayload, reviewRows, idx, marks.lines, marks.stateOf],
  );
  const liveProgress = useMemo(() => applyLiveMarks(snap?.progress, marks.state.marks), [snap, marks.state.marks]); // V12 progress with live V6 marks
  const rowEntity = useCallback((r: { kind: string; entityId: string }) => idx.get(r.kind, r.entityId), [idx]);
  const adoptSuggestion = useCallback(async (row: { kind: string; entityId: string }, matched: MatchedSuggestion) => {
    const mk = buildAdoptMark(rowEntity(row), marks.lines, matched.suggestion);
    if (!mk) return false;
    return marks.mark([mk]);
  }, [rowEntity, marks]);
  const adoptSuggestionGroup = useCallback(async (groupItems: FlaggedCardItem[]) => {
    const { batch, notice: adoptNotice } = prepareAdoptGroup(
      groupItems.map(({ row, matched }) => ({ entity: rowEntity(row), suggestion: matched.suggestion })),
      marks.lines,
    );
    if (!batch.length) {
      setNotice(adoptNotice);
      return false;
    }
    return marks.mark(batch);
  }, [rowEntity, marks]);
  const dismissSuggestion = useCallback(async (matched: MatchedSuggestion, undo = false) => {
    try {
      const r = await call(`${api(projectId)}/suggestions/dismiss`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: matched.key, ...(undo ? { undo: true } : {}) }),
      });
      if (r.status === 200 && Array.isArray(r.body?.dismissed)) {
        setSuggestionsPayload((prev) => (prev ? { ...prev, dismissed: r.body.dismissed } : prev));
        return true;
      }
      if (r.body?.error) setNotice(String(r.body.error));
      return false;
    } catch (e) {
      setNotice(`${undo ? "Undo dismiss" : "Dismiss"} failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }, [projectId]);
  const undoDismissSuggestion = useCallback((matched: MatchedSuggestion) => dismissSuggestion(matched, true), [dismissSuggestion]);
  const mineTest = useCallback((r: { kind: string; entityId: string }) => r.kind === "line" && marks.stateOf(rowEntity(r)).kind !== "none", [marks, rowEntity]);
  const rowStatusBucket = useCallback((r: { kind: string; entityId: string; status: string | null }): ProgressTextBucket | null => {
    if (r.kind !== "line") return null;
    const e = rowEntity(r);
    return liveLineBucket(marks.stateOf(e).kind, r.status, e?.production);
  }, [marks, rowEntity]);
  const openProgressArea = useCallback((area: ProgressAreaId, status?: ProgressTextBucket | null) => {
    setPreset({ area, status: status ?? null, n: Date.now() });
    pushNav({ tab: "review" });
  }, [pushNav]);
  const openProgressEntity = useCallback((ek: string, label: string, status?: ProgressTextBucket | null) => {
    setPreset({ entityKey: ek, entityLabel: label, status: status ?? null, n: Date.now() });
    pushNav({ tab: "review" });
  }, [pushNav]);

  const refresh = async () => {
    skipLoadRef.current = null;
    const my = ++seq.current;
    const myRefresh = ++refreshSeq.current;
    const myProject = curProjectRef.current;
    probeBackoffs.delete(myProject);
    const targetRef = selectedRef ?? (marks.authorStale && marks.lastAuthor?.branch ? marks.lastAuthor.branch : null);
    setBusy(true);
    setNotice(null);
    setMockChatNote(null); // it shows in place of the notice, so an older one would hide this refresh's result
    try {
      const refreshUrl = targetRef
        ? `${api(myProject)}/refresh?ref=${encodeURIComponent(targetRef)}`
        : `${api(myProject)}/refresh`;
      const r = await call(refreshUrl, { method: "POST" });
      if (seq.current !== my || curProjectRef.current !== myProject) return;
      const out = interpretRefresh(r.status, r.body);
      if (out.error) setNotice(out.error);
      else {
        if (out.snap) {
          if (targetRef) setSelectedRefWithoutLoad(targetRef);
          setState({ kind: "ok", snap: out.snap });
          marks.clearAuthorStale?.();
          void marks.retrySession?.();
        } else {
          const g = await call(snapshotUrl(myProject, targetRef, defaultRef));
          if (seq.current !== my || curProjectRef.current !== myProject) return;
          const next = interpretLoad(g.status, g.body);
          setState(next);
          if (next.kind === "ok") {
            if (targetRef) setSelectedRefWithoutLoad(targetRef);
            marks.clearAuthorStale?.();
            void marks.retrySession?.();
          }
        }
        setNotice(out.notice);
        setChecked(out.status);
        void loadSuggestions();
      }
    } catch (e) {
      if (seq.current === my && curProjectRef.current === myProject) setNotice(`Refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (refreshSeq.current === myRefresh && curProjectRef.current === myProject) setBusy(false);
    }
  };
  refreshRef.current = refresh;

  // Open a line/contract's Review queue row directly (V3 "→ line", V5 "Review row →", V4 sheet "→ Review").
  const openReviewRow = useCallback((e: SbEntity) => {
    card.quiet();
    card.hide();
    setTextFocus({ id: entityKey(e.kind, e.id), n: Date.now() });
    pushNav({ tab: "review" }, { skipScroll: true });
  }, [card, pushNav]);

  // Entity chip / popover / finding -> its sheet in the right tab (or Review row for lines).
  const goTo = useCallback((e: SbEntity, replaceCurrent = false, fromCard = false) => {
    card.quiet();
    card.hide();
    const nav = entityNavTarget(e);
    if (nav) {
      if (nav.tab === "review") {
        setTextFocus({ id: entityKey(e.kind, e.id), n: Date.now() });
        pushNav({ tab: "review" }, { skipScroll: true, replaceCurrent });
        return;
      }
      pushNav({ tab: nav.tab, ...(nav.sel ? { sel: { [nav.tab]: nav.sel } } : {}) }, { skipScroll: Boolean(nav.jump), replaceCurrent });
      if (nav.jump) setJump({ key: nav.jump, focus: !fromCard });
      return;
    }
    const el = [...document.querySelectorAll("[data-sb-chip]")].find((n) => n.getAttribute("data-sb-chip") === `${e.kind}\u0000${e.id}`);
    if (el) card.show(e, el);
  }, [card, pushNav]);
  goToRef.current = goTo;

  const clearTextPreset = useCallback(() => setPreset(null), []);
  const onSignal = useCallback((signal: string) => {
    const nav = signalCard(signal, items, null).target;
    if (nav.tab === "review") {
      setPreset({ only: "unreviewed", n: Date.now() });
      pushNav({ tab: "review" });
      return;
    }
    setActiveProblems(new Set());
    pushNav({ tab: "problems", scope: nav.scope ?? "problems", checks: nav.checks ? [...nav.checks] : null });
  }, [items, pushNav]);

  const renderChip: ChipRenderer = useCallback((e, label) => <Chip e={e} card={card} onGo={goTo} label={label} />, [card, goTo]);

  useEffect(() => {
    if (vaultConfigured) setGuideOpen(false);
  }, [vaultConfigured]);
  useEffect(() => {
    if (!snap || (!initial && vaultCheckedFor !== projectId) || guideCheckedFor.current === projectId) return;
    guideCheckedFor.current = projectId;
    if (!finalMock && !vaultConfigured && shouldAutoOpenGuide(projectId)) setGuideOpen(true);
  }, [snap, initial, vaultCheckedFor, vaultConfigured, projectId, finalMock]);
  const closeGuide = useCallback(() => {
    setGuideOpen(false);
    setGuideDismissed(projectId);
  }, [projectId]);
  const [guideFlash, setGuideFlash] = useState<{ testId: string; fallback?: string; highlight?: boolean; n: number } | null>(null);
  const onGuideShowMe = useCallback((step: GuideStep) => {
    const t = step.target;
    const patch = {
      tab: t.tab,
      ...(t.findingScope ? { scope: t.findingScope, checks: null } : {}),
      ...(t.questMode ? { questMode: t.questMode } : {}),
    };
    const cur: SbNavState = inStation ? { ...navRef.current, view: navRef.current.view ?? "map" } : navRef.current;
    const next = nextSbNav(cur, { ...patch, ...(inStation ? { view: "tabs" } : {}) });
    const run = (replaceCurrent: boolean) => {
      if (finalMock) setMockView("tabs");
      if (t.tab === "review") setPreset({ only: t.presetOnly ?? null, n: Date.now() });
      if (t.findingScope) setActiveProblems(new Set());
      pushNav(patch, { skipScroll: Boolean(t.scrollTestId), replaceCurrent });
      closeGuide();
      if (t.scrollTestId) setGuideFlash({ testId: t.scrollTestId, fallback: t.fallbackScrollTestId, highlight: t.highlight, n: Date.now() });
    };
    if (isSameSbNav(cur, next)) run(false);
    else navigateFromPhoneLayers(run);
  }, [closeGuide, pushNav, finalMock, inStation]);

  useEffect(() => {
    if (!guideFlash) return;
    const { testId, fallback, highlight } = guideFlash;
    setGuideFlash(null);
    const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
      ?? (fallback ? document.querySelector<HTMLElement>(`[data-testid="${fallback}"]`) : null);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    if (highlight) {
      el.classList.remove("sb-flash");
      void el.offsetWidth;
      el.classList.add("sb-flash");
      setTimeout(() => el.classList.remove("sb-flash"), 1800);
    }
  }, [guideFlash, tab]);

  // Esc = Back (UX R19 M3). Capture phase + preventDefault so App's Esc → Squads Home handler skips it; an open card takes Esc first.
  const cardOpen = card.node != null;
  // New-look station: Esc closes the Views menu, then goes from the tabs to the story map. While either is left to do, the root and the
  // toolbar (portaled outside it) carry data-owns-escape, so the station strip's own Esc leaves the key to us; after that it closes the station.
  const ownsEscape = inStation && (viewsOpen || mockView === "tabs");
  const viewsBtnRef = useRef<HTMLButtonElement>(null);
  usePhoneBackLayer(viewsOpen, () => {
    setViewsOpen(false);
    viewsBtnRef.current?.focus();
  });
  useEffect(() => {
    // The strip goes by where focus is, and a picked menu item, Back, or a disabled Refresh button drops focus to the page.
    if (ownsEscape && (!document.activeElement || document.activeElement === document.body)) rootRef.current?.focus({ preventScroll: true });
  }, [ownsEscape, viewsOpen, navView, navReady, busy]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || cardOpen) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest(".sb-finding-inline"))) return;
      if (document.querySelector(".modal-back, [role='dialog']")) return;
      if (inStation) {
        if (!ownsEscape || !t?.closest("[data-owns-escape='storybook']")) return; // the station strip closes the station
        e.preventDefault();
        if (viewsOpen) { setViewsOpen(false); viewsBtnRef.current?.focus(); }
        else pushNav({ view: "map" });
        return;
      }
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cardOpen, onClose, inStation, ownsEscape, viewsOpen, pushNav]);

  // Finding → quest step: scroll to the step's chip, focus it (which opens its card) and flash it (UX R18 m9).
  useEffect(() => {
    if (!jump || tab !== "quests") return;
    const el = [...document.querySelectorAll<HTMLElement>(".sb-step [data-sb-chip], .sb-arc-step [data-sb-chip]")].find((n) => n.getAttribute("data-sb-chip") === jump.key);
    setJump(null);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    if (jump.focus) el.focus({ preventScroll: true });
    el.classList.add("sb-flash");
    setTimeout(() => el.classList.remove("sb-flash"), 1800);
  }, [jump, tab, sel.quests]);

  const backLabel = sheetBackLabel({ tab, fromTab: navView.fromTab, fromSel: navView.fromSel, fromView: navView.fromView, depth: navView.depth }, (t, id) => {
    const kinds = t === "world" ? ["location"] : t === "cast" ? ["character", "enemy", "trader"] : ["item"];
    for (const k of kinds) { const e = idx.get(k, id); if (e?.display) return e.display; }
    return null;
  });

  // Only a project without a Storybook needs its file list, to say why there is none.
  const [projectFiles, setProjectFiles] = useState<string[] | null>(null);
  const needFiles = finalMock && state.kind === "none";
  useEffect(() => {
    setProjectFiles(null);
    if (!needFiles) return;
    const abort = new AbortController();
    void (async () => {
      const { cwd } = await vsListProjectMedia(projectId, abort.signal);
      const res = await fetch(`/__vibesquad/files?cwd=${encodeURIComponent(cwd)}`, { signal: abort.signal });
      const body = res.ok ? await res.json() : null;
      if (!abort.signal.aborted && Array.isArray(body?.files) && !body.truncated) setProjectFiles(body.files);
    })().catch(() => { /* the general reason stays */ });
    return () => abort.abort();
  }, [needFiles, projectId]);
  const noStory = noStorybookReason(projectId, projectFiles);
  const draftToOverlord = useCallback((text: string) => {
    const targetId = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;
    if (!targetId) {
      setMockChatNote("Open Overlord chat to add this draft. Nothing was sent.");
      return;
    }
    void import("./prefillOverlordChat")
      .then((m) => {
        m.prefillOverlordChat(targetId, text);
        setMockChatNote("Added to the Overlord chat draft. Nothing was sent.");
      })
      .catch(() => {
        setMockChatNote("Could not open the Overlord chat draft. Nothing was sent.");
      });
  }, []);

  const mockSummaryText = useMemo(() => {
    if (!storyMap || !snap) return "";
    if (storyMap.mode === "empty") return `${snap.entities.length} items · ${snapRef ? `${snapRef} @ ` : ""}${shortSha(snap.sha)}`;
    const unit = storyMap.mode === "scenes" ? "scene" : "quest";
    const parts = [`${storyMap.nodes.length} ${unit}${storyMap.nodes.length === 1 ? "" : "s"}`];
    if (storyMap.endingCount > 0) parts.push(`${storyMap.endingCount} ending${storyMap.endingCount === 1 ? "" : "s"}`);
    parts.push(`${storyMap.breaks.length} break${storyMap.breaks.length === 1 ? "" : "s"}`);
    return parts.join(", ");
  }, [storyMap, snap, snapRef]);
  const questBreaks = useMemo(
    () => (snap ? findingBreaks(snap, idx, new Map(), (k) => (k.startsWith("quest_step\u0000") ? k.slice("quest_step\u0000".length) : null)).breaks : []),
    [snap, idx],
  );
  const sendBreakToLane = useCallback((b: BreakLike) => {
    draftToOverlord(`Fix Storybook break: ${b.title}\n${b.desc}\n${b.raw ? `Checker message: ${b.raw}\n` : ""}Project: ${name}\n`);
  }, [draftToOverlord, name]);

  const activeTabContent = snap && (
    <>
      {snap.warnings.length > 0 && <details className="sb-warn"><summary>{snap.warnings.length} adapter warning{snap.warnings.length === 1 ? "" : "s"}</summary><ul>{snap.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details>}
      <nav className={`sb-tabs${tab === "review" && reviewChromeFolded ? " sb-tabs-folded" : ""}`} role="tablist" aria-label="Storybook views">
        {TABS.filter((t) => t.built).map(({ id: t, label }) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className="sb-tab" data-testid={`sb-tab-${t}`} onClick={() => pushNav({ tab: t }, { restoreTabScroll: true })}>
            {label}{t === "problems" && <span className="sb-count" data-testid="sb-problem-count" title="Broken references and story issues only; text is under Review, writing gaps under Coverage, drift under Other checks">{problems}</span>}
          </button>
        ))}
      </nav>
      <main className="sb-body">
        {backLabel && (
          <div className="sb-sheet-crumb" data-testid="sb-sheet-crumb">
            <button type="button" className="sb-crumb-btn" data-testid="sb-sheet-back" onClick={goBackFromSheet}>{backLabel}</button>
          </div>
        )}
        {tab === "home" && <StorybookHome snap={snap} items={items} onTab={(t) => pushNav({ tab: t as Tab }, { restoreTabScroll: true })} onFindings={(sc) => { if (sc === "text") { setPreset({ only: "unreviewed", n: Date.now() }); pushNav({ tab: "review" }); } else { setActiveProblems(new Set()); pushNav({ tab: "problems", scope: sc, checks: null }); } }} onSignal={onSignal} changes={changes} onChanges={() => { setPreset({ only: "changed", n: Date.now() }); pushNav({ tab: "review" }); }} onMarkSeen={() => void markSeen()} seenBusy={seenBusy} seenError={seenError} hasReviewSession={marks.state.exists || Boolean(marks.lastCommit)} onContracts={() => { setPreset({ only: "contracts", n: Date.now() }); pushNav({ tab: "review" }); }} renderChip={renderChip} progress={liveProgress} onProgressArea={openProgressArea} onOpenGuide={() => setGuideOpen(true)} suggestions={suggestionsSummary} onFlagged={() => { setPreset({ only: "flagged", n: Date.now() }); pushNav({ tab: "review" }); }} />}
        {tab === "review" && <StorybookText rows={reviewRows} idx={idx} changes={textChanges} preset={preset} onPresetConsumed={clearTextPreset} focus={textFocus} onFocusConsumed={clearTextFocus} renderChip={renderChip}
          progress={liveProgress} rowStatusBucket={rowStatusBucket}
          onFocusChromeFoldChange={setReviewChromeFolded}
          suggestions={suggestionsSummary} onAdoptSuggestion={adoptSuggestion} onAdoptSuggestionGroup={adoptSuggestionGroup} onDismissSuggestion={dismissSuggestion} onUndoDismissSuggestion={undoDismissSuggestion} adoptDisabled={marks.busy || hasSessionError(marks.error, marks.state)}
          header={<MarksBar m={marks} onMarkSeen={() => void markSeen()} seenBusy={seenBusy} canMarkSeen={canMarkChangesSeen(changes)} focusFolded={reviewChromeFolded} />} mineTest={mineTest} renderActions={(r) => <MarkButtons e={rowEntity(r)} m={marks} />}
          renderGroupExtra={(g) => <MarkBatch entities={g.rows.map(rowEntity).filter((x): x is SbEntity => Boolean(x))} label={g.label} m={marks} />} />}
        {tab === "quests" && <QuestsTab snap={snap} idx={idx} card={card} sel={sel.quests} setSel={pick("quests")} onGo={goTo} openLine={openReviewRow} renderChip={renderChip} marks={marks} mode={questMode} setMode={changeQuestMode} onMarkSeen={() => void markSeen()} seenBusy={seenBusy} canMarkSeen={canMarkChangesSeen(changes)} breaks={questBreaks} onSendToLane={sendBreakToLane} />}
        {tab === "world" && <Locations idx={idx} findings={snap.findings} sel={sel.world} setSel={pick("world")} renderChip={renderChip} onReview={openReviewRow} marks={marks} progress={liveProgress} onProgressEntity={openProgressEntity} />}
        {tab === "cast" && <Characters idx={idx} findings={snap.findings} sel={sel.cast} setSel={pick("cast")} renderChip={renderChip} onReview={openReviewRow} marks={marks} progress={liveProgress} onProgressEntity={openProgressEntity} />}
        {tab === "items" && <StorybookItems idx={idx} findings={snap.findings} sel={sel.items} setSel={pick("items")} renderChip={renderChip} onReview={openReviewRow} marks={marks} progress={liveProgress} onProgressEntity={openProgressEntity} />}
        {tab === "problems" && <Findings items={items} dismissedItems={dismissedItems} dismissalsDamaged={checkDismissals.damaged ? checkDismissals.error : null} onDismiss={(id, reason) => dismissCheckFinding(id, reason, false)} onUndoDismiss={undoDismissCheckFinding} onResetDamaged={resetDamagedCheckDismissals} lanes={projectLanes} onSendToLane={sendCheckFindingToLane} idx={idx} card={card} active={activeProblems} setActive={setActiveProblems} scope={scope} setScope={(s) => pushNav({ tab: "problems", scope: s, checks: null })} scopes={["problems", "story", "coverage", "other", "toolong", "dev"]} goTo={goTo} checks={checks} clearChecks={() => { const cur = navRef.current; pushNav({ tab: "problems", scope: effectiveScope(cur.scope, null), checks: null }); }} />}
        {tab === "glossary" && <StorybookGlossary snap={snap} idx={idx} onGo={goTo} onReview={openReviewRow} />}
      </main>
    </>
  );

  if (finalMock) {
    const curFlags = flagsHistory[flagsHistory.length - 1] ?? [];
    const currentNode = storyMap && playPath.length > 0 ? (storyMap.nodes.find(n => n.id === playPath[playPath.length - 1]) ?? null) : null;
    const handleSelectNode = (id: string) => {
      if (!storyMap?.startId) return;
      if (storyMap.mode === "quests") {
        const upTo = storyMap.order.slice(0, storyMap.order.indexOf(id) + 1);
        setPlayPath(upTo);
        setFlagsHistory(upTo.map(() => []));
        return;
      }
      const at = playPath.lastIndexOf(id); // already played: step back to it and keep the owner's own choices
      if (at >= 0) {
        setPlayPath(playPath.slice(0, at + 1));
        setFlagsHistory(flagsHistory.slice(0, at + 1));
        return;
      }
      const choices = new Map(storyMap.nodes.map(n => [n.id, n.choices]));
      const route = routeTo(storyMap.startId, id, n => choices.get(n) ?? []);
      setPlayPath(route?.path ?? [id]);
      setFlagsHistory(route?.flags ?? [[]]);
    };
    const handleRestart = () => {
      if (storyMap?.startId) {
        setPlayPath([storyMap.startId]);
        setFlagsHistory([[]]);
      }
    };
    const handleBackStep = () => {
      if (playPath.length > 1) {
        setPlayPath(prev => prev.slice(0, -1));
        setFlagsHistory(prev => (prev.length > 1 ? prev.slice(0, -1) : [[]]));
      }
    };
    const handleChoose = (c: StoryMapChoice) => {
      const nextFlags = c.sets && !curFlags.includes(c.sets) ? [...curFlags, c.sets] : curFlags;
      setPlayPath(prev => [...prev, c.to]);
      setFlagsHistory(prev => [...prev, nextFlags]);
    };
    const handleRiff = (node: StoryMapNode | null) => {
      const sceneLabel = node ? `${node.title}${node.subtitle ? ` (${node.subtitle})` : ""}` : name;
      draftToOverlord(`Riff on Storybook scene: ${sceneLabel}\nProject: ${name}\n`);
    };
    const handleFixBreak = (b: StoryMapBreak) => {
      draftToOverlord(`Fix Storybook break: ${b.title}\n${b.desc}\n${b.raw ? `Checker message: ${b.raw}\n` : ""}Project: ${name}\n`);
    };
    const showMap = () => {
      if (inStation) pushNav({ view: "map" });
      else setMockView("map");
    };
    const openClassicTab = (t: Tab) => {
      const cur: SbNavState = inStation ? { ...navRef.current, view: navRef.current.view ?? "map" } : navRef.current;
      const next = nextSbNav(cur, { tab: t, ...(inStation ? { view: "tabs" } : {}) });
      if (isSameSbNav(cur, next)) {
        setViewsOpen(false);
        setMockView("tabs");
        return;
      }
      navigateFromPhoneLayers((replace) => {
        setViewsOpen(false);
        setMockView("tabs");
        pushNav({ tab: t }, { restoreTabScroll: true, replaceCurrent: replace });
      });
    };
    const openReviewFromMap = (e: SbEntity) => {
      setMockView("tabs");
      openReviewRow(e);
    };

    const subbar = (
      <div className="sb-mock-subbar" data-owns-escape={ownsEscape ? "storybook" : undefined}>
        <div className="sb-mock-subbar-left">
          {!inMockFrame && (
            <button type="button" className="mock-t sb-mock-standalone-only" data-testid="sb-back" onClick={() => onClose()}>← Back</button>
          )}
          {vaultConfigured && (
            <button type="button" className="sb-vault-back-pill" data-testid="sb-vault-back" onClick={() => setShowBrowse(false)}>← Vault</button>
          )}
          {mockView === "map" ? (
            <>
              <button type="button" className="mock-t" data-testid="sb-mock-restart" disabled={!storyMap?.startId || (playPath.length === 1 && playPath[0] === storyMap.startId)} onClick={handleRestart}>Play from the start</button>
              <button type="button" className="mock-t" data-testid="sb-mock-back-step" disabled={playPath.length <= 1} onClick={handleBackStep}>Back a step</button>
              <button type="button" className="mock-t" data-testid="sb-mock-riff" disabled={!snap} onClick={() => handleRiff(currentNode)}>Riff on this scene</button>
            </>
          ) : (
            <button type="button" className="mock-t" data-testid="sb-mock-to-map" onClick={showMap}>← Story map</button>
          )}
          <div className="sb-mock-views-wrap">
            <button ref={viewsBtnRef} type="button" className="mock-t" data-testid="sb-mock-views-btn" aria-expanded={viewsOpen} onClick={() => setViewsOpen(o => !o)}>Views ▾</button>
            {viewsOpen && (
              <div className="sb-mock-views-menu" role="menu" aria-label="Storybook views" data-testid="sb-mock-views-menu">
                <button type="button" role="menuitem" className="mock-t" aria-current={mockView === "map" ? "true" : undefined} onClick={() => {
                  if (!inStation) { setViewsOpen(false); showMap(); return; }
                  const cur: SbNavState = { ...navRef.current, view: navRef.current.view ?? "map" };
                  const next = nextSbNav(cur, { view: "map" });
                  if (isSameSbNav(cur, next)) { setViewsOpen(false); return; }
                  navigateFromPhoneLayers((replace) => {
                    setViewsOpen(false);
                    pushNav({ view: "map" }, { replaceCurrent: replace });
                  });
                }}>Story map</button>
                {TABS.filter(t => t.built).map(({ id: t, label }) => (
                  <button key={t} type="button" role="menuitem" className="mock-t" data-testid={`sb-mock-view-${t}`} aria-current={mockView === "tabs" && tab === t ? "true" : undefined} onClick={() => openClassicTab(t)}>
                    {label}{t === "problems" ? ` (${problems})` : ""}
                  </button>
                ))}
                {snap && <button type="button" role="menuitem" className="mock-t" onClick={() => { setViewsOpen(false); setGuideOpen(true); }}>How to use</button>}
              </div>
            )}
          </div>
          <button type="button" className="mock-t" data-testid="sb-refresh" aria-busy={busy} disabled={busy || state.kind === "loading"} onClick={() => void refresh()}>
            {busy ? "Refreshing…" : "Refresh"}
          </button>
        </div>
        <div className="sb-mock-subbar-right">
          {needsYou > 0 && onNeedsYou && (
            <button type="button" className="mock-t sb-mock-needs" data-testid="sb-needs-you" onClick={onNeedsYou}>{needsYou} need{needsYou === 1 ? "s" : ""} you</button>
          )}
          {showRefSelect && (
            <select
              className="sb-ref-select sb-mock-ref-select"
              data-testid="sb-mock-ref-select"
              aria-label="Storybook branch"
              aria-busy={isLoading || undefined}
              title={refSelectTitle}
              value={activeRefValue}
              onChange={(e) => switchRef(e.target.value)}
            >
              {availableRefs.map((r) => (
                <option key={r} value={r} title={r}>{refDisplayLabel(r, defaultRef)}</option>
              ))}
            </select>
          )}
          {showFullRefCaption && (
            <span className="sb-ref-full sb-mock-ref-full" data-testid="sb-mock-ref-full" title={activeRefValue}>
              {activeRefLabel}
            </span>
          )}
          {snap && isReviewRef && (
            <span
              className="sb-readonly-tag sb-mock-readonly-tag"
              data-testid="sb-readonly-tag"
              title={`Viewing your review copy (${snap.ref}): edits go here, not the game`}
            >
              Your review copy: edits go here, not the game
            </span>
          )}
          {snap && freshness && (
            <span
              className={`sb-freshness sb-mock-freshness${freshness.stale || freshness.unfetched ? " sb-freshness-stale" : ""}${isReviewRef ? " sb-freshness-review" : ""}`}
              data-testid="sb-freshness"
              aria-label={freshness.ariaLabel}
              title={freshness.tooltip}
            >
              {(freshness.stale || freshness.unfetched) && <span aria-hidden="true">⚠ </span>}
              {freshness.badgeText}
            </span>
          )}
          {snap && mockSummaryText && (
            <span className="sb-mock-summary" data-testid="sb-mock-summary" title={freshness?.tooltip ?? (snapRef ? `${snapRef} ${shortSha(snap.sha)}` : shortSha(snap.sha))}>
              {mockSummaryText}
            </span>
          )}
        </div>
      </div>
    );

    if (showVaultLanding) {
      return (
        <section ref={rootRef} className={inMockFrame ? "sb-root sb-mock-win" : "sb-root sb-mock-win mock-win"} data-testid="storybook-view" data-skin-view="final-mock" aria-label={`Storybook: ${name}`}
          data-owns-escape={ownsEscape ? "storybook" : undefined} tabIndex={inStation ? -1 : undefined} style={inStation ? { outline: "none" } : undefined}>
          {!inMockFrame && (
            <header className="mock-ramp sb-mock-ramp">
              <span className="mock-px sb-mock-ramp-title">{name ? `Storybook: ${name}` : "Storybook"}</span>
              <span className="mock-win-btns" aria-hidden="true">
                <i className="mock-win-btn-min" />
                <i className="mock-win-btn-max" />
                <i className="mock-win-btn-close" />
              </span>
            </header>
          )}
          <StorybookVault
            key={projectId}
            projectId={projectId}
            name={name || projectId}
            initialStatus={vaultStatus}
            onStatusChange={setVaultStatus}
            uiState={vaultUi}
            onUiStateChange={setVaultUi}
            onBrowse={() => setShowBrowse(true)}
            onClose={!inMockFrame ? onClose : undefined}
            onAfterMutate={() => setLoadTry((n) => n + 1)}
          />
        </section>
      );
    }

    return (
      <section ref={rootRef} className={inMockFrame ? "sb-root sb-mock-win" : "sb-root sb-mock-win mock-win"} data-testid="storybook-view" data-skin-view="final-mock" aria-label={`Storybook: ${name}`}
        data-owns-escape={ownsEscape ? "storybook" : undefined} tabIndex={inStation ? -1 : undefined} style={inStation ? { outline: "none" } : undefined}>
        {!inMockFrame && (
          <header className="mock-ramp sb-mock-ramp">
            <span className="mock-px sb-mock-ramp-title">{name ? `Storybook: ${name}` : "Storybook"}</span>
            <span className="mock-win-btns" aria-hidden="true">
              <i className="mock-win-btn-min" />
              <i className="mock-win-btn-max" />
              <i className="mock-win-btn-close" />
            </span>
          </header>
        )}

        {inMockFrame ? <StationSubbar>{subbar}</StationSubbar> : subbar}

        {(mockChatNote || notice || checked) && (
          <div className="sb-mock-notice" role="status" data-testid="sb-mock-notice">
            <span>{mockChatNote ?? notice ?? checked}</span>
            <button type="button" className="mock-t" onClick={() => { setMockChatNote(null); setNotice(null); setChecked(null); }}>Dismiss</button>
          </div>
        )}

        {isLoading && <p className="sb-mock-empty" data-testid="sb-loading">{loadingText}</p>}
        {state.kind === "none" && (
          <div className="sb-mock-empty-wrap">
            <p className="sb-mock-empty" data-testid="sb-none">{noStory.why}</p>
            {noStory.ask && <button type="button" className="mock-b2" data-testid="sb-mock-connect" onClick={() => draftToOverlord(noStory.draft(name || projectId))}>{noStory.ask}</button>}
          </div>
        )}
        {state.kind === "error" && (
          <div className="sb-mock-empty-wrap">
            <p className="sb-mock-empty sb-err" role="alert">Couldn’t load Storybook: {state.message}</p>
            <div className="sb-err-actions">
              {selectedRef && (
                <button type="button" className="mock-b2" data-testid="sb-ref-reset" onClick={() => switchRef("")}>
                  Back to {defaultRefLabel}
                </button>
              )}
              <button type="button" className="mock-b2" data-testid="sb-mock-retry" onClick={() => setLoadTry(n => n + 1)}>Try again</button>
            </div>
          </div>
        )}

        {snap && mockView === "map" && storyMap && (
          <FinalMockStorybookMap
            map={storyMap}
            idx={idx}
            lightTheme={lightTheme}
            path={playPath}
            currentFlags={curFlags}
            followKey={followKey}
            setFollowKey={setFollowKey}
            onSelectNode={handleSelectNode}
            onChoose={handleChoose}
            onStepTo={handleSelectNode}
            onRestart={handleRestart}
            onBackStep={handleBackStep}
            onRiff={handleRiff}
            onFixBreak={handleFixBreak}
            onOpenViews={() => setViewsOpen(true)}
            onOpenReview={openReviewFromMap}
            onOpenNotes={() => openClassicTab("problems")}
            renderChip={renderChip}
            marks={marks}
            snapSha={snap.sha}
            projectId={projectId}
          />
        )}

        {snap && mockView === "tabs" && (
          <div ref={tabsScrollRef} className="sb-mock-tabs-scroll">{activeTabContent}</div>
        )}

        <StorybookGuide open={guideOpen} onClose={closeGuide} onShowMe={onGuideShowMe} />
        {card.node}
      </section>
    );
  }

  if (showVaultLanding) {
    return (
      <div ref={rootRef} className="sb-root" data-testid="storybook-view">
        <StorybookVault
          key={projectId}
          projectId={projectId}
          name={name || projectId}
          initialStatus={vaultStatus}
          onStatusChange={setVaultStatus}
          uiState={vaultUi}
          onUiStateChange={setVaultUi}
          onBrowse={() => setShowBrowse(true)}
          onClose={onClose}
          onAfterMutate={() => setLoadTry((n) => n + 1)}
        />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="sb-root" data-testid="storybook-view">
      <header className="sb-head">
        <button type="button" className="sb-btn sb-back" data-testid="sb-back" aria-label="Back" onClick={() => onClose()}><span className="sb-back-arrow" aria-hidden="true">←</span><span className="sb-back-text" aria-hidden="true"> Back</span></button>
        {vaultConfigured && (
          <button type="button" className="sb-vault-back-pill" data-testid="sb-vault-back" onClick={() => setShowBrowse(false)}>← Vault</button>
        )}
        <div className="sb-title">
          <span className="sb-eye" aria-hidden="true">◉</span>
          <h2><span className="sb-word">Storybook </span><span className="sb-sep" aria-hidden="true">· </span><span className="sb-proj">{name}</span></h2>
        </div>
        <ProjectTabs projectId={projectId} name={name} active="storybook" />
        <div className="sb-head-right">
          {needsYou > 0 && onNeedsYou && (
            <button type="button" className="sb-btn sb-needs" data-testid="sb-needs-you" onClick={onNeedsYou} aria-label={`${needsYou} need${needsYou === 1 ? "s" : ""} you`} title="Leave Storybook and open the top Needs-you item (Ctrl+J)">
              <span className="sb-needs-n">{needsYou}</span>
              <span className="sb-needs-txt"> need{needsYou === 1 ? "s" : ""} you</span>
            </button>
          )}
          {showRefSelect && (
            <select
              className="sb-ref-select"
              data-testid="sb-ref-select"
              aria-label="Storybook branch"
              aria-busy={isLoading || undefined}
              title={refSelectTitle}
              value={activeRefValue}
              onChange={(e) => switchRef(e.target.value)}
            >
              {availableRefs.map((r) => (
                <option key={r} value={r} title={r}>{refDisplayLabel(r, defaultRef)}</option>
              ))}
            </select>
          )}
          {snap && isReviewRef && (
            <span
              className="sb-readonly-tag"
              data-testid="sb-readonly-tag"
              title={`Viewing your review copy (${snap.ref}): edits go here, not the game`}
            >
              Your review copy: edits go here, not the game
            </span>
          )}
          {snap && (
            <span className={`sb-sha sb-mono${isReviewRef ? " sb-sha-review" : ""}`} title={freshness?.tooltip ?? (snapRef ? `${snapRef} @ ${snap.sha}` : shortSha(snap.sha))} data-testid="sb-sha">
              {snapRefLabel ? `${snapRefLabel} @ ${shortSha(snap.sha)}` : shortSha(snap.sha)}
            </span>
          )}
          {snap && freshness && (
            <span
              className={`sb-freshness${freshness.stale || freshness.unfetched ? " sb-freshness-stale" : ""}${isReviewRef ? " sb-freshness-review" : ""}`}
              data-testid="sb-freshness"
              aria-label={freshness.ariaLabel}
              title={freshness.tooltip}
            >
              {(freshness.stale || freshness.unfetched) && <span aria-hidden="true">⚠ </span>}
              {freshness.badgeText}
            </span>
          )}
          {checked && <span className="sb-checked" role="status" data-testid="sb-checked">{checked}</span>}
          {snap && <button type="button" className="sb-btn sb-guide-btn" data-testid="sb-guide-btn" aria-label="How to use Storybook" title="How to use Storybook" onClick={() => setGuideOpen(true)}>?</button>}
          <button type="button" className={`sb-btn sb-refresh${busy ? " sb-busy" : ""}`} data-testid="sb-refresh" aria-label="Refresh" aria-busy={busy} title="Re-snapshot Storybook" onClick={() => void refresh()} disabled={busy || isLoading}><span className="sb-refresh-icon" aria-hidden="true">↻</span><span className="sb-refresh-text" aria-hidden="true">{busy ? "Refreshing…" : "Refresh"}</span></button>
        </div>
      </header>
      {(showRefSelect || (snap && freshness)) && (
        <div className="sb-ref-row" data-testid="sb-ref-row">
          {showRefSelect && (
            <select
              className="sb-ref-select"
              data-testid="sb-ref-select-mobile"
              aria-label="Storybook branch"
              aria-busy={isLoading || undefined}
              title={refSelectTitle}
              value={activeRefValue}
              onChange={(e) => switchRef(e.target.value)}
            >
              {availableRefs.map((r) => (
                <option key={r} value={r} title={r}>{refDisplayLabel(r, defaultRef)}</option>
              ))}
            </select>
          )}
          {showFullRefCaption && (
            <span className="sb-ref-full" data-testid="sb-ref-full-mobile" title={activeRefValue}>
              {activeRefLabel}
            </span>
          )}
          {snap && freshness && (
            <span
              className={`sb-freshness${freshness.stale || freshness.unfetched ? " sb-freshness-stale" : ""}${isReviewRef ? " sb-freshness-review" : ""}`}
              data-testid="sb-freshness-mobile"
              aria-label={freshness.ariaLabel}
              title={freshness.tooltip}
            >
              {(freshness.stale || freshness.unfetched) && <span aria-hidden="true">⚠ </span>}
              {freshness.badgeText}
            </span>
          )}
          {snap && isReviewRef && (
            <span
              className="sb-readonly-tag"
              data-testid="sb-readonly-tag-mobile"
              title={`Viewing your review copy (${snap.ref}): edits go here, not the game`}
            >
              Your review copy: edits go here, not the game
            </span>
          )}
        </div>
      )}
      {checked && <div className="sb-checked sb-checked-row" role="status" data-testid="sb-checked-row">{checked}</div>}
      {notice && <div className="sb-notice" role="status" data-testid="sb-notice">{notice}</div>}
      {isLoading && <p className="sb-empty" data-testid="sb-loading">{loadingText}</p>}
      {state.kind === "none" && <p className="sb-empty" data-testid="sb-none">{NO_STORYBOOK}. Storybook needs a registered adapter for the project’s repo; ask the squad lead to add one.</p>}
      {state.kind === "error" && (
        <div className="sb-err-wrap">
          <p className="sb-empty sb-err" role="alert">Couldn’t load Storybook: {state.message}</p>
          {selectedRef && (
            <button type="button" className="sb-btn" data-testid="sb-ref-reset" onClick={() => switchRef("")}>
              Back to {defaultRefLabel}
            </button>
          )}
        </div>
      )}
      {activeTabContent}
      <StorybookGuide open={guideOpen} onClose={closeGuide} onShowMe={onGuideShowMe} />
      {card.node}
    </div>
  );
}

/** Mounted by App when a project's Storybook is open. */
export function StorybookHost({ needsYou, onNeedsYou, projectName }: { needsYou?: number; onNeedsYou?: () => void; projectName?: (id: string) => string | undefined }) {
  const t = useStorybookTarget();
  if (!t) return null;
  return <StorybookView key={t.projectId} projectId={t.projectId} name={projectName?.(t.projectId) ?? t.name} onClose={() => closeStorybook()} needsYou={needsYou} onNeedsYou={onNeedsYou} />;
}
