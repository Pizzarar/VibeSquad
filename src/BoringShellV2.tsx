import { WorkingSignal, LiveProjectState, StatusUnknownState, useLiveness, useRunnerLink } from "./WorkingSignal";
import { liveProjectState, liveRunning } from "./workingSignalLogic";
import { ShellV2NeedsMore, useCockpitAttention, useDirectionQueue } from "./ShellV2DirectionQueue";
import { openDecideAt } from "./decideLink";
import type { NeedsYouRow } from "./BoringInbox";
// Shell v2 frame (PLAN_DESK_SHELL_V2 U3). A frame over the same data and routes as Classic: it renders a
// transport header beside the workspace (the Promise track column was removed 12-22; its list is Timeline's Coming).
// Flipping it reads and writes one localStorage key.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref, type RefObject } from "react";
import { applyStationStripPop, initialStationSelection, openShellStation, ShellV2StationStrip, type MockBarChrome } from "./ShellV2StationStrip";
import { MockWindowFrame } from "./ShellV2StationFrame";
import { ExposureChip, NoticesChip } from "./ShellV2Notices";
import { activeTabId, getPanes, openAgent, resolveTabKind, subscribePanes } from "./panes";
import { FeatureDetailView } from "./FeatureDetailView";
import { stationTabs } from "./stations/catalog";
import { ShellV2CockpitGrid } from "./ShellV2CockpitGrid";
import { formatIncompleteProposalsNote, formatProposalsErrorNote, resolveSkippedLaneLabels } from "./proposalsWaiting";
import { usePendingPromises } from "./ShellV2PromiseTrack";
import { useShellV2Workspace } from "./shellV2Workspace";
import { ShellV2TryMonitor } from "./ShellV2TryMonitor";
import { KeepBuilding, ShellV2TransportBar } from "./ShellV2TransportBar";
import { usePublishedRailNeeds } from "./shellV2AttentionCounts";
import { ShellV2Decide } from "./ShellV2DecideSheet";
import { AnswerNoticeDock } from "./BoringDecisionDesk";
import {
  applyPlain, cockpitTrack, formatUsd, hasRecordedSpend, holdTargets, onShellStorage, parseSchedulerStatus, PLAIN_EVENT, readShell, revertConfirmText, revertLabel, revertNote,
  revertProjectToClassic, revertState, SCHEDULER_CHANGED_EVENT, SCHEDULER_STATUS_PATH, SHELL_EVENT, spendSummary, writeShell, type HoldRequest, type HoldScope, type HoldTarget, type SchedulerStatus, type SchedulerWork, type ShellMode,
} from "./shellV2Logic";
import { featureName } from "./featureTimelineLogic";
import { applyControllerRevert, refreshTeams, snapshotTeams, TEAMS, useTeams, type FolderDef, type TeamView } from "./teams";
import "./boringShellV2.css";
import "./shellV2Weird.css";
import { useSkin } from "./useSkin";
import "./shellV2MockSkin.css";
import { ChromeStrip, PlainToggle } from "./ShellV2Weird";
import type { OpenSuccessor } from "./handoffDraft";
import { ShellV2ProjectRail } from "./ShellV2ProjectRail";
import { projectRailItems } from "./shellV2ProjectRailLogic";
import { ShellV2ChatDock, ShellV2PageChatSplitter, useChatHost } from "./ShellV2ChatDock";
import { CockpitNeedsContext, usePublishedExtras } from "./shellV2CockpitNeeds";
import { ShellV2RightStack } from "./ShellV2RightStack";
import { CrunchToggle } from "./CrunchToggle";

const subscribeShell = (notify: () => void) => {
  const onStorage = (event: StorageEvent) => { onShellStorage(event); notify(); };
  window.addEventListener(SHELL_EVENT, notify);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SHELL_EVENT, notify);
    window.removeEventListener("storage", onStorage);
  };
};

/** The new look has one layout, so it always uses Shell v2. The saved Classic choice is kept and applies again when the skin is off. */
export function useShellMode(): [ShellMode, (mode: ShellMode) => void, boolean] {
  const saved = useSyncExternalStore(subscribeShell, readShell, () => "classic" as const);
  const skinOn = useSkin();
  return [skinOn ? "v2" : saved, writeShell, useShellV2Workspace()];
}

