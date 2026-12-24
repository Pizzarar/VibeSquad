// Feature detail page (docs/PLAN_FINAL_MOCK_1222.md, Block B3, mock 03-feature).
// Opened via route `feature:<key>` (from Timeline "Open feature" or Decide "The feature").
// Strictly reuses featureDetailLogic + featureTimelineLogic + featureTimelineTiming + SchedulerStatus — no new server fields.
// The plan, "Done when" and Park / Resume come from featurePageActions.ts. Sections without real data (diagram, per-line
// passed/checking words, cost split) are omitted.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { buildFeatureDetailModel, FEATURE_STAGES, type FeatureLinkRef } from "./featureDetailLogic.ts";
import { parkControl, useFeaturePlan, useTryBuild, useParkAction, type ParkControl } from "./featurePageActions.ts";
import type { FeatureAgentBadge } from "./featureTimelineTiming.ts";
import { cancelPick, noteOrigin, pickOnTimeline } from "./featurePageBack.ts";
import { useOpenDecisions } from "./BoringDecisionDesk.tsx";
import { openDecideAt } from "./decideLink.ts";
import { formatEtTime } from "./featureTimelineTiming.ts";
import { featureTabId, openAgent } from "./panes.ts";
import { resolveTimelineDecideTarget } from "./ShellV2Timeline.tsx";
import { usePendingPromises } from "./ShellV2PromiseTrack.tsx";
import { useDeviceRole } from "./userName.ts";
import { useRunnerLink } from "./WorkingSignal.tsx";
import { liveness } from "./workingSignalLogic.ts";
import { useStationProject } from "./stations/project.ts";
import { skyZonesFor } from "./skyZonesLogic.ts";
import { prefillOverlordChat } from "./prefillOverlordChat.ts";
import { dedupedLoader, listenTabReturn } from "./tabReturn.ts";
import {
  parseSchedulerStatus,
  SCHEDULER_CHANGED_EVENT,
  SCHEDULER_STATUS_PATH,
  type SchedulerStatus,
} from "./shellV2Logic.ts";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame.tsx";
import "./featureDetail.css";

export { buildFeatureDetailModel, FEATURE_STAGES } from "./featureDetailLogic.ts";
export type { FeatureDetailModel, FeatureStageId, FeatureStageTone, FeatureTimelineEvent, FeatureWorkerItem } from "./featureDetailLogic.ts";

function mascotSrcFor(role: FeatureAgentBadge["role"], light: boolean): string {
  const theme = light ? "light" : "dark";
  if (role === "reviewer") return `/ui/shell-v2/mascot-reviewer-${theme}@2x.png`;
  if (role === "lead") return `/ui/shell-v2/mascot-art-spatial-${theme}@2x.png`;
  if (role === "buddy") return `/ui/shell-v2/mascot-ui-designer-${theme}@2x.png`;
  return `/ui/shell-v2/mascot-implementer-${theme}@2x.png`;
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

type FeatureSchedulerState = { status: SchedulerStatus | null; error: boolean; loadedAt: number | null; loading: boolean };
const NOT_LOADED: FeatureSchedulerState = { status: null, error: false, loadedAt: null, loading: true };

/** Owner-only read: the server refuses other devices, so nothing is requested while `active` is false. */
function useFeatureScheduler(projectId: string, active: boolean) {
  const [state, setState] = useState<FeatureSchedulerState>(NOT_LOADED);
  const loadRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!active) {
      setState(NOT_LOADED);
      return;
    }
    let current = true;
    let revision = 0;
    const load = async () => {
      const at = ++revision;
      try {
        const url = projectId ? `${SCHEDULER_STATUS_PATH}?project=${encodeURIComponent(projectId)}` : SCHEDULER_STATUS_PATH;
        const response = await fetch(url, { cache: "no-store" });
        const status = response.ok ? parseSchedulerStatus(await response.json()) : null;
        if (!status) throw new Error("Could not load scheduler status");
        if (current && at === revision) setState({ status, error: false, loadedAt: Date.now(), loading: false });
      } catch {
        if (current && at === revision) setState(prev => ({ ...prev, error: true, loading: false }));
      }
    };
    loadRef.current = () => void load();
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    const onChanged = () => void load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      current = false;
      loadRef.current = null;
      window.clearInterval(timer);
      stopListening();
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [projectId, active]);
  // Retry goes straight to `load`: dedupedLoader drops calls made within a second of the last one.
  const reload = useCallback(() => {
    if (!loadRef.current) return;
    setState(prev => ({ ...prev, loading: true }));
    loadRef.current();
  }, []);
  return { ...state, reload };
}

