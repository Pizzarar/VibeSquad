// Feature detail page (docs/PLAN_FINAL_MOCK_1222.md, Block B3, mock 03-feature).
// Opened via route `feature:<key>` (from Timeline "Open feature" or Decide "The feature").
// Strictly reuses featureDetailLogic + featureTimelineLogic + featureTimelineTiming + SchedulerStatus — no new server fields.
// Sections without real data (e.g. "Done when" checklist, diagram, cost split) are omitted.
import { useEffect, useMemo, useState } from "react";
import { buildFeatureDetailModel, FEATURE_STAGES } from "./featureDetailLogic.ts";
import type { FeatureAgentBadge } from "./featureTimelineTiming.ts";
import { usePendingPromises } from "./ShellV2PromiseTrack.tsx";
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

function useFeatureScheduler(projectId: string) {
  const [state, setState] = useState<{ status: SchedulerStatus | null; error: boolean; loadedAt: number | null; loading: boolean }>({
    status: null,
    error: false,
    loadedAt: null,
    loading: true,
  });
  useEffect(() => {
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
    const onReturn = dedupedLoader(load);
    onReturn();
    const timer = window.setInterval(load, 30_000);
    const stopListening = listenTabReturn(onReturn);
    const onChanged = () => void load();
    window.addEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    return () => {
      current = false;
      window.clearInterval(timer);
      stopListening();
      window.removeEventListener(SCHEDULER_CHANGED_EVENT, onChanged);
    };
  }, [projectId]);
  return state;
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
  const view = useStationProject(project);
  const scheduler = useFeatureScheduler(project);
  const pending = usePendingPromises(project ? [project] : []);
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

  const askOverlord = () => {
    if (!overlord) return;
    prefillOverlordChat(overlord.id, model.askContext);
  };

  const hasLeft = !!model.planText;
  const hasRight = model.workers.length > 0 || model.events.length > 0 || !!model.spend || !!model.touches;
  const loading = scheduler.loading && !scheduler.status;
  const rampTitle = model.found ? `Feature: ${model.title}` : `Feature${projectName ? `: ${projectName}` : ""}`;

  return (
    <section
      className="fd-win mock-win"
      data-testid="feature-detail"
      data-feature-key={featureKey}
      aria-label={rampTitle}
    >
      <div className="mock-ramp fd-ramp">
        <span className="mock-px fd-ramp-title" title={rampTitle}>{rampTitle}</span>
        <div className="mock-win-btns" aria-hidden="true">
          <span className="mock-win-btn-min" />
          <span className="mock-win-btn-max" />
          <span className="mock-win-btn-close" />
        </div>
      </div>

      <div className="fd-subbar">
        <div className="fd-subbar-left">
          <button
            type="button"
            className="mock-t"
            data-testid="fd-back"
            onClick={onBack}
          >
            ◀ Timeline
          </button>
          <button
            type="button"
            className="mock-t"
            data-testid="fd-ask-overlord"
            disabled={!overlord}
            title={overlord ? "Prefill Overlord chat (does not send)" : "Start Overlord to ask in chat"}
            onClick={askOverlord}
          >
            Ask Overlord
          </button>
        </div>
        {model.found && model.waveNumber !== null && (
          <span className="fd-wave" data-testid="fd-wave">Wave {model.waveNumber}</span>
        )}
      </div>

      <div className="fd-body">
        {loading && !model.found ? (
          <div className="fd-empty" data-testid="fd-loading">
            <p>Loading feature…</p>
          </div>
        ) : !model.found ? (
          <div className="fd-empty" data-testid="fd-not-found">
            <p>This feature is no longer in the timeline.</p>
            <button type="button" className="mock-b2" onClick={onBack}>Back to Timeline</button>
          </div>
        ) : (
          <>
            <header className="fd-hero">
              <div className="fd-hero-copy">
                <h1 className="fd-title" data-testid="fd-title">{model.title}</h1>
                <p className="fd-subtitle" data-testid="fd-subtitle">{model.subtitle}</p>
              </div>
              {model.canTryEarly && onOpenTry && (
                <button
                  type="button"
                  className="mock-b1 fd-try-btn"
                  data-testid="fd-try-btn"
                  onClick={onOpenTry}
                >
                  {model.tryLabel}
                </button>
              )}
            </header>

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

            {(hasLeft || hasRight) && (
              <div className={`fd-grid${hasLeft && hasRight ? "" : " fd-grid-single"}`}>
                {hasLeft && (
                  <div className="fd-col-left">
                    {model.planText && (
                      <section className="fd-section" aria-labelledby="fd-sec-plan" data-testid="fd-plan">
                        <div className="fd-sec-head">
                          <h2 id="fd-sec-plan" className="mock-px">The plan</h2>
                          <span className="mock-rule" aria-hidden="true" />
                        </div>
                        <p className="fd-prose">{model.planText}</p>
                      </section>
                    )}
                  </div>
                )}

                {hasRight && (
                  <div className="fd-col-right">
                    {model.workers.length > 0 && (
                      <section className="fd-section" aria-labelledby="fd-sec-onit" data-testid="fd-on-it">
                        <div className="fd-sec-head">
                          <h2 id="fd-sec-onit" className="mock-px">On it now</h2>
                          <span className="mock-rule" aria-hidden="true" />
                        </div>
                        <ul className="fd-workers">
                          {model.workers.map(w => (
                            <li key={w.id} className="fd-worker">
                              <img
                                className="fd-mascot"
                                data-frozen={w.frozen || undefined}
                                src={mascotSrcFor(w.role, light)}
                                alt=""
                                width={48}
                                height={48}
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
                      </section>
                    )}

                    {model.events.length > 0 && (
                      <section className="fd-section" aria-labelledby="fd-sec-sofar" data-testid="fd-so-far">
                        <div className="fd-sec-head">
                          <h2 id="fd-sec-sofar" className="mock-px">So far</h2>
                          <span className="mock-rule" aria-hidden="true" />
                        </div>
                        <ol className="fd-events">
                          {model.events.map((ev, i) => (
                            <li key={`${ev.ts}-${i}`} className="fd-event">
                              <time dateTime={new Date(ev.ts).toISOString()}>{ev.timeLabel}</time>
                              <span>{ev.text}</span>
                            </li>
                          ))}
                        </ol>
                      </section>
                    )}

                    {model.spend && (
                      <section className="fd-section" aria-labelledby="fd-sec-cost" data-testid="fd-cost">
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
                    )}

                    {model.touches && (
                      <section className="fd-section" aria-labelledby="fd-sec-touches" data-testid="fd-touches">
                        <div className="fd-sec-head">
                          <h2 id="fd-sec-touches" className="mock-px">What it touches</h2>
                          <span className="mock-rule" aria-hidden="true" />
                        </div>
                        <dl className="fd-touches-dl">
                          {model.touches.lanes.length > 0 && (
                            <>
                              <dt>Lanes</dt>
                              <dd>{model.touches.lanes.join(", ")}</dd>
                            </>
                          )}
                          {model.touches.waitsFor.length > 0 && (
                            <>
                              <dt>Waits for</dt>
                              <dd>{model.touches.waitsFor.join(", ")}</dd>
                            </>
                          )}
                          {model.touches.holdsUp.length > 0 && (
                            <>
                              <dt>Holds up</dt>
                              <dd>{model.touches.holdsUp.join(", ")}</dd>
                            </>
                          )}
                        </dl>
                      </section>
                    )}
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
