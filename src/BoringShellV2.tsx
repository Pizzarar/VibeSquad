// Shell v2 frame (PLAN_DESK_SHELL_V2 U3). A frame over the same data and routes as Classic: it renders a
// header (mascot slot, project, one-tap Hold, Back to Classic) and the full-width Promise track between
// the station bar and the workspace. Flipping it reads and writes one localStorage key and nothing else.
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { StudioLaneStages } from "./laneStage";
import { useShellV2Workspace } from "./shellV2Workspace";
import { ShellV2TransportBar } from "./ShellV2TransportBar";
import {
  applyPlain, holdTargets, parseSchedulerStatus, PLAIN_EVENT, promiseTrack, readShell, revertConfirmText, revertLabel, revertNote,
  revertProjectToClassic, revertState, SCHEDULER_STATUS_PATH, SHELL_EVENT, writeShell, type HoldRequest, type HoldScope, type HoldTarget, type SchedulerStatus, type SchedulerWork, type ShellMode,
} from "./shellV2Logic";
import { applyControllerRevert, refreshTeams, snapshotTeams, TEAMS, useTeams } from "./teams";
import "./boringShellV2.css";

const subscribeShell = (notify: () => void) => {
  window.addEventListener(SHELL_EVENT, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(SHELL_EVENT, notify);
    window.removeEventListener("storage", notify);
  };
};