/** Keeps html[data-plain] in step with vs.plain (this tab's writes and other tabs'). @art owns the toggle UI. */
export function usePlainAttribute() {
  useEffect(() => {
    const sync = () => applyPlain();
    sync();
    window.addEventListener(PLAIN_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PLAIN_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
}

const readActivePaneTab = () => activeTabId(getPanes());
const knownStationTabIds = new Set(stationTabs.map(item => item.id));

export type SchedulerFeed = { status: SchedulerStatus | null; error: boolean; refresh: () => void };

/** Owner-only scheduler read for the frame. Idle (no request at all) while the shell is Classic. */
export function useSchedulerStatus(active: boolean): SchedulerFeed {
  const [state, setState] = useState<{ status: SchedulerStatus | null; error: boolean }>({ status: null, error: false });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick(value => value + 1), []);
  useEffect(() => {
    if (!active) {
      setState({ status: null, error: false });
      return;
    }
    let current = true;
    const load = () => void fetch(SCHEDULER_STATUS_PATH)
      .then(async response => (response.ok ? parseSchedulerStatus(await response.json()) : null))
      .catch(() => null)
      .then(status => {
        if (current) setState(previous => (status ? { status, error: false } : { status: previous.status, error: true }));
      });
    load();
    const timer = window.setInterval(load, 30_000);
    window.addEventListener("focus", load);
    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [active, tick]);
  return { ...state, refresh };
}

/** Posts every request. A Hold refused with "work cannot be held" means the card stopped being holdable since the read: skipped, not fatal.
 * A Lift refused with NOT_HELD is done: the hold is already gone, which is what was asked for.
 * Anything else is a genuine failure; the rest still go out and the failures are reported together. */
async function send(requests: HoldRequest[]) {
  const failed: string[] = [];
  let skipped = 0;
  for (const { path, body } of requests) {
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string; code?: string } | null;
        if (response.status === 409 && path.endsWith("/unhold") && detail?.code === "NOT_HELD") continue;
        // Only the scheduler's "work cannot be held" refusal on a Hold is a skip. Any other 409 (a changed hold, or an authority refusal) is reported.
        if (response.status === 409 && path.endsWith("/hold") && detail?.error === "work cannot be held") { skipped += 1; continue; }
        failed.push(detail?.error || `request failed (${response.status})`);
      }
    } catch (e) {
      failed.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (failed.length) {
    const done = requests.length - failed.length - skipped;
    throw new Error(requests.length > 1 ? `${failed.length} of ${requests.length} failed (${done} done${skipped ? `, ${skipped} no longer holdable` : ""}): ${failed[0]}` : failed[0]);
  }
}

const SCOPES: { scope: HoldScope; noun: string }[] = [
  { scope: "card", noun: "Card" }, { scope: "lane", noun: "Lane cards" }, { scope: "all", noun: "All" },
];

/** A fresh scheduler read, for actions that must not act on the last poll. */
async function readStatusNow(): Promise<SchedulerStatus> {
  const response = await fetch(SCHEDULER_STATUS_PATH);
  const status = response.ok ? parseSchedulerStatus(await response.json().catch(() => null)) : null;
  if (!status) throw new Error("could not re-read the scheduler");
  return status;
}

type HoldConfirm = { kind: "lift" | "place"; scope: HoldScope; label: string; displayLabel: string; requests: HoldRequest[]; sig: string };
const holdSig = (t: HoldTarget) => JSON.stringify([t.held, t.label, t.place, t.lift]);
const requestTargetKey = (r: HoldRequest) => (r.body.workId ? `w:${r.body.workId}` : `p:${r.body.project ?? ""}`);
function changedHoldTargets(prev: HoldRequest[], next: HoldRequest[]): HoldRequest[] {
  if (prev.length !== next.length) return [];
  const changed: HoldRequest[] = [];
  for (let i = 0; i < prev.length; i++) {
    if (requestTargetKey(prev[i]) !== requestTargetKey(next[i])) return [];
    if ((prev[i].body.holdId ?? null) !== (next[i].body.holdId ?? null)) changed.push(next[i]);
  }
  return changed;
}

export function HoldControls({ targets, resolve, onDone, placement, request, closeConfirmRef, onConfirmOpen, displayLabels, disabledHints }: {
  targets: Record<HoldScope, HoldTarget>;
  /** Recomputes the targets from a fresh scheduler read. */
  resolve: (status: SchedulerStatus) => Record<HoldScope, HoldTarget>;
  onDone: () => void;
  placement?: "transport" | "menu" | "card" | "mock";
  request: { busy: boolean; pending: RefObject<boolean>; setBusy: (busy: boolean) => void };
  closeConfirmRef?: RefObject<(() => void) | null>;
  onConfirmOpen?: () => void;
  /** Mock-popover-only display labels (keeps target.label / holdSig / payloads unchanged). */
  displayLabels?: Record<HoldScope, string>;
  /** Mock-popover-only disabled hints. */
  disabledHints?: Partial<Record<HoldScope, string | null>>;
}) {
  const isMock = placement === "mock";
  const displayOf = (scope: HoldScope) => (isMock && displayLabels ? displayLabels[scope] : targets[scope].label);
  const disabledOf = (scope: HoldScope) => {
    const raw = targets[scope].disabled;
    if (!raw || !isMock || !disabledHints || !(scope in disabledHints)) return raw;
    return disabledHints[scope] ?? raw;
  };
  const { busy, pending, setBusy } = request;
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirm, setConfirm] = useState<HoldConfirm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const buttons = useRef<Partial<Record<HoldScope, HTMLButtonElement | null>>>({});
  const triggerBtn = useRef<HTMLButtonElement | null>(null);
  const cancelBtn = useRef<HTMLButtonElement | null>(null);
  const holdRef = useRef<HTMLDivElement | null>(null);

  const refocus = useRef<HoldScope | "trigger" | null>(null);
  const focusChoice = useRef<HoldScope | null>(null);
  useEffect(() => { if (confirm) cancelBtn.current?.focus(); }, [confirm]);
  useEffect(() => {
    if (confirm || !focusChoice.current) return;
    const scope = focusChoice.current;
    focusChoice.current = null;
    if (isMock && !menuOpen) triggerBtn.current?.focus();
    else buttons.current[scope]?.focus();
  }, [confirm, isMock, menuOpen]);
  // The busy state disables the focused button, which drops focus to BODY: once it is enabled again, put focus back on it.
  useEffect(() => {
    if (busy || !refocus.current) return;
    const key = refocus.current;
    const button = key === "trigger" ? triggerBtn.current : buttons.current[key];
    refocus.current = null;
    if (button && (!document.activeElement || document.activeElement === document.body)) button.focus();
  }, [busy]);
  useEffect(() => {
    if (!isMock || (!menuOpen && !confirm)) return;
    const onPointerDown = (event: Event) => {
      if (!holdRef.current?.contains(event.target as Node)) {
        setConfirm(null);
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [isMock, menuOpen, confirm]);
  // The confirmation is about the target and hold it opened on. If the selection, project or held state moves, it closes.
  useEffect(() => {
    if (!confirm) return;
    const next = targets[confirm.scope];
    if (holdSig(next) === confirm.sig) return;
    if (confirm.kind === "lift" && next.held) {
      const changed = changedHoldTargets(confirm.requests, next.lift);
      if (changed.length) {
        const reason = changed.map(r => next.holdReasons?.[requestTargetKey(r)]).find(Boolean) || next.holdReason || "";
        setError(reason
          ? `The hold changed before you confirmed. New reason: ${reason}`
          : "The hold changed before you confirmed. Review the new hold before resuming.");
      }
    }
    const focusBack = !!(document.activeElement && cancelBtn.current?.parentElement?.contains(document.activeElement));
    setConfirm(null);
    if (focusBack) {
      if (isMock) focusChoice.current = confirm.scope;
      else buttons.current[confirm.scope]?.focus();
    }
  }, [confirm, targets, isMock]);
  const closeConfirm = () => {
    const scope = confirm?.scope;
    setConfirm(null);
    if (!scope) return;
    if (isMock) focusChoice.current = scope;
    else buttons.current[scope]?.focus();
  };
  const closeMenu = () => {
    setConfirm(null);
    setMenuOpen(false);
    triggerBtn.current?.focus();
  };
  if (closeConfirmRef) {
    closeConfirmRef.current = () => {
      setConfirm(null);
      setMenuOpen(false);
    };
  }
  const run = async (scope: HoldScope, requests: HoldRequest[], verb: string, displayLabel?: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      // Hold Lane acts on the lane as the scheduler has it now, not as the last poll had it.
      const list = scope === "lane" && verb === "Hold" ? resolve(await readStatusNow()).lane.place : requests;
      if (!list.length) throw new Error("nothing left to hold");
      await send(list);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isMock && displayLabel) {
        setError(verb === "Lift" ? `Could not resume ${displayLabel}: ${msg}` : `Could not hold ${displayLabel}: ${msg}`);
      } else {
        setError(`${verb} failed: ${msg}`);
      }
      if (verb === "Lift") holdRef.current?.dispatchEvent(new CustomEvent("vs:hold-lift-error", { bubbles: true }));
    } finally {
      pending.current = false;
      refocus.current = isMock ? "trigger" : scope;
      setBusy(false);
      onDone();
      window.dispatchEvent(new Event(SCHEDULER_CHANGED_EVENT));
    }
  };
  const confirmBody = (c: HoldConfirm) => {
    if (isMock) {
      const d = c.displayLabel;
      if (c.kind === "lift") {
        if (c.scope === "card") {
          return {
            label: `Resume this feature: ${d}`,
            testId: "shell-v2-lift-confirm",
            text: `Resume this feature: ${d}? Work can start again.`,
            yesTestId: "shell-v2-lift-yes",
            yesLabel: "Resume feature",
            noTestId: "shell-v2-lift-no",
            noLabel: "Keep held",
            verb: "Lift",
          };
        }
        if (c.scope === "lane") {
          return {
            label: `Resume everything in ${d}`,
            testId: "shell-v2-lift-confirm",
            text: `Resume everything in ${d}? Work can start again.`,
            yesTestId: "shell-v2-lift-yes",
            yesLabel: "Resume all",
            noTestId: "shell-v2-lift-no",
            noLabel: "Keep held",
            verb: "Lift",
          };
        }
        return {
          label: `Resume the whole project: ${d}`,
          testId: "shell-v2-lift-confirm",
          text: `Resume the whole project: ${d}? Work can start again.`,
          yesTestId: "shell-v2-lift-yes",
          yesLabel: "Resume project",
          noTestId: "shell-v2-lift-no",
          noLabel: "Keep held",
          verb: "Lift",
        };
      }
      if (c.scope === "card") {
        return {
          label: `Hold this feature: ${d}`,
          testId: "shell-v2-hold-confirm",
          text: `Hold this feature: ${d}? It will pause until you resume it.`,
          yesTestId: "shell-v2-hold-yes",
          yesLabel: "Hold feature",
          noTestId: "shell-v2-hold-no",
          noLabel: "Cancel",
          verb: "Hold",
        };
      }
      if (c.scope === "lane") {
        return {
          label: `Hold everything in ${d}`,
          testId: "shell-v2-hold-confirm",
          text: `Hold everything in ${d}? Work queued later is not held.`,
          yesTestId: "shell-v2-hold-yes",
          yesLabel: "Hold everything",
          noTestId: "shell-v2-hold-no",
          noLabel: "Cancel",
          verb: "Hold",
        };
      }
      return {
        label: `Hold the whole project: ${d}`,
        testId: "shell-v2-hold-confirm",
        text: `Hold the whole project: ${d}? Active work will pause until you resume.`,
        yesTestId: "shell-v2-hold-yes",
        yesLabel: "Hold project",
        noTestId: "shell-v2-hold-no",
        noLabel: "Cancel",
        verb: "Hold",
      };
    }
    if (c.kind === "lift") {
      return {
        label: `Lift hold on ${c.label}`,
        testId: "shell-v2-lift-confirm",
        text: `Lift the hold on ${c.label}? Work can start again.`,
        yesTestId: "shell-v2-lift-yes",
        yesLabel: "Lift hold",
        noTestId: "shell-v2-lift-no",
        noLabel: "Keep held",
        verb: "Lift",
      };
    }
    if (c.scope === "card") {
      return {
        label: `Hold ${c.label}`,
        testId: "shell-v2-hold-confirm",
        text: `Hold ${c.label}? It will pause until you resume it.`,
        yesTestId: "shell-v2-hold-yes",
        yesLabel: "Hold feature",
        noTestId: "shell-v2-hold-no",
        noLabel: "Cancel",
        verb: "Hold",
      };
    }
    if (c.scope === "lane") {
      return {
        label: `Hold lane ${c.label}`,
        testId: "shell-v2-hold-confirm",
        text: `Hold the cards currently in ${c.label}? Work queued later is not held.`,
        yesTestId: "shell-v2-hold-yes",
        yesLabel: "Hold lane",
        noTestId: "shell-v2-hold-no",
        noLabel: "Cancel",
        verb: "Hold",
      };
    }
    return {
      label: `Hold all work on ${c.label}`,
      testId: "shell-v2-hold-confirm",
      text: `Hold all work on ${c.label}? Active work will pause until you resume.`,
      yesTestId: "shell-v2-hold-yes",
      yesLabel: "Hold all",
      noTestId: "shell-v2-hold-no",
      noLabel: "Cancel",
      verb: "Hold",
    };
  };
  if (isMock) {
    const allTarget = targets.all;
    const allDisplay = displayOf("all");
    const anyEnabled = !targets.card.disabled || !targets.lane.disabled || !allTarget.disabled;
    const mockChoices: { scope: HoldScope; label: string; heldLabel: string; disabledLabel: string; disabledHeldLabel: string; sep: string; testId: string }[] = [
      { scope: "card", label: "Hold this feature", heldLabel: "Resume this feature", disabledLabel: "Hold this feature", disabledHeldLabel: "Resume this feature", sep: ": ", testId: "shell-v2-hold-card" },
      { scope: "lane", label: "Hold everything in", heldLabel: "Resume everything in", disabledLabel: "Hold everything", disabledHeldLabel: "Resume everything", sep: " ", testId: "shell-v2-hold-lane" },
      { scope: "all", label: "Hold the whole project", heldLabel: "Resume the whole project", disabledLabel: "Hold the whole project", disabledHeldLabel: "Resume the whole project", sep: ": ", testId: "shell-v2-hold-all-choice" },
    ];
    const activeConfirm = confirm ? confirmBody(confirm) : null;
    return (
      <div ref={holdRef} className="shell-v2-hold" role="group" aria-label="Hold" data-testid="shell-v2-hold"
        data-project-held={allTarget.held || undefined}
        data-owns-escape={(menuOpen || !!confirm) || undefined}
        onKeyDown={event => {
          if (event.key !== "Escape") return;
          if (confirm) { event.stopPropagation(); closeConfirm(); }
          else if (menuOpen) { event.stopPropagation(); closeMenu(); }
        }}>
        {allTarget.held && <span className="shell-v2-held-badge" data-testid="shell-v2-held-badge" role="status">Held</span>}
        <button type="button" ref={triggerBtn} className="shell-v2-hold-button"
          data-testid="shell-v2-hold-all" data-held={allTarget.held || undefined} aria-pressed={allTarget.held}
          aria-expanded={menuOpen || !!confirm} aria-controls={menuOpen || confirm ? "shell-v2-hold-popover" : undefined}
          aria-label={allTarget.held ? `Resume or hold (${allDisplay} held)` : `Hold or resume (${allDisplay})`}
          title={!anyEnabled ? (disabledOf("all") ?? disabledOf("card") ?? disabledOf("lane") ?? undefined)
            : allTarget.held ? `${allDisplay} is held. Choose what to resume or hold.`
              : `Hold or resume a feature, its group, or ${allDisplay}`}
          disabled={!anyEnabled || busy}
          onClick={() => {
            if (menuOpen || confirm) {
              setConfirm(null);
              setMenuOpen(false);
            } else {
              onConfirmOpen?.();
              setError(null);
              setMenuOpen(true);
            }
          }}>
          <span aria-hidden="true">{allTarget.held ? "▶" : "❚❚"}</span> {allTarget.held ? "Resume" : "Hold"}
        </button>
        {(menuOpen || confirm) && (
          <div id="shell-v2-hold-popover" className="shell-v2-hold-popover" data-testid="shell-v2-hold-menu"
            role={activeConfirm ? undefined : "group"} aria-label={activeConfirm ? undefined : "Hold choices"}>
            {activeConfirm && confirm ? (
              <div className="shell-v2-hold-popover-confirm" role="alertdialog" aria-label={activeConfirm.label} data-testid={activeConfirm.testId}>
                <span>{activeConfirm.text}</span>
                <div className="shell-v2-hold-popover-actions">
                  <button type="button" data-testid={activeConfirm.yesTestId} onClick={() => {
                    const c = confirm;
                    setConfirm(null);
                    setMenuOpen(false);
                    void run(c.scope, c.requests, activeConfirm.verb, c.displayLabel);
                  }}>{activeConfirm.yesLabel}</button>
                  <button type="button" ref={cancelBtn} data-testid={activeConfirm.noTestId} onClick={closeConfirm}>{activeConfirm.noLabel}</button>
                </div>
              </div>
            ) : (
              <div className="shell-v2-hold-popover-list">
                {mockChoices.map(({ scope, label, heldLabel, disabledLabel, disabledHeldLabel, sep, testId }) => {
                  const t = targets[scope];
                  const dLabel = displayOf(scope);
                  const hint = disabledOf(scope);
                  const isDisabled = !!t.disabled || busy;
                  const actionText = t.disabled ? (t.held ? disabledHeldLabel : disabledLabel) : (t.held ? heldLabel : label);
                  const lane = scope === "lane";
                  const fullLabel = t.disabled ? actionText : `${actionText}${sep}${dLabel}`;
                  return (
                    <div key={scope} className="shell-v2-hold-option-row">
                      <button type="button" ref={node => { buttons.current[scope] = node; }}
                        className="shell-v2-hold-option"
                        data-testid={testId}
                        data-held={t.held || undefined}
                        aria-pressed={t.held}
                        aria-label={fullLabel}
                        title={hint ?? (t.held ? `${lane ? `Everything in ${dLabel}` : dLabel} is held. Resuming asks first.`
                          : lane ? `Hold everything in ${dLabel} that exists right now. Work queued later is not held. Asks first.`
                            : `${actionText}${sep}${dLabel} (asks first)`)}
                        disabled={isDisabled}
                        onClick={() => {
                          onConfirmOpen?.();
                          setError(null);
                          setConfirm({ kind: t.held ? "lift" : "place", scope, label: t.label, displayLabel: dLabel, requests: t.held ? t.lift : t.place, sig: holdSig(t) });
                        }}>
                        <span className="shell-v2-hold-option-main">
                          <span>{actionText}{!t.disabled ? sep : ""}</span>
                          {!t.disabled && (
                            <span className="shell-v2-hold-name" data-testid={scope === "card" ? "shell-v2-hold-card-name" : undefined}>{dLabel}</span>
                          )}
                        </span>
                        {t.held && !t.disabled && <span className="shell-v2-hold-option-badge">Held</span>}
                      </button>
                      {hint && <span className="shell-v2-hold-hint" data-testid={`shell-v2-hold-${scope}-hint`}>{hint}</span>}
                    </div>
                  );
                })}
                {error && <span className="shell-v2-hold-error shell-v2-hold-menu-error" role="alert">{error}</span>}
              </div>
            )}
          </div>
        )}
        {!menuOpen && !confirm && error && <span className="shell-v2-hold-error" role="alert">{error}</span>}
      </div>
    );
  }
  return (
    <div ref={holdRef} className="shell-v2-hold" role="group" aria-label="Hold" data-testid="shell-v2-hold"
      data-project-held={targets.all.held || undefined}
      onKeyDown={event => { if (event.key === "Escape" && confirm) { event.stopPropagation(); closeConfirm(); } }}>
      {placement !== "transport" && <span className="shell-v2-hold-title" aria-hidden="true">Hold</span>}
      {placement === "transport" && targets.all.held && <span className="shell-v2-held-badge" data-testid="shell-v2-held-badge" role="status">Held</span>}
      {SCOPES.map(({ scope, noun }) => {
        if ((placement === "transport" && scope !== "all") || (placement === "card" && scope !== "card") || (placement === "menu" && scope === "all")) return null;
        const t = targets[scope];
        const lane = scope === "lane";
        const name = t.held ? `Lift hold: ${noun}` : lane ? "Hold lane cards now" : `Hold ${noun}`;
        const isConfirming = confirm?.scope === scope;
        const needsPlaceConfirm = scope === "all" && !t.held;
        return (
          <button type="button" key={scope} ref={node => { buttons.current[scope] = node; }} className={placement === "card" ? "boring-decision-choice shell-v2-hold-button" : "shell-v2-hold-button"}
            data-testid={`shell-v2-hold-${scope}`} data-held={t.held || undefined} aria-pressed={t.held}
            aria-label={`${name} (${t.label})`} aria-expanded={t.held || needsPlaceConfirm ? isConfirming : undefined}
            title={t.disabled ?? (t.held ? `${t.label} is held. Lifting asks first.`
              : lane ? `Holds the cards in ${t.label} that exist right now. Work queued later is not held.`
                : scope === "all" ? `Hold ${t.label} (asks first)` : `Hold ${t.label} now`)}
            disabled={!!t.disabled || busy}
            // Lifting always asks first. Project-wide Hold ("all") also asks first.
            onClick={() => (t.held
              ? (() => {
                if (isConfirming) { setConfirm(null); return; }
                onConfirmOpen?.();
                setConfirm({ kind: "lift", scope, label: t.label, displayLabel: t.label, requests: t.lift, sig: holdSig(t) });
              })()
              : needsPlaceConfirm
                ? (() => {
                  if (isConfirming) { setConfirm(null); return; }
                  onConfirmOpen?.();
                  setConfirm({ kind: "place", scope, label: t.label, displayLabel: t.label, requests: t.place, sig: holdSig(t) });
                })()
                : void run(scope, t.place, "Hold"))}>
            {placement === "transport" || placement === "card" ? <><span aria-hidden="true">{t.held ? "▶" : "❚❚"}</span> {t.held ? "Resume" : "Hold"}</>
              : <>{t.held ? `${noun} held` : noun}{scope === "card" && !t.disabled && <span className="shell-v2-hold-name" data-testid="shell-v2-hold-card-name">: {t.label}</span>}</>}
          </button>
        );
      })}
      {confirm?.kind === "lift" && (
        <div className="shell-v2-lift" role="alertdialog" aria-label={`Lift hold on ${confirm.label}`} data-testid="shell-v2-lift-confirm">
          <span>Lift the hold on {confirm.label}? Work can start again.</span>
          <button type="button" data-testid="shell-v2-lift-yes" onClick={() => { const c = confirm; closeConfirm(); void run(c.scope, c.requests, "Lift"); }}>Lift hold</button>
          <button type="button" ref={cancelBtn} data-testid="shell-v2-lift-no" onClick={closeConfirm}>Keep held</button>
        </div>
      )}
      {confirm?.kind === "place" && (
        <div className="shell-v2-lift" role="alertdialog" aria-label={`Hold all work on ${confirm.label}`} data-testid="shell-v2-hold-confirm">
          <span>Hold all work on {confirm.label}? Active work will pause until you resume.</span>
          <button type="button" data-testid="shell-v2-hold-yes" onClick={() => { const c = confirm; closeConfirm(); void run(c.scope, c.requests, "Hold"); }}>Hold all</button>
          <button type="button" ref={cancelBtn} data-testid="shell-v2-hold-no" onClick={closeConfirm}>Cancel</button>
        </div>
      )}
      {error && <span className="shell-v2-hold-error" role="alert">{error}</span>}
    </div>
  );
}

/** Reuses HoldControls directly on a single held work row (same confirmation, error handling, and unhold route). */
export function CardResumeControl({
  status, projectId, projectName, laneId, laneName, workId, onDone,
}: {
  status: SchedulerStatus | null;
  projectId: string;
  projectName?: string;
  laneId: string;
  laneName?: string;
  workId: string;
  onDone: () => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const targetsFor = (s: SchedulerStatus | null) => holdTargets(s, {
    projectId, projectName, laneId, laneName, workId,
  });
  return (
    <HoldControls
      targets={targetsFor(status)}
      resolve={targetsFor}
      onDone={onDone}
      placement="card"
      request={{ pending, busy, setBusy }}
    />
  );
}

/**
 * One Chat W2-6: "Revert One Chat" puts every lane of the project back to classic (server W2-1 revert-all).
 * Not the shell toggle ("Back to Classic"): this changes the project's settings for every lane, so it asks first,
 * stating the lane count and the effect, like the Hold lift.
 */
export function RevertToClassic({
  project,
  label,
  buttonClassName = "shell-v2-revert-button",
  testId = "shell-v2-revert-classic",
  className = "shell-v2-revert",
  onReverted,
  onNoteChange,
  discloseOverrides = false,
}: {
  project: { id: string; name: string };
  label?: string;
  buttonClassName?: string;
  testId?: string;
  className?: string;
  onReverted?: (note: string) => void;
  onNoteChange?: (note: { text: string; error: boolean } | null) => void;
  discloseOverrides?: boolean;
}) {
  useTeams();
  const team = TEAMS.find(t => t.id.toLowerCase() === project.id.toLowerCase());
  const { count, enabled, title } = revertState(team, project.name);
  const classicOverrides = team?.controller === "one-chat"
    ? (team.lanes ?? []).filter(l => l && l.controller === "classic").length
    : 0;
  const overrideNote = classicOverrides > 0
    ? `${classicOverrides} lane ${classicOverrides === 1 ? "override stays" : "overrides stay"} Classic until you revert.`
    : "";
  const fullTitle = overrideNote ? `${title} ${overrideNote}` : title;
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<{ count: number } | null>(null);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const cancel = useRef<HTMLButtonElement | null>(null);
  const refocus = useRef(false);
  const effectId = `shell-v2-revert-effect-${useId()}`;
  useEffect(() => { if (confirming) cancel.current?.focus(); }, [confirming]);
  const dismiss = useRef<HTMLButtonElement | null>(null);
  // Busy disables the focused trigger, which drops focus to BODY: put it back once the write settles. When the revert
  // left nothing to revert the trigger stays disabled, so focus goes to the result's Dismiss instead.
  useEffect(() => {
    if (busy || !refocus.current) return;
    refocus.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (trigger.current && !trigger.current.disabled) trigger.current.focus();
    else dismiss.current?.focus();
  }, [busy]);
  const closeNote = () => {
    setNote(null);
    onNoteChange?.(null);
    if (trigger.current && !trigger.current.disabled) trigger.current.focus();
  };
  // The confirmation is about the count it showed: if the count changes under it, it closes rather than act on a stale number.
  useEffect(() => { if (confirming && confirming.count !== count) { setConfirming(null); trigger.current?.focus(); } }, [confirming, count]);
  const close = () => { setConfirming(null); trigger.current?.focus(); };
  const run = async () => {
    setConfirming(null);
    setBusy(true);
    setNote(null);
    onNoteChange?.(null);
    refocus.current = true;
    try {
      const result = await revertProjectToClassic(project.id, { revision: () => snapshotTeams().revision, refresh: refreshTeams });
      if (result.ok) {
        if (result.revision) applyControllerRevert(project.id, result.revision);
        const text = revertNote(result);
        setNote({ text, error: false });
        onNoteChange?.({ text, error: false });
        onReverted?.(text);
      } else {
        const text = `Revert failed: ${result.error}`;
        setNote({ text, error: true });
        onNoteChange?.({ text, error: true });
      }
      // Best effort: a failed re-read keeps the note above (e.g. "changed, check the latest") and sends nothing.
      try { await refreshTeams(); } catch { /* the note already says what happened */ }
    } finally {
      setBusy(false);
    }
  };
  const buttonLabel = label ?? revertLabel(count);
  const effectText = classicOverrides > 0
    ? `${revertConfirmText(project.name, confirming?.count ?? count)} (${classicOverrides} Classic lane ${classicOverrides === 1 ? "override" : "overrides"} will also be cleared.)`
    : revertConfirmText(project.name, confirming?.count ?? count);
  return (
    <div className={className} data-testid="shell-v2-revert" aria-busy={busy || undefined}
      data-owns-escape={confirming || note ? "" : undefined}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        if (confirming) { event.preventDefault(); event.stopPropagation(); close(); }
        else if (note) { event.preventDefault(); event.stopPropagation(); closeNote(); }
      }}>
      <button type="button" ref={trigger} className={buttonClassName} data-testid={testId} data-count={count}
        disabled={busy || !enabled} aria-expanded={confirming ? true : false} aria-haspopup="dialog" title={fullTitle}
        onClick={() => { setNote(null); onNoteChange?.(null); setConfirming(confirming ? null : { count }); }}>
        {busy ? "Reverting…" : buttonLabel}
      </button>
      {discloseOverrides && classicOverrides > 0 && (
        <span className="desk-controller-overrides" data-testid="controller-overrides-note">
          {`${classicOverrides} lane ${classicOverrides === 1 ? "override" : "overrides"} kept Classic`}
        </span>
      )}
      {confirming && (
        <div className="shell-v2-lift" role="alertdialog" aria-modal="true" aria-label={`Revert ${project.name} to the classic controller`}
          aria-describedby={effectId} data-testid="shell-v2-revert-confirm"
          onKeyDown={event => {
            // Focus trap: Tab / Shift+Tab cycle between the dialog's own buttons.
            if (event.key !== "Tab") return;
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
            if (!items.length) return;
            const at = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : (at < 0 || at === items.length - 1 ? 0 : at + 1);
            event.preventDefault();
            items[next].focus();
          }}>
          <span id={effectId} data-testid="shell-v2-revert-effect">{effectText}</span>
          <button type="button" data-testid="shell-v2-revert-yes" onClick={() => void run()}>Revert to classic</button>
          <button type="button" ref={cancel} data-testid="shell-v2-revert-no" onClick={close}>Keep as is</button>
        </div>
      )}
      {/* The result is a wrapping callout under the control, not part of the header row, so a narrow desk never clips it. */}
      {note && (
        <div className={note.error ? "shell-v2-revert-note shell-v2-revert-error" : "shell-v2-revert-note"} data-testid="shell-v2-revert-note">
          <span role={note.error ? "alert" : "status"}>{note.text}</span>
          <button type="button" ref={dismiss} className="shell-v2-revert-dismiss" data-testid="shell-v2-revert-dismiss" aria-label="Dismiss"
            onClick={closeNote}>×</button>
        </div>
      )}
    </div>
  );
}

export function BoringShellV2({ project, projectOneChat = false, onNeedsProject, onStationOpen, projectViews, projectFolders, openAttention, onDecide, onHome, onSearch, onSearchChats, onShortcuts, crunchTeamId, onLeave, onReturn, exposure, notices, onStartOverlord, overlordBusy, overlordError, onProject, onNewProject, onSettings, onSuccessor, laneId, laneName, laneLabel, projectLabel, owner, controllerFlip, feed, workspace, selected, work, selectedTitle, decideMode, onOpenLane, onClassic, onOldLook, cockpit, onCockpit, overview, overviewRequest, navGen = 0 }: {
  project: { id: string; name: string } | null;
  projectOneChat?: boolean;
  projectViews: TeamView[];
  projectFolders: FolderDef[];
  onProject: (id: string) => void;
  onNewProject?: () => void;
  onSettings: () => void;
  onSuccessor?: OpenSuccessor;
  onHome?: () => void;
  /** Home, new look: opens the last used project. */
  onNeedsProject?: () => void;
  /** New look: called when a station tab is opened so Home/Decide/Return exit and the URL follows. */
  onStationOpen?: (stationId: string) => void;
  onSearch?: () => void;
  onSearchChats?: () => void;
  onShortcuts?: () => void;
  crunchTeamId?: string | null;
  onLeave?: (trigger: HTMLButtonElement) => void;
  onReturn?: (trigger: HTMLButtonElement) => void;
  exposure?: ReactNode;
  /** Final mock: every other app banner, shown behind one chip in the top bar. */
  notices?: ReactNode;
  /** The lane on screen, when it is a real lane (not a Desk slot). */
  laneId: string | null;
  laneName: string | null;
  laneLabel: (projectId: string, laneId: string) => string;
  projectLabel?: (projectId: string) => string;
  owner: boolean;
  openAttention: (row: NeedsYouRow) => void;
  onDecide?: () => void;
  onStartOverlord?: (view: TeamView) => void | Promise<unknown>;
  overlordBusy?: boolean;
  overlordError?: { squadId: string; message: string } | null;
  controllerFlip?: ReactNode;
  feed: SchedulerFeed;
  workspace: boolean;
  selected: string | null;
  work: SchedulerWork | null;
  /** Display title published by the Timeline row currently on screen, if any. */
  selectedTitle?: string | null;
  /** True when BoringAde mode is "decisions"; Hold still follows the visible station panel so opening Timeline from Decide makes picked rows holdable while Decide itself stays null. */
  decideMode?: boolean;
  setSelected: (id: string | null) => void;
  onOpenLane: (projectId: string, laneId: string) => void;
  onClassic: () => void;
  onOldLook: () => void;
  onCockpit?: () => void;
  /** Navigate → Project overview is on screen: an open station hides (stays mounted) so the overview shows. */
  overview?: boolean;
  /** Incremented on every explicit Project overview action so it re-shows overview even when overview is already true. */
  overviewRequest?: number;
  /** App's popstate generation: applies station-strip Back/Forward transitions in lockstep with BoringAde, avoiding listener-order and unmount races. */
  navGen?: number;
  cockpit?: {
    mainRef: Ref<HTMLElement>;
    banners: ReactNode;
    lanes: readonly { id: string; name: string }[];
    navigation: ReactNode;
    exposure: ReactNode;
    onOverview?: () => void;
    onInbox?: () => void;
    onExitOverview?: (pushesRoute?: boolean) => void;
    /** Navigate → Project overview content shown inside the cockpit grid so the rail and station stay mounted (idea-3567). */
    overview?: ReactNode;
  };
}) {
  const skinOn = useSkin();
  const [projOpen, setProjOpen] = useState(false);
  const projRef = useRef<HTMLDivElement | null>(null);
  const projTriggerRef = useRef<HTMLButtonElement | null>(null);
  const closeMoreRef = useRef<((opts?: { restoreFocus?: boolean }) => void) | null>(null);
  const closeHoldConfirmRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!projOpen) return;
    const onPointerDown = (event: Event) => {
      if (!projRef.current?.contains(event.target as Node)) setProjOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setProjOpen(false);
      projTriggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [projOpen]);
  const stationSelectionState = useState<{ id: string; routeId: string | null } | undefined>(initialStationSelection);
  const stationHiddenState = useState<boolean | undefined>(undefined);
  const stationSelectionRef = useRef(stationSelectionState[0]);
  stationSelectionRef.current = stationSelectionState[0];
  const commitStationSelection = useCallback((next: { id: string; routeId: string | null } | undefined) => {
    stationSelectionRef.current = next;
    stationSelectionState[1](next);
  }, [stationSelectionState[1]]);
  // Run in layout phase off App's navGen so switching between cockpit and non-cockpit views never skips or races popstate handling.
  const navGen0 = useRef(navGen);
  useLayoutEffect(() => {
    if (!navGen || navGen === navGen0.current) return;
    navGen0.current = navGen;
    applyStationStripPop({
      isMock: skinOn,
      selectionRef: stationSelectionRef,
      commitSelection: commitStationSelection,
      setHiddenByDecide: stationHiddenState[1],
    });
  }, [navGen, skinOn, commitStationSelection, stationHiddenState[1]]);
  const activeRouteId = useSyncExternalStore(subscribePanes, readActivePaneTab, () => null);
  const activeRoute = resolveTabKind(activeRouteId);
  const activeStationId = stationSelectionState[0] && stationSelectionState[0].routeId === activeRouteId
    ? stationSelectionState[0].id
    : activeRoute?.stationId ?? activeRoute?.kind;
  const stationPanelVisible = !!activeStationId
    && knownStationTabIds.has(activeStationId)
    && stationHiddenState[0] === false;
  const decideOnScreen = !!decideMode && !stationPanelVisible;
  const effectiveSelected = decideOnScreen ? null : selected;
  const effectiveWork = decideOnScreen ? null : work;
  const effectiveSelectedTitle = decideOnScreen || !work ? null : (selectedTitle ?? null);
  const holdPending = useRef(false);
  const [holdBusy, setHoldBusy] = useState(false);
  const holdRequest = { pending: holdPending, busy: holdBusy, setBusy: setHoldBusy };
  const pending = usePendingPromises(owner ? project ? [project.id] : projectViews.map(({ team }) => team.id) : []);
  const proposal = cockpit && project
    ? cockpitTrack(feed.status, project.id, pending.rows).slots.find(slot => slot.state === "proposed")
    : undefined;
  const targetsFor = (status: SchedulerStatus | null) => holdTargets(status, {
    projectId: project?.id ?? null, projectName: project?.name, laneId, laneName, workId: effectiveWork?.workId ?? null,
  });
  const targets = targetsFor(feed.status);
  const mockCardName = effectiveWork
    ? (effectiveSelectedTitle?.trim() || (effectiveWork.nextAction?.trim() ? (featureName(effectiveWork.nextAction) || effectiveWork.nextAction.trim()) : effectiveWork.workId))
    : targets.card.label;
  const resolvedLaneId = laneId ?? effectiveWork?.lane ?? null;
  const resolvedLaneProject = project?.id ?? effectiveWork?.project ?? null;
  const mockLaneName = (() => {
    if (!resolvedLaneId) return targets.lane.label;
    const base = resolvedLaneProject
      ? (laneLabel(resolvedLaneProject, resolvedLaneId) || (resolvedLaneId === laneId ? laneName : null) || resolvedLaneId)
      : ((resolvedLaneId === laneId ? laneName : null) || resolvedLaneId);
    if (!project && resolvedLaneProject) {
      const owningProject = projectLabel?.(resolvedLaneProject) || resolvedLaneProject;
      if (owningProject !== base) return `${base} in ${owningProject}`;
    }
    return base;
  })();
  const mockProjectName = project?.name || project?.id || targets.all.label;
  const mockDisplayLabels: Record<HoldScope, string> = {
    card: mockCardName,
    lane: mockLaneName,
    all: mockProjectName,
  };
  const mockDisabledHints: Partial<Record<HoldScope, string | null>> = {
    lane: !targets.lane.disabled ? null
      : !resolvedLaneId && targets.lane.disabled === "Open a lane or select a card first"
        ? "Pick a row on the Timeline chart first"
        : targets.lane.disabled.startsWith("No scheduled work in ")
          ? `No scheduled work in ${mockLaneName} to hold`
          : targets.lane.disabled,
  };
  const attention = useCockpitAttention(projectViews, owner, projectFolders);
  const direction = useDirectionQueue(projectViews.find(view => view.team.id === project?.id), attention);
  const [directionRequested, setDirectionRequested] = useState(false);
  const directionOpened = useCallback(() => setDirectionRequested(false), []);
  const homeRail = !cockpit && workspace;
  const railProjects = cockpit || homeRail ? projectRailItems(projectViews, projectFolders, attention.counts, feed.status, attention.total, attention.incomplete, attention.incompleteProjects) : [];
  const railProject = railProjects.find(item => item.id === project?.id);
  // No scheduler snapshot, or the last read failed: the header makes no live "Building" claim (the strip uses the same rule).
  const liveGate = useLiveness(!!feed.status && !feed.error);
  const statusUnknown = owner && !liveGate.known;
  const link = useRunnerLink();
  const agentsRunning = projectViews.some(view => (!project || view.team.id === project.id) && liveRunning(view.running, link) > 0);
  const wave = project ? feed.status?.projects[project.id.toLowerCase()]?.waveNumber : undefined;
  const waveNumber = typeof wave === "number" && Number.isSafeInteger(wave) && wave > 0 ? wave : undefined;
  const classic = <button type="button" className="shell-v2-classic" data-testid="shell-v2-back-classic" title="Switch appearance back to the old layout (does not change project chat settings)." onClick={onClassic}>Old look</button>;
  const revert = owner && project && !(projectOneChat && controllerFlip) && <RevertToClassic key={`revert-to-classic:${project.id}`} project={project} />;
  const scope = project?.name ?? "all projects";
  const open = (lane: string, projectId = project?.id) => { if (projectId) onOpenLane(projectId, lane); };
  // New look: one chat for every page, moved into place by the dock. Old looks render it inside each layout.
  const chatHost = useChatHost();
  const publishedExtras = usePublishedExtras();
  const chatNeeds = useMemo(() => ({
    extra: cockpit && publishedExtras?.projectId === project?.id ? publishedExtras?.extra ?? [] : [], onOpen: (id?: string) => openDecideAt(id), cockpit: !!cockpit,
  }), [!!cockpit, publishedExtras, project?.id]);
  const chatProps = { projectId: project?.id ?? null, laneChat: !!laneId, onOpenLane, onSuccessor, onDecide, onStartOverlord, overlordBusy, overlordError };
  const right = skinOn ? <ShellV2ChatDock host={chatHost} /> : <ShellV2RightStack key={`right:${project?.id ?? ""}`} {...chatProps} />;
  const oneChat = skinOn && <CockpitNeedsContext.Provider key="one-chat" value={chatNeeds}>
    <ShellV2RightStack {...chatProps} host={chatHost} pageKey={[project?.id, laneId, decideOnScreen, overview, !!cockpit, activeRouteId, stationSelectionState[0]?.id].join("|")} />
  </CockpitNeedsContext.Provider>;
  // Cockpit: the header number is the rail's Needs you number (this project), because that is where the link goes; other projects' rows are linked separately.
  const railNeeds = usePublishedRailNeeds();
  const decideCount: number | null = attention.total;
  const mockStateText = railProject ? (statusUnknown ? "status unknown" : liveProjectState(link, railProject.state).text) : undefined;
  const mockWaveLine = [!statusUnknown && waveNumber ? `Wave ${waveNumber}` : "", mockStateText ?? ""].filter(Boolean).join(", ");
  const mockSpendRecorded = owner && hasRecordedSpend(feed.status, project?.id ?? null);
  const mockSpend = mockSpendRecorded ? spendSummary(feed.status, project?.id ?? null) : null;
  const resolvedExposure = exposure ?? cockpit?.exposure;
  const mockBar: MockBarChrome | undefined = skinOn ? {
    closeMoreRef,
    onMoreOpen: () => closeHoldConfirmRef.current?.(),
    wordmark: (
      <button type="button" className="shell-v2-mock-wordmark mock-px" data-testid="shell-v2-wordmark" aria-label="VibeSquad Home"
        onClick={() => { openShellStation("__close__"); onHome?.(); }}>
        VIBESQUAD
      </button>
    ),
    projectSwitcher: (
      <div className="shell-v2-mock-project-wrap" ref={projRef}>
        <button type="button" ref={projTriggerRef} className="shell-v2-mock-project-btn" data-testid="shell-v2-project-switcher"
          aria-expanded={projOpen} aria-controls={projOpen ? "shell-v2-mock-project-list" : undefined}
          title={mockWaveLine || undefined}
          aria-label={mockWaveLine ? `${project?.name ?? "All projects"}, ${mockWaveLine}` : undefined}
          onClick={() => setProjOpen(open => !open)}>
          <span data-testid="shell-v2-project">{project?.name ?? "All projects"}</span>
          <span aria-hidden="true">▾</span>
        </button>
        {mockWaveLine && <span className="shell-v2-mock-wave" data-testid="shell-v2-mock-wave" title={mockWaveLine}>{mockWaveLine}</span>}
        {projOpen && (
          <div id="shell-v2-mock-project-list" className="shell-v2-mock-project-popover" role="group" aria-label="Projects">
            {onHome && (
              <button type="button" className={!project ? "on" : undefined} onClick={() => { setProjOpen(false); openShellStation("__close__"); onHome(); }}>
                All projects
              </button>
            )}
            {projectViews.map(({ team }) => (
              <button type="button" key={team.id} className={team.id === project?.id ? "on" : undefined}
                onClick={() => { setProjOpen(false); onProject(team.id); }}>
                {team.name || team.id}
              </button>
            ))}
          </div>
        )}
      </div>
    ),
    moreActions: (
      <>
        {cockpit && controllerFlip && <div className="shell-v2-mock-more-flip">{controllerFlip}</div>}
        {onLeave && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-leave" aria-haspopup="dialog"
          onClick={event => {
            const trigger = event.currentTarget.closest("details")?.querySelector("summary") as HTMLButtonElement | null ?? event.currentTarget;
            closeMoreRef.current?.();
            onLeave(trigger);
          }}>Before you leave</button>}
        {onReturn && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-return" aria-haspopup="dialog"
          onClick={event => {
            const trigger = event.currentTarget.closest("details")?.querySelector("summary") as HTMLButtonElement | null ?? event.currentTarget;
            closeMoreRef.current?.();
            onReturn(trigger);
          }}>While you were away</button>}
        {onSearch && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-search"
          aria-keyshortcuts="Control+K" onClick={() => { closeMoreRef.current?.(); onSearch(); }}>
          <span>Search</span>
          <kbd className="boring-kbd" aria-hidden="true">Ctrl+K</kbd>
        </button>}
        {onSearchChats && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-search-chats"
          onClick={() => { closeMoreRef.current?.(); onSearchChats(); }}>
          <span>Search chats</span>
        </button>}
        {onShortcuts && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-shortcuts"
          aria-keyshortcuts="?" onClick={() => { closeMoreRef.current?.(); onShortcuts(); }}>
          <span>Keyboard shortcuts</span>
          <kbd className="boring-kbd" aria-hidden="true">?</kbd>
        </button>}
        {crunchTeamId && <CrunchToggle key={crunchTeamId} teamId={crunchTeamId} variant="boring" showSquad />}
        {cockpit?.onOverview && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-overview"
          onClick={() => { closeMoreRef.current?.(); cockpit.onOverview?.(); }}>
          <span>{projectOneChat ? "Earlier work" : "Project overview"}</span>
        </button>}
        {projectOneChat && cockpit?.onInbox && <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-inbox"
          onClick={() => { closeMoreRef.current?.(); cockpit.onInbox?.(); }}>
          <span>Inbox</span>
        </button>}
        <button type="button" className="shell-v2-mock-more-action" data-testid="shell-v2-mock-old-look"
          onClick={() => { closeMoreRef.current?.(); onOldLook(); }}>
          <span>Use the old look</span>
        </button>
      </>
    ),
    rightCluster: (
      <>
        {resolvedExposure && <div className="shell-v2-exposure shell-v2-mock-exposure"><ExposureChip banner={resolvedExposure} /></div>}
        <NoticesChip>{notices}</NoticesChip>
        {attention.canDecide && (
          <div className="shell-v2-mock-decide">
            <ShellV2Decide count={decideCount} unreadable={attention.unreadable} incomplete={attention.incomplete} onDecide={() => (onDecide ? onDecide() : openDecideAt())} />
          </div>
        )}
        {mockSpend && <span className="shell-v2-mock-spend" data-testid="shell-v2-mock-spend" title={`${formatUsd(mockSpend.usd)} recorded so far for ${project ? `${project.name}'s` : "all projects'"} work${mockSpend.capUsd === null ? "" : `, of a ${formatUsd(mockSpend.capUsd)} limit`}`}>{formatUsd(mockSpend.usd)}</span>}
        {owner && <HoldControls targets={targets} resolve={targetsFor} onDone={feed.refresh} request={holdRequest} placement="mock"
          displayLabels={mockDisplayLabels} disabledHints={mockDisabledHints}
          closeConfirmRef={closeHoldConfirmRef} onConfirmOpen={() => closeMoreRef.current?.({ restoreFocus: false })} />}
        {owner && (project
          ? <KeepBuilding key={project.id} projectId={project.id} />
          : <button type="button" className="shell-v2-mock-keep-disabled" disabled title="Open a project first" aria-label="Keep building while I’m away">Keep building<span className="shell-v2-keep-detail"> while I’m away</span><span className="shell-v2-transport-switch" aria-hidden="true" /></button>)}
      </>
    ),
  } : undefined;
  const header = <header className="shell-v2-header" data-cockpit={!!cockpit || undefined}>
    <div className="shell-v2-title">
      <strong data-testid="shell-v2-project" title={scope}>{project?.name ?? "All projects"}</strong>
      <span className={cockpit ? "shell-v2-selection-hidden" : "shell-v2-sub"} data-testid="shell-v2-selection" title={effectiveWork ? `${effectiveWork.nextAction?.trim() || effectiveWork.workId} · ${effectiveWork.lane}${project ? "" : ` · ${projectLabel?.(effectiveWork.project) ?? effectiveWork.project}`} · ${effectiveWork.state}` : undefined}>
        {effectiveWork ? `Card: ${effectiveWork.nextAction?.trim() || effectiveWork.workId} · ${laneLabel(effectiveWork.project, effectiveWork.lane)}${project ? "" : ` · ${projectLabel?.(effectiveWork.project) ?? effectiveWork.project}`} · ${effectiveWork.state}`
          : laneName ? `Lane: ${laneName}` : "Shell v2 preview"}
      </span>
      {cockpit && <>
        <span className="shell-v2-sub">Wave {!statusUnknown && waveNumber ? waveNumber : "—"}</span>
        {railProject && (statusUnknown
          ? <StatusUnknownState className="shell-v2-project-state" running={railProject.running} />
          : <LiveProjectState className="shell-v2-project-state" state={railProject.state} />)}
        {railProject && !statusUnknown && railProject.state !== "asleep" && <WorkingSignal running={railProject.running} labelled testId="header-working-signal" />}
      </>}
    </div>
    {effectiveWork && !cockpit && !projectOneChat && <button type="button" className="shell-v2-link" data-testid="shell-v2-open-card-lane" onClick={() => open(effectiveWork.lane, effectiveWork.project)}>Open lane</button>}
    {attention.canDecide && <ShellV2Decide count={decideCount} unreadable={attention.unreadable} incomplete={attention.incomplete} onDecide={() => (onDecide ? onDecide() : openDecideAt())} />}
    {!cockpit && controllerFlip}
    {!cockpit && revert}
    {cockpit?.exposure && <div className="shell-v2-exposure">{cockpit.exposure}</div>}
    <ShellV2TransportBar key={`transport:${project?.id ?? ""}`} project={project} status={feed.status} error={feed.error}
      owner={owner} cockpit={!!cockpit}>
      {owner && <HoldControls targets={targets} resolve={targetsFor} onDone={feed.refresh} request={holdRequest} placement={cockpit ? "transport" : undefined} />}
    </ShellV2TransportBar>
    {owner && !cockpit && <ShellV2TryMonitor key={`try-monitor:${project?.id ?? ""}`} projectId={project?.id ?? null} />}
    {onCockpit && <button type="button" onClick={onCockpit}>Back to Cockpit</button>}
    {!(cockpit && project) && <button type="button" className="shell-v2-link" onClick={onSettings}>Settings</button>}
    {!cockpit && classic}
    {!cockpit && <PlainToggle />}
  </header>;
  const navigate = cockpit && <details className="shell-v2-cockpit-menu" onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented || !event.currentTarget.open) return;
    event.stopPropagation();
    event.currentTarget.open = false;
    event.currentTarget.querySelector("summary")?.focus();
  }}>
    <summary>Navigate</summary>
    <div>
      {cockpit.navigation}
      {controllerFlip}
      {owner && <HoldControls targets={targets} resolve={targetsFor} onDone={feed.refresh} request={holdRequest} placement="menu" />}
      {project && <CrunchToggle key={`crunch:${project.id}`} teamId={project.id} variant="boring" />}
      {revert}
      {classic}
      <PlainToggle />
    </div>
  </details>;

  const frame = (stations: ReactNode) => (
    <section className="shell-v2-frame" data-testid="shell-v2-frame" aria-label="Shell v2">
      <ChromeStrip active={liveGate.known && agentsRunning} needsYou={decideCount !== null && decideCount > 0} />
      {header}
      {stations}
    </section>
  );

  const featureRouteActive = skinOn
    && activeRoute?.kind === "feature"
    && !!activeRoute.featureKey
    && !(stationSelectionState[0] && stationSelectionState[0].routeId === activeRouteId);
  if (cockpit && project) return <><ShellV2StationStrip project={project} owner={owner} direction={direction} directionRequested={directionRequested}
    onDirectionOpened={directionOpened} openAttention={openAttention} selectionState={stationSelectionState} hiddenByDecideState={stationHiddenState} overview={overview} overviewRequest={overviewRequest} navGen={navGen} mockBar={mockBar} onStationOpen={onStationOpen} onExitOverview={cockpit.onExitOverview} renderCockpit={(tabs, station, stationId, stationHidden) => <>
    {attention.observers}
    {skinOn ? tabs : frame(<div className="shell-v2-station-bar">{tabs}{navigate}</div>)}
    <main ref={cockpit.mainRef} tabIndex={-1} className="boring-main" data-testid="boring-main">
      {cockpit.banners}
      {stationId !== "timeline" && !featureRouteActive && (pending.error || !pending.complete) && (
        <p className="home-mock-feed-note" role="status" data-testid="shell-v2-proposals-incomplete" data-last-complete-at={pending.lastCompleteAt === null ? undefined : String(pending.lastCompleteAt)}>
          <span>{pending.error
            ? formatProposalsErrorNote(pending.lastCompleteAt, Date.now(), { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })
            : formatIncompleteProposalsNote(resolveSkippedLaneLabels(pending.skippedLanes, projectViews), pending.lastCompleteAt, Date.now(), { knownCount: pending.freshCount, hasStaleRows: pending.hasStaleRows })}</span>
          <button type="button" className="mock-t" onClick={pending.refresh}>Retry proposals</button>
        </p>
      )}
      <ShellV2CockpitGrid projectId={project.id} owner={owner} right={right}
        station={featureRouteActive && activeRoute?.featureKey
          ? <div className="shell-v2-feature-host" hidden={stationHidden || undefined}>
              <MockWindowFrame
                title={`Feature${project.name ? `: ${project.name}` : ""}`}
                testId="feature-detail-frame"
                className="fd-mock-frame"
              >
                <FeatureDetailView project={project.id} projectName={project.name} featureKey={activeRoute.featureKey}
                  onBack={() => openAgent("station:timeline")} onOpenTry={() => openAgent("station:try")} onOpenAgent={id => openAgent(id)} />
              </MockWindowFrame>
            </div>
          : station}
        stationId={featureRouteActive ? "feature" : stationId}
        stationHidden={stationHidden} overview={cockpit.overview}
        rail={<ShellV2ProjectRail projects={railProjects} decideCount={attention.total} decideUnreadable={attention.unreadable} decideIncomplete={attention.incomplete} folders={projectFolders} activeId={project?.id ?? null} onProject={onProject} onNewProject={onNewProject} onSettings={onSettings} onDecide={onDecide} variant="cockpit" />}
        status={feed.status} error={feed.error} lanes={cockpit.lanes} onOpenLane={onOpenLane} proposal={proposal} openAttention={openAttention}
        onRefresh={() => { pending.refresh(); feed.refresh(); }}
        more={<ShellV2NeedsMore queue={direction} onOpen={openAttention} />} />
      {/* idea-3424: answer notices with no answer surface mounted; in flow under the grid, so they cover nothing */}
      <AnswerNoticeDock />
    </main>
  </>} />{oneChat}</>;

  return <><>{attention.observers}
    {homeRail && <div className="shell-v2-home-rail"><ShellV2ProjectRail projects={railProjects} decideCount={attention.total} decideUnreadable={attention.unreadable} decideIncomplete={attention.incomplete} folders={projectFolders} activeId={project?.id ?? null} onProject={onProject} onNewProject={onNewProject} onSettings={onSettings} onDecide={onDecide} variant={skinOn ? "cockpit" : undefined} /></div>}
    {skinOn
      ? <ShellV2StationStrip project={project} owner={owner} direction={direction} directionRequested={directionRequested}
          onDirectionOpened={directionOpened} openAttention={openAttention} selectionState={stationSelectionState} hiddenByDecideState={stationHiddenState} overview={overview} overviewRequest={overviewRequest} navGen={navGen} mockBar={mockBar} onNeedsProject={onNeedsProject} onStationOpen={onStationOpen} />
      : frame(<ShellV2StationStrip project={project} owner={owner} direction={direction} directionRequested={directionRequested}
          onDirectionOpened={directionOpened} openAttention={openAttention} selectionState={stationSelectionState} hiddenByDecideState={stationHiddenState} overview={overview} overviewRequest={overviewRequest} navGen={navGen} />)}{right}{skinOn && <ShellV2PageChatSplitter />}{!skinOn && navigate}</>{oneChat}</>;
}