const EVENTS_SHOWN = 8;
const WORKERS_SHOWN = 4;

/** "A, B and C", each opening its own Feature page. */
function FeatureLinks({ items }: { items: readonly FeatureLinkRef[] }) {
  return <>{items.map((item, i) => (
    <span key={item.key}>
      {i > 0 && (i === items.length - 1 ? " and " : ", ")}
      <button type="button" className="fd-link" onClick={() => openAgent(featureTabId(item.key))}>{item.name}</button>
    </span>
  ))}</>;
}

export function FeatureDetailView({
  project,
  projectName,
  featureKey,
  onBack,
  onOpenTry,
  onOpenAgent,
}: {
  project: string;
  projectName: string;
  featureKey: string;
  onBack: () => void;
  onOpenTry?: () => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const inMockFrame = useStationMockFrame();
  const view = useStationProject(project);
  // "owner" until the first health answer, so a phone or read-only device can switch away from it later.
  const owner = useDeviceRole() === "owner";
  const scheduler = useFeatureScheduler(project, owner);
  const pending = usePendingPromises(owner && project ? [project] : []);
  const link = useRunnerLink();
  const light = useLightTheme();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const gate = liveness(link, !!scheduler.status && !scheduler.error);
  const overlord = skyZonesFor(view).overlord.member?.agent;

  const model = useMemo(
    () => buildFeatureDetailModel({
      featureKey,
      projectId: project,
      status: scheduler.status,
      pending: pending.rows,
      view,
      now,
      live: gate.known,
    }),
    [featureKey, project, scheduler.status, pending.rows, view, now, gate.known],
  );

  const planState = useFeaturePlan(project, model.proposalId, model.proposalRevision);
  const sameText = (a: string, b: string) => a.trim().toLowerCase().replace(/[.!?]+$/, "") === b.trim().toLowerCase().replace(/[.!?]+$/, "");
  const recordedPlan = (planState.plan?.plan ?? []).filter(line => !sameText(line, model.title));
  const planLines = recordedPlan.length ? recordedPlan : model.planText ? [model.planText] : [];
  const doneWhen = planState.plan?.doneWhen ?? [];

  const control = useMemo(
    () => (scheduler.error ? null : parkControl(scheduler.status, project, model.workIds)),
    [scheduler.error, scheduler.status, project, model.workIds],
  );
  const park = useParkAction(project, model.workIds, featureKey);
  // The feature whose failed load was retried: a second failure must read differently, or Retry looks dead.
  const [retried, setRetried] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ key: string; control: ParkControl } | null>(null);
  // The question goes away by itself when the feature or its state changes under it.
  const asking = asked && asked.key === featureKey && control?.action === asked.control.action ? asked.control : null;
  const parkBtnRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) confirmRef.current?.focus(); }, [asking]);
  const closeAsk = () => { setAsked(null); parkBtnRef.current?.focus(); };
  const parkWord = control?.action === "resume" ? "Resume" : "Park";

  const openDecisions = useOpenDecisions();
  const tryBuild = useTryBuild(project, owner && model.canTryEarly);
  // "Try it early" with nothing built opens an empty page, so it is shown switched off instead. "Ready to try" always keeps its button.
  const showTry = model.canTryEarly && !!onOpenTry && (tryBuild.build !== null || !tryBuild.known || model.stageId === "try-it");

  // Several lists can be opened in full; each choice belongs to the feature on screen.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const isOpen = (list: string) => opened.has(`${featureKey}|${list}`);
  const toggleList = (list: string) => setOpened(prev => {
    const next = new Set(prev);
    if (!next.delete(`${featureKey}|${list}`)) next.add(`${featureKey}|${list}`);
    return next;
  });
  const moreButton = (list: string, total: number, shown: number) => total > shown && (
    <button type="button" className="mock-t fd-more" data-testid={`fd-more-${list}`} aria-expanded={isOpen(list)} onClick={() => toggleList(list)}>
      {isOpen(list) ? "Show fewer" : `Show all ${total}`}
    </button>
  );

  // Read during the first draw for this feature: the app writes the page's own address right after it.
  const origin = useMemo(() => noteOrigin(featureKey), [featureKey]);
  const goBack = () => { if (origin) window.history.back(); else onBack(); };
  const backLabel = origin?.label ?? "Timeline";
  const backText = backLabel === "Back" ? "Go back" : `Back to ${backLabel}`;
  useEffect(() => {
    cancelPick();
    return () => pickOnTimeline(featureKey);
  }, [featureKey]);
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.repeat) return;
      const at = document.activeElement;
      // Only while the keyboard is on this page or nowhere: Esc in the chat, a menu or a dialog is theirs.
      if (at && at !== document.body && !at.closest('[data-testid="feature-detail"], [data-testid="feature-detail-frame"]')) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"], details.shell-v2-cockpit-menu[open]')) return;
      e.preventDefault();
      goBackRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const openDecide = () => {
    const target = model.holdUp?.decide;
    openDecideAt(target ? resolveTimelineDecideTarget(target, {
      project, openDecisions, pending: pending.rows, work: scheduler.status?.work ?? [], view: view ?? undefined, now,
    }) : undefined);
  };
  const askWhatHappened = () => {
    if (overlord) prefillOverlordChat(overlord.id, `What happened with "${model.title}"? ${model.subtitle}`.trim());
  };

  const askOverlord = () => {
    if (!overlord) return;
    prefillOverlordChat(overlord.id, model.askContext);
  };

  const planSection = planLines.length > 0 ? (
    <section key="plan" className="fd-section" aria-labelledby="fd-sec-plan" data-testid="fd-plan">
      <div className="fd-sec-head">
        <h2 id="fd-sec-plan" className="mock-px">The plan</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      {planLines.map((line, i) => <p key={i} className="fd-prose">{line}</p>)}
    </section>
  ) : planState.error ? (
    <p key="plan" className="fd-quiet" data-testid="fd-plan-error">Couldn't load the plan. It will try again when you come back to this page.</p>
  ) : null;

  const doneSection = doneWhen.length > 0 ? (
    <section key="done" className="fd-section" aria-labelledby="fd-sec-done" data-testid="fd-done-when">
      <div className="fd-sec-head">
        <h2 id="fd-sec-done" className="mock-px">Done when</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-done">
        {doneWhen.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
    </section>
  ) : null;

  const onItSection = model.workers.length > 0 ? (
    <section key="on-it" className="fd-section" aria-labelledby="fd-sec-onit" data-testid="fd-on-it">
      <div className="fd-sec-head">
        <h2 id="fd-sec-onit" className="mock-px">{model.workers.every(w => w.frozen) ? "Who was on it" : "On it now"}</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-workers">
        {(isOpen("workers") ? model.workers : model.workers.slice(0, WORKERS_SHOWN)).map(w => (
          <li key={w.id} className="fd-worker">
            <img
              className="fd-mascot"
              data-frozen={w.frozen || undefined}
              src={mascotSrcFor(w.role, light)}
              alt=""
              width={64}
              height={64}
            />
            <div className="fd-worker-meta">
              {onOpenAgent ? (
                <button type="button" className="fd-worker-name" onClick={() => onOpenAgent(w.id)}>
                  {w.label}
                </button>
              ) : (
                <strong className="fd-worker-name">{w.label}</strong>
              )}
              <span className="fd-worker-activity">{w.activity}</span>
            </div>
          </li>
        ))}
      </ul>
      {moreButton("workers", model.workers.length, WORKERS_SHOWN)}
    </section>
  ) : null;

  const madeSection = model.outputs.length > 0 ? (
    <section key="made" className="fd-section" aria-labelledby="fd-sec-made" data-testid="fd-made">
      <div className="fd-sec-head">
        <h2 id="fd-sec-made" className="mock-px">Made so far</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ul className="fd-made">
        {model.outputs.map((out, i) => (
          <li key={i}>
            <span>{out.text}</span>
            {out.timeLabel && <span className="fd-made-when">{out.timeLabel}</span>}
          </li>
        ))}
      </ul>
    </section>
  ) : null;

  const soFarSection = model.events.length > 0 ? (
    <section key="so-far" className="fd-section" aria-labelledby="fd-sec-sofar" data-testid="fd-so-far">
      <div className="fd-sec-head">
        <h2 id="fd-sec-sofar" className="mock-px">So far</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <ol className="fd-events">
        {(isOpen("events") ? model.events : model.events.slice(0, EVENTS_SHOWN)).map((ev, i) => (
          <li key={`${ev.ts}-${i}`} className="fd-event">
            <time dateTime={new Date(ev.ts).toISOString()}>{ev.timeLabel}</time>
            <span>{ev.text}</span>
          </li>
        ))}
      </ol>
      {moreButton("events", model.events.length, EVENTS_SHOWN)}
    </section>
  ) : null;

  const costSection = model.spend ? (
    <section key="cost" className="fd-section" aria-labelledby="fd-sec-cost" data-testid="fd-cost">
      <div className="fd-sec-head">
        <h2 id="fd-sec-cost" className="mock-px">Cost so far</h2>
        <span className="mock-rule" aria-hidden="true" />
        <strong className="fd-cost-val" data-testid="fd-cost-val">
          {model.spend.usdLabel ?? model.spend.tokensLabel}
        </strong>
      </div>
      {model.spend.usdLabel && model.spend.tokensLabel && (
        <p className="fd-cost-note">{model.spend.tokensLabel} tokens</p>
      )}
    </section>
  ) : null;

  const touchesSection = model.touches ? (
    <section key="touches" className="fd-section" aria-labelledby="fd-sec-touches" data-testid="fd-touches">
      <div className="fd-sec-head">
        <h2 id="fd-sec-touches" className="mock-px">What it touches</h2>
        <span className="mock-rule" aria-hidden="true" />
      </div>
      <p className="fd-prose fd-touches-text">
        {[
          model.touches.lanes.length > 0 && <span key="part">Part of {model.touches.lanes.join(", ")}.</span>,
          model.waitsFor.length > 0 && <span key="waits">Waits for <FeatureLinks items={model.waitsFor} />.</span>,
          model.holdsUp.length > 0 && <span key="holds"><FeatureLinks items={model.holdsUp} /> {model.holdsUp.length > 1 ? "wait" : "waits"} for this one.</span>,
        ].filter(Boolean).flatMap((part, i) => (i ? [" ", part] : [part]))}
      </p>
    </section>
  ) : null;

  const leftSections: ReactNode[] = [];
  const rightSections: ReactNode[] = [];
  if (planSection || doneSection) {
    if (planSection) leftSections.push(planSection);
    if (doneSection) leftSections.push(doneSection);
    if (madeSection) leftSections.push(madeSection);
    if (onItSection) rightSections.push(onItSection);
    if (soFarSection) rightSections.push(soFarSection);
    if (costSection) rightSections.push(costSection);
    if (touchesSection) rightSections.push(touchesSection);
  } else {
    const rest = [madeSection, onItSection, soFarSection, costSection, touchesSection].filter((s) => s !== null);
    if (rest.length <= 1) {
      leftSections.push(...rest);
    } else if (soFarSection) {
      if (madeSection) leftSections.push(madeSection);
      leftSections.push(soFarSection);
      if (onItSection) rightSections.push(onItSection);
      if (costSection) rightSections.push(costSection);
      if (touchesSection) rightSections.push(touchesSection);
      if (rightSections.length === 3 && touchesSection) {
        leftSections.push(rightSections.pop()!);
      }
    } else {
      const mid = Math.ceil(rest.length / 2);
      leftSections.push(...rest.slice(0, mid));
      rightSections.push(...rest.slice(mid));
    }
  }
  // A planned feature often has nothing recorded yet: say so instead of leaving the page blank under its steps.
  if (leftSections.length + rightSections.length === 0 && !model.holdUp) {
    leftSections.push(<p key="empty" className="fd-prose" data-testid="fd-empty">Nothing recorded for this one yet. Its plan, who is on it and the cost show up here once work starts.</p>);
  }
  const hasLeft = leftSections.length > 0;
  const hasRight = rightSections.length > 0;
  const loading = scheduler.loading && !scheduler.status;
  const rampTitle = model.found ? `Feature: ${model.title}` : `Feature${projectName ? `: ${projectName}` : ""}`;
  useStationFrameTitle(inMockFrame ? rampTitle : null);

  const subbar = (
      <div className="fd-subbar">
        <div className="fd-subbar-left">
          <button
            type="button"
            className="mock-t"
            data-testid="fd-back"
            title={backText}
            onClick={goBack}
          >
            ◀ {backLabel}
          </button>
          <button
            type="button"
            className="mock-t"
            data-testid="fd-ask-overlord"
            disabled={!overlord}
            title={overlord ? "Starts a message about this feature in the chat. You send it." : "Start Overlord to ask in chat"}
            onClick={askOverlord}
          >
            Ask Overlord
          </button>
          {model.found && control && (
            <button
              ref={parkBtnRef}
              type="button"
              className="mock-t"
              data-testid="fd-park"
              aria-disabled={park.busy || undefined}
              aria-expanded={!!asking}
              title={control.action === "resume" ? "Let work start on this again" : "Put this on hold and stop the agents on it"}
              onClick={() => { if (!park.busy) setAsked(asking ? null : { key: featureKey, control }); }}
            >
              {park.busy ? "Working…" : parkWord}
            </button>
          )}
        </div>
        {model.found && model.waveNumber !== null && (
          <span className="fd-wave" data-testid="fd-wave">Wave {model.waveNumber}</span>
        )}
      </div>
  );

  return (
    <section
      className={inMockFrame ? "fd-win" : "fd-win mock-win"}
      data-testid="feature-detail"
      data-feature-key={featureKey}
      aria-label={rampTitle}
    >
      {inMockFrame ? (
        <StationSubbar ownActions>{subbar}</StationSubbar>
      ) : (
        <>
          <div className="mock-ramp fd-ramp">
            <span className="mock-px fd-ramp-title" title={rampTitle}>{rampTitle}</span>
            <div className="mock-win-btns" aria-hidden="true">
              <span className="mock-win-btn-min" />
              <span className="mock-win-btn-max" />
              <span className="mock-win-btn-close" />
            </div>
          </div>
          {subbar}
        </>
      )}

      <div className="fd-body">
        {!owner ? (
          <div className="fd-empty" data-testid="fd-unavailable">
            <p>This feature is unavailable on this device. Only the owner's device can open it.</p>
            <button type="button" className="mock-b2" onClick={goBack}>{backText}</button>
          </div>
        ) : !model.found && scheduler.error && !scheduler.status ? (
          <div className="fd-empty" data-testid="fd-load-error">
            <p role="alert">{retried === featureKey && !scheduler.loading
              ? "Still couldn't load this feature. Check that VibeSquad is running, then try again."
              : "Couldn't load this feature."}</p>
            <button
              type="button"
              className="mock-b2"
              data-testid="fd-retry"
              aria-disabled={scheduler.loading || undefined}
              onClick={() => { if (!scheduler.loading) { setRetried(featureKey); scheduler.reload(); } }}
            >
              {scheduler.loading ? "Loading…" : "Retry"}
            </button>
          </div>
        ) : loading && !model.found ? (
          <div className="fd-empty" data-testid="fd-loading">
            <p>Loading feature…</p>
          </div>
        ) : !model.found ? (
          <div className="fd-empty" data-testid="fd-not-found">
            <p>This feature is no longer in the timeline.</p>
            <button type="button" className="mock-b2" onClick={goBack}>{backText}</button>
          </div>
        ) : (
          <>
            <header className="fd-hero">
              <div className="fd-hero-copy">
                <h1 className="fd-title" data-testid="fd-title">{model.title}</h1>
                <p className="fd-subtitle" data-testid="fd-subtitle">{model.subtitle}</p>
                {scheduler.error && (
                  <p className="fd-stale" role="status" data-testid="fd-stale">
                    Couldn't refresh.{scheduler.loadedAt ? ` This is from ${formatEtTime(scheduler.loadedAt)} ET.` : ""}
                    <button type="button" className="fd-link" aria-disabled={scheduler.loading || undefined}
                      onClick={() => { if (!scheduler.loading) scheduler.reload(); }}>{scheduler.loading ? "Checking…" : "Check again"}</button>
                  </p>
                )}
              </div>
              {model.canTryEarly && onOpenTry && !showTry && model.stageTone !== "done" && (
                <button type="button" className="mock-b2 fd-try-btn" data-testid="fd-try-none" disabled>No build to try yet</button>
              )}
              {showTry && (
                <button
                  type="button"
                  className="mock-b1 fd-try-btn"
                  data-testid="fd-try-btn"
                  title={tryBuild.build ? `Opens the newest build: ${tryBuild.build.label}` : undefined}
                  onClick={onOpenTry}
                >
                  {model.tryLabel}
                </button>
              )}
            </header>

            {asking && (
              <div
                className="fd-confirm"
                role="group"
                aria-labelledby="fd-confirm-text"
                data-testid="fd-park-confirm"
                onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); closeAsk(); } }}
              >
                <p id="fd-confirm-text">
                  {asking.action === "park"
                    ? "Park this feature? Any agent working on it is stopped, and nothing runs on it until you resume."
                    : `Resume this feature?${asking.reason ? ` It was put on hold: ${asking.reason}` : " Work can start on it again."}`}
                </p>
                <button
                  ref={confirmRef}
                  type="button"
                  className="mock-b1"
                  data-testid="fd-park-yes"
                  onClick={() => { closeAsk(); void park.run(asking); }}
                >
                  {asking.action === "park" ? "Yes, park it" : "Yes, resume"}
                </button>
                <button type="button" className="mock-b2" data-testid="fd-park-no" onClick={closeAsk}>Cancel</button>
              </div>
            )}
            <p className="fd-park-error" role="alert" data-testid="fd-park-error">{park.error}</p>

            <div className="fd-stages" role="group" aria-label="Feature progress" data-testid="fd-stages" data-stage={model.stageId}>
              {FEATURE_STAGES.map((step, i) => {
                const state = i < model.stageIndex ? "done" : i === model.stageIndex ? "current" : "future";
                const tone = state === "current" ? model.stageTone : state === "done" ? "done" : "future";
                return (
                  <div
                    key={step.id}
                    className="fd-stage"
                    data-state={state}
                    data-tone={tone}
                    aria-current={state === "current" ? "step" : undefined}
                  >
                    <span className="fd-stage-bar" aria-hidden="true" />
                    <span className="fd-stage-label">{step.label}</span>
                  </div>
                );
              })}
            </div>

            {model.holdUp && (
              <section className="fd-holdup" data-kind={model.holdUp.kind} aria-labelledby="fd-sec-holdup" data-testid="fd-holdup">
                <div className="fd-holdup-copy">
                  <h2 id="fd-sec-holdup">What's holding it up</h2>
                  <p>
                    {model.holdUp.text}
                    {model.holdUp.kind === "parked" && control?.action === "resume" && control.reason ? ` ${control.reason}` : ""}
                    {model.holdUp.waitsFor.length > 0 && <> Waits for <FeatureLinks items={model.holdUp.waitsFor} />.</>}
                  </p>
                </div>
                {model.holdUp.kind === "you" && (
                  <button type="button" className="mock-b1" data-testid="fd-go-decide" onClick={openDecide}>Go to Decide</button>
                )}
                {model.holdUp.kind === "stopped" && overlord && (
                  <button type="button" className="mock-b1" data-testid="fd-ask-what" onClick={askWhatHappened}>Ask what happened</button>
                )}
                {model.holdUp.kind === "parked" && control?.action === "resume" && !asking && (
                  <button type="button" className="mock-b1" data-testid="fd-holdup-resume" aria-disabled={park.busy || undefined}
                    onClick={() => { if (!park.busy) setAsked({ key: featureKey, control }); }}>Resume</button>
                )}
              </section>
            )}

            {(hasLeft || hasRight) && (
              <div className={`fd-grid${hasLeft && hasRight ? "" : " fd-grid-single"}`} data-testid="fd-grid">
                {hasLeft && (
                  <div className="fd-col-left" data-testid="fd-col-left">
                    {leftSections}
                  </div>
                )}

                {hasRight && (
                  <div className="fd-col-right" data-testid="fd-col-right">
                    {rightSections}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