export function useShellMode(): [ShellMode, (mode: ShellMode) => void, boolean] {
  return [useSyncExternalStore(subscribeShell, readShell, () => "classic" as const), writeShell, useShellV2Workspace()];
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
 * Anything else is a genuine failure; the rest still go out and the failures are reported together. */
async function send(requests: HoldRequest[]) {
  const failed: string[] = [];
  let skipped = 0;
  for (const { path, body } of requests) {
    try {
      const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) {
        const detail = await response.json().catch(() => null) as { error?: string } | null;
        // Only the scheduler's "work cannot be held" refusal on a Hold is a skip. Any other 409 (a Lift, or an authority refusal) is reported.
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

type Lifting = { scope: HoldScope; label: string; requests: HoldRequest[]; sig: string };
const liftSig = (t: HoldTarget) => JSON.stringify([t.held, t.label, t.lift]);

function HoldControls({ targets, resolve, onDone }: {
  targets: Record<HoldScope, HoldTarget>;
  /** Recomputes the targets from a fresh scheduler read. */
  resolve: (status: SchedulerStatus) => Record<HoldScope, HoldTarget>;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<HoldScope | null>(null);
  const [lifting, setLifting] = useState<Lifting | null>(null);
  const [error, setError] = useState<string | null>(null);
  const buttons = useRef<Partial<Record<HoldScope, HTMLButtonElement | null>>>({});
  const keep = useRef<HTMLButtonElement | null>(null);

  const refocus = useRef<HoldScope | null>(null);
  useEffect(() => { if (lifting) keep.current?.focus(); }, [lifting]);
  // The busy state disables the focused button, which drops focus to BODY: once it is enabled again, put focus back on it.
  useEffect(() => {
    if (busy !== null || !refocus.current) return;
    const button = buttons.current[refocus.current];
    refocus.current = null;
    if (button && (!document.activeElement || document.activeElement === document.body)) button.focus();
  }, [busy]);
  // The confirmation is about the target it opened on. If the selection, project or held state moves, it closes.
  useEffect(() => {
    if (lifting && liftSig(targets[lifting.scope]) !== lifting.sig) setLifting(null);
  }, [lifting, targets]);
  const closeLift = () => {
    const scope = lifting?.scope;
    setLifting(null);
    if (scope) buttons.current[scope]?.focus();
  };
  const run = async (scope: HoldScope, requests: HoldRequest[], verb: string) => {
    setBusy(scope);
    setError(null);
    try {
      // Hold Lane acts on the lane as the scheduler has it now, not as the last poll had it.
      const list = scope === "lane" && verb === "Hold" ? resolve(await readStatusNow()).lane.place : requests;
      if (!list.length) throw new Error("nothing left to hold");
      await send(list);
    } catch (e) {
      setError(`${verb} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
      onDone();
      refocus.current = scope;
    }
  };
  return (
    <div className="shell-v2-hold" role="group" aria-label="Hold" data-testid="shell-v2-hold"
      onKeyDown={event => { if (event.key === "Escape" && lifting) { event.stopPropagation(); closeLift(); } }}>
      <span className="shell-v2-hold-title" aria-hidden="true">Hold</span>
      {SCOPES.map(({ scope, noun }) => {
        const t = targets[scope];
        const lane = scope === "lane";
        const name = t.held ? `Lift hold: ${noun}` : lane ? "Hold lane cards now" : `Hold ${noun}`;
        return (
          <button type="button" key={scope} ref={node => { buttons.current[scope] = node; }} className="shell-v2-hold-button"
            data-testid={`shell-v2-hold-${scope}`} data-held={t.held || undefined} aria-pressed={t.held}
            aria-label={`${name} (${t.label})`} aria-expanded={t.held ? lifting?.scope === scope : undefined}
            title={t.disabled ?? (t.held ? `${t.label} is held. Lifting asks first.`
              : lane ? `Holds the cards in ${t.label} that exist right now. Work queued later is not held.` : `Hold ${t.label} now`)}
            disabled={!!t.disabled || busy !== null}
            // Placing is instant. Lifting opens the confirmation below, bound to what it shows.
            onClick={() => (t.held
              ? setLifting(lifting?.scope === scope ? null : { scope, label: t.label, requests: t.lift, sig: liftSig(t) })
              : void run(scope, t.place, "Hold"))}>
            {t.held ? `${noun} held` : noun}
          </button>
        );
      })}
      {lifting && (
        <div className="shell-v2-lift" role="alertdialog" aria-label={`Lift hold on ${lifting.label}`} data-testid="shell-v2-lift-confirm">
          <span>Lift the hold on {lifting.label}? Work can start again.</span>
          <button type="button" data-testid="shell-v2-lift-yes" onClick={() => { const l = lifting; closeLift(); void run(l.scope, l.requests, "Lift"); }}>Lift hold</button>
          <button type="button" ref={keep} data-testid="shell-v2-lift-no" onClick={closeLift}>Keep held</button>
        </div>
      )}
      {error && <span className="shell-v2-hold-error" role="alert">{error}</span>}
    </div>
  );
}

/**
 * One Chat W2-6: "Revert project controller…" puts every lane of the project back to classic (server W2-1 revert-all).
 * Not the shell toggle ("Back to Classic"): this changes the project's settings for every lane, so it asks first,
 * stating the lane count and the effect, like the Hold lift.
 */
function RevertToClassic({ project }: { project: { id: string; name: string } }) {
  useTeams();
  const team = TEAMS.find(t => t.id.toLowerCase() === project.id.toLowerCase());
  const { count, enabled, title } = revertState(team, project.name);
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
  const closeNote = () => { setNote(null); if (trigger.current && !trigger.current.disabled) trigger.current.focus(); };
  // The confirmation is about the count it showed: if the count changes under it, it closes rather than act on a stale number.
  useEffect(() => { if (confirming && confirming.count !== count) { setConfirming(null); trigger.current?.focus(); } }, [confirming, count]);
  const close = () => { setConfirming(null); trigger.current?.focus(); };
  const run = async () => {
    setConfirming(null);
    setBusy(true);
    setNote(null);
    refocus.current = true;
    try {
      const result = await revertProjectToClassic(project.id, { revision: () => snapshotTeams().revision, refresh: refreshTeams });
      if (result.ok) {
        if (result.revision) applyControllerRevert(project.id, result.revision);
        setNote({ text: revertNote(result), error: false });
      } else setNote({ text: `Revert failed: ${result.error}`, error: true });
      // Best effort: a failed re-read keeps the note above (e.g. "changed, check the latest") and sends nothing.
      try { await refreshTeams(); } catch { /* the note already says what happened */ }
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="shell-v2-revert" data-testid="shell-v2-revert" aria-busy={busy || undefined}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        if (confirming) { event.stopPropagation(); close(); } else if (note) { event.stopPropagation(); closeNote(); }
      }}>
      <button type="button" ref={trigger} className="shell-v2-revert-button" data-testid="shell-v2-revert-classic" data-count={count}
        disabled={busy || !enabled} aria-expanded={confirming ? true : false} aria-haspopup="dialog" title={title}
        onClick={() => { setNote(null); setConfirming(confirming ? null : { count }); }}>
        {busy ? "Reverting…" : revertLabel(count)}
      </button>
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
          <span id={effectId} data-testid="shell-v2-revert-effect">{revertConfirmText(project.name, confirming.count)}</span>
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

export function BoringShellV2({ project, laneId, laneName, laneLabel, projectLabel, owner, feed, stages, workspace, selected, work, setSelected, onOpenLane, onClassic }: {
  project: { id: string; name: string } | null;
  /** The lane on screen, when it is a real lane (not a Desk slot). */
  laneId: string | null;
  laneName: string | null;
  laneLabel: (projectId: string, laneId: string) => string;
  projectLabel?: (projectId: string) => string;
  owner: boolean;
  feed: SchedulerFeed;
  stages: StudioLaneStages | null;
  workspace: boolean;
  selected: string | null;
  work: SchedulerWork | null;
  setSelected: (id: string | null) => void;
  onOpenLane: (projectId: string, laneId: string) => void;
  onClassic: () => void;
}) {
  const track = promiseTrack(feed.status, project?.id ?? null, stages);
  const targetsFor = (status: SchedulerStatus | null) => holdTargets(status, {
    projectId: project?.id ?? null, projectName: project?.name, laneId, laneName, workId: work?.workId ?? null,
  });
  const targets = targetsFor(feed.status);
  const projectHeld = targets.all.held;
  const scope = project?.name ?? "all projects";
  const open = (lane: string, projectId = project?.id) => { if (projectId) onOpenLane(projectId, lane); };
  const empty = track.total === 0;
  const loadError = owner && feed.error && !feed.status;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [focusAction, setFocusAction] = useState(false);
  const pickerToggle = useRef<HTMLButtonElement | null>(null);
  const pickerList = useRef<HTMLUListElement | null>(null);
  const typed = useRef({ text: "", at: 0 });
  const frame = useRef<HTMLElement | null>(null);
  // Opening the list puts focus on the selected card (or the first one); picking a card moves focus to its actions.
  useEffect(() => {
    typed.current = { text: "", at: 0 };
    if (!pickerOpen) return;
    const items = [...(pickerList.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    (items.find(item => item.getAttribute("aria-pressed") === "true") ?? items[0])?.focus();
  }, [pickerOpen]);
  useEffect(() => {
    if (!focusAction || !work) return;
    const target = frame.current?.querySelector<HTMLButtonElement>('[data-testid="shell-v2-hold-card"]:not(:disabled)')
      ?? frame.current?.querySelector<HTMLButtonElement>('[data-testid="shell-v2-open-card-lane"]');
    target?.focus();
    setFocusAction(false);
  }, [focusAction, work]);
  const onPickerKey = (event: React.KeyboardEvent) => {
    if (!pickerOpen) return;
    if (event.key === "Escape") { event.stopPropagation(); setPickerOpen(false); pickerToggle.current?.focus(); return; }
    const items = [...(pickerList.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0 || event.ctrlKey || event.metaKey || event.altKey) return;
    let next = -1;
    if (event.key === "ArrowDown") next = Math.min(items.length - 1, at + 1);
    else if (event.key === "ArrowUp") next = Math.max(0, at - 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else if (event.key === "PageDown") next = Math.min(items.length - 1, at + 10);
    else if (event.key === "PageUp") next = Math.max(0, at - 10);
    else if (event.key.length === 1) {
      // Type to find: letters typed in quick succession extend the prefix; the search starts after the focused row.
      const now = Date.now();
      const live = now - typed.current.at < 800;
      const text = (live ? typed.current.text : "") + event.key.toLowerCase();
      const names = items.map(item => item.querySelector(".shell-v2-picker-name")?.textContent?.toLowerCase() ?? "");
      const from = text.length > 1 ? at : at + 1;
      next = [...names.keys()].map(i => (i + from) % names.length).find(i => names[i].startsWith(text)) ?? -1;
      // A Space that cannot extend a matching search stays the native button activation.
      if (event.key === " " && (!live || next < 0)) return;
      typed.current = { text, at: now };
    } else return;
    event.preventDefault();
    if (next >= 0) items[next].focus();
  };
  const cards = (feed.status?.work ?? []).filter(w => (!project || w.project.toLowerCase() === project.id.toLowerCase()) && w.state !== "done");
  return (
    <section ref={frame} className="shell-v2-frame" data-testid="shell-v2-frame" aria-label="Shell v2">
      <header className="shell-v2-header">
        <span className="shell-v2-slot-mascot" data-weird-slot="mascot" aria-hidden="true" />
        <span className="shell-v2-slot-mascot-more" data-weird-slot="mascot" aria-hidden="true" />
        <div className="shell-v2-title">
          <strong data-testid="shell-v2-project" title={scope}>{project?.name ?? "All projects"}</strong>
          <span className="shell-v2-sub" data-testid="shell-v2-selection" title={work ? `${work.nextAction?.trim() || work.workId} · ${work.lane}${project ? "" : ` · ${projectLabel?.(work.project) ?? work.project}`} · ${work.state}` : undefined}>
            {work ? `Card: ${work.nextAction?.trim() || work.workId} · ${laneLabel(work.project, work.lane)}${project ? "" : ` · ${projectLabel?.(work.project) ?? work.project}`} · ${work.state}`
              : laneName ? `Lane: ${laneName}` : "Shell v2 preview"}
          </span>
        </div>
        {work && <button type="button" className="shell-v2-link" data-testid="shell-v2-open-card-lane" onClick={() => open(work.lane, work.project)}>Open lane</button>}
        {/* Revert sits before Hold so the Hold group keeps its place next to Back to Classic, and its lift prompt stays clear of the track. */}
        {owner && project && <RevertToClassic key={project.id} project={project} />}
        <ShellV2TransportBar key={`transport:${project?.id ?? ""}`} project={project} status={feed.status} error={feed.error} owner={owner}>
          {owner && <HoldControls targets={targets} resolve={targetsFor} onDone={feed.refresh} />}
        </ShellV2TransportBar>
        <button type="button" className="shell-v2-classic" data-testid="shell-v2-back-classic" onClick={onClassic}>Back to Classic</button>
      </header>
      <div className="shell-v2-track" data-testid="shell-v2-track" data-empty={empty || undefined} data-compact-error={(workspace && loadError) || undefined}>
        <span className="shell-v2-slot-chrome" data-weird-slot="chrome" aria-hidden="true" />
        <div className="shell-v2-track-row">
          <h2 className="shell-v2-track-title">Promise track</h2>
          {empty ? (
            <div className="shell-v2-track-empty">
              <span className="shell-v2-slot-vignette" data-weird-slot="vignette" aria-hidden="true" />
              <span data-testid="shell-v2-track-empty">
                {!owner ? "Promise progress is shown to the owner."
                  : loadError ? "Could not load Promise progress."
                  : !feed.status ? "Loading Promise progress…"
                  : track.noAuthorizedWork ? `No authorized work in ${scope}` : `No scheduled work in ${scope} yet`}
                {track.exploring > 0 && ` · +${track.exploring} exploring`}
              </span>
              {loadError && <button type="button" className="shell-v2-link" onClick={feed.refresh}>Retry</button>}
            </div>
          ) : (
            <>
              <button type="button" className="shell-v2-summary" data-testid="shell-v2-track-summary" disabled={!track.jump || !project}
                title={track.jump && project ? `Open ${laneLabel(project.id, track.jump.lane)} (first blocked, running or held card)` : undefined}
                onClick={() => { if (track.jump) { setSelected(track.jump.workId); open(track.jump.lane); } }}>
                {track.summary}{projectHeld && " · all held"}{feed.error && " · not refreshed"}
              </button>
              <div className="shell-v2-picker" onKeyDown={onPickerKey}>
                <button type="button" ref={pickerToggle} className="shell-v2-link" data-testid="shell-v2-picker-toggle" aria-expanded={pickerOpen}
                  aria-controls="shell-v2-picker-list" onClick={() => setPickerOpen(!pickerOpen)}>Cards ({cards.length})</button>
                {pickerOpen && (
                  <ul id="shell-v2-picker-list" ref={pickerList} className="shell-v2-picker-list" data-testid="shell-v2-picker-list" aria-label="Unresolved Promise cards">
                    {cards.map(w => (
                      <li key={w.workId}>
                        <button type="button" data-testid="shell-v2-picker-item" data-state={w.state} aria-pressed={selected === w.workId}
                          onClick={() => { setSelected(w.workId); setPickerOpen(false); setFocusAction(true); }}>
                          <span className="shell-v2-picker-name">{w.nextAction?.trim() || w.promiseRef || w.workId}</span>
                          <span className="shell-v2-picker-meta">{project ? laneLabel(w.project, w.lane) : `${laneLabel(w.project, w.lane)} · ${w.project}`} · {w.state}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="shell-v2-segments" role="group" aria-label="Promise cards">
                {track.segments.map(segment => segment.workId ? (
                  <button type="button" key={segment.key} className="shell-v2-segment" data-tone={segment.tone} data-testid="shell-v2-segment"
                    aria-pressed={selected === segment.workId} aria-label={segment.title} title={segment.title}
                    onClick={() => setSelected(selected === segment.workId ? null : segment.workId)}><i aria-hidden="true" /></button>
                ) : (
                  <span key={segment.key} className="shell-v2-segment shell-v2-segment-fold" data-tone="done" title={segment.title}>{segment.count} done</span>
                ))}
              </div>
            </>
          )}
        </div>
        <span className="shell-v2-slot-stamp" data-weird-slot="stamp" aria-hidden="true" />
      </div>
    </section>
  );
}
