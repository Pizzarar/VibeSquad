// Floor: live per-project Timeline view.
// Pure rendering over buildFloorModel (src/floorLogic.ts).
// Zero Try buttons, zero jump-button rows, zero per-feature spend.
// One shared clock runs only while mounted, connected, and visible.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildFloorModel,
  diffStateSignatures,
  formatAccountFuelLine,
  type FloorChunk,
  type FloorInspectorTarget,
} from "./floorLogic";
import type { TimelineDecideTarget } from "./FeatureGantt";
import type { FeatureGroupsExtra } from "./featureGroups";
import type { FeatureTimelineTiming } from "./featureTimelineTiming";
import { homeLimitsRows } from "./homePortfolio";
import type { SchedulerStatus } from "./shellV2Logic";
import type { TeamView } from "./teams";
import type { TimelinePromise } from "./timelinePromiseLogic";
import { providerBoxes, USAGE_LIMITS_URL, type UsageLimits } from "./usageHelpers";
import "./floor.css";

export type FloorViewProps = {
  timing: FeatureTimelineTiming;
  groupsExtra?: FeatureGroupsExtra;
  status: SchedulerStatus | null;
  projectId: string;
  projectName: string;
  views: readonly TeamView[];
  promises?: readonly TimelinePromise[];
  disconnected: boolean;
  lastSyncedMs: number | null;
  canEdit: boolean;
  promiseSwitch?: ReactNode;
  onRetry?: () => void;
  onOpenFeature?: (featureKey: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenDecide?: (target?: TimelineDecideTarget) => void;
  onAskOverlord?: (text?: string) => void;
};

function useAccountFuel(now: number) {
  const [limits, setLimits] = useState<UsageLimits | null>(null);
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const load = async () => {
      try {
        const res = await fetch(USAGE_LIMITS_URL, { cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const json = (await res.json()) as UsageLimits;
        if (alive && Array.isArray(json?.providers)) setLimits(json);
      } catch {
        // Silently leave fuel blank when unavailable; never invent numbers.
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 60_000);
    return () => {
      alive = false;
      controller.abort();
      window.clearInterval(timer);
    };
  }, []);

  return useMemo(() => {
    if (!limits?.providers?.length) return null;
    const rows = homeLimitsRows(providerBoxes(limits.providers, now), 3);
    if (!rows.length) return null;
    return { rows, line: formatAccountFuelLine(rows) };
  }, [limits, now]);
}

function decideTargetFor(insp: FloorInspectorTarget): TimelineDecideTarget | undefined {
  if (insp.decideKind === "proposal" && insp.rowKey) {
    return { kind: "proposal", askId: insp.rowKey, key: insp.rowKey };
  }
  const item = insp.actionableItem;
  if (item?.kind === "held-work") {
    return { kind: "held-work", workId: item.id, askId: `held:${item.id}`, key: insp.rowKey ?? item.id };
  }
  if (item?.kind === "blocked-unit") {
    return { kind: "blocked-work", workId: item.id, askId: `blocked:${item.id}`, key: insp.rowKey ?? item.id };
  }
  if (item?.kind === "ask-agent") {
    return { askId: item.id, key: insp.rowKey ?? item.id };
  }
  if (insp.workId) return { workId: insp.workId, key: insp.rowKey ?? insp.workId };
  return undefined;
}

function ChunkStrip({ chunks }: { chunks: readonly FloorChunk[] }) {
  if (!chunks.length) return null;
  return (
    <div className="floor-chunks" aria-hidden="true">
      {chunks.map(ch => (
        <span key={ch.key} className={`floor-chunk state-${ch.state}`} title={ch.label}>
          {ch.state === "rework" && (
            <span className="floor-rework-badge">{`r${ch.reworkCount ?? 2}`}</span>
          )}
        </span>
      ))}
    </div>
  );
}

function mapColsClass(count: number): string {
  if (count <= 1) return "cols-1";
  if (count === 2) return "cols-2";
  if (count === 3) return "cols-3";
  if (count === 4) return "cols-4";
  if (count === 5) return "cols-5";
  return "cols-6";
}

export function FloorView({
  timing,
  groupsExtra,
  status,
  projectId,
  projectName,
  views,
  promises,
  disconnected,
  lastSyncedMs,
  canEdit,
  promiseSwitch,
  onRetry,
  onOpenFeature,
  onOpenAgent,
  onOpenDecide,
  onAskOverlord,
}: FloorViewProps) {
  // Single shared clock — runs ONLY while mounted, connected, and tab is visible.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") setNow(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [feedOpen, setFeedOpen] = useState(false);

  const model = useMemo(
    () =>
      buildFloorModel({
        timing,
        groupsExtra,
        status,
        projectId,
        views,
        promises,
        now,
        disconnected,
        lastSyncedMs,
      }),
    [timing, groupsExtra, status, projectId, views, promises, now, disconnected, lastSyncedMs],
  );

  // Brief highlight on real state change ONLY — never on first load or project switch.
  const prevSigsRef = useRef<Record<string, string> | null>(null);
  const prevProjectRef = useRef<string>(projectId);
  const [changedKeys, setChangedKeys] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (prevProjectRef.current !== projectId) {
      prevProjectRef.current = projectId;
      prevSigsRef.current = model.stateSignatures;
      setChangedKeys(new Set());
      return;
    }
    const prev = prevSigsRef.current;
    prevSigsRef.current = model.stateSignatures;
    if (!prev) return;
    const diff = diffStateSignatures(prev, model.stateSignatures);
    if (!diff.length) return;
    setChangedKeys(new Set(diff));
    const timer = window.setTimeout(() => setChangedKeys(new Set()), 900);
    return () => window.clearTimeout(timer);
  }, [projectId, model.stateSignatures]);

  // Clear selection when project changes.
  useEffect(() => {
    setSelectedKey(null);
    setFeedOpen(false);
  }, [projectId]);

  // Escape closes Inspector or Feed drawer.
  useEffect(() => {
    if (!selectedKey && !feedOpen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setSelectedKey(null);
        setFeedOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedKey, feedOpen]);

  const fuel = useAccountFuel(now);
  const inspector: FloorInspectorTarget | null = selectedKey ? model.inspectors[selectedKey] ?? null : null;
  const openInspector = (key: string) => {
    setFeedOpen(false);
    setSelectedKey(curr => (curr === key ? null : key));
  };

  const titleText = projectName ? `${projectName} · Floor` : "Floor";
  const showDetailOnTiles = model.mapTiles.length > 0 && model.mapTiles.length <= 12;
  const isDenseMap = model.mapTiles.length > 12;
  const showUnblock = model.unblock.length > 0;
  const showApprovedBand = model.approved.length > 0;
  const nextColsClass = model.nextUp.length >= 2 && model.isQuiet ? "cols-2" : "";
  const doneColsClass = model.finished.length >= 2 ? "cols-2" : "";

  const lampClass = disconnected
    ? "is-disconnected"
    : model.counts.blocked > 0 || model.counts.needs > 0
      ? "is-blocked"
      : model.counts.moving === 0
        ? "is-quiet"
        : "";

  return (
    <section
      className="floor-win"
      data-testid="floor-view"
      data-disconnected={disconnected ? "true" : undefined}
      data-quiet={model.isQuiet ? "true" : undefined}
      data-readonly={!canEdit ? "true" : undefined}
      aria-label={`${titleText}`}
    >
      {/* Slim header with account-wide fuel and existing view switch */}
      <header className="floor-head">
        <div className="floor-head-left">
          <span className="floor-title" data-testid="floor-title">{titleText}</span>
        </div>
        <div className="floor-head-right">
          {fuel && (
            <div
              className="floor-fuel"
              data-testid="floor-account-fuel"
              title="Account-wide quota remaining across all projects (not per-feature spend)"
            >
              <span className="floor-fuel-scope">Account-wide fuel</span>
              {fuel.rows.map((r, i) => (
                <span key={r.id}>
                  {i > 0 && <span className="floor-fuel-sep"> · </span>}
                  <span className={`floor-fuel-item tone-${r.tone}`}>{`${r.label} ${r.leftPct}%`}</span>
                </span>
              ))}
            </div>
          )}
          {promiseSwitch}
        </div>
      </header>

      {/* One-line ticker bar + on-demand Feed button + sync readout */}
      <div className="floor-ticker-bar">
        <div className="floor-ticker-wrap" role="status" aria-live="polite" data-testid="floor-ticker">
          <span className={`floor-ticker-pip tone-${model.tickerTone}`} aria-hidden="true" />
          <span className="floor-ticker-text">
            {model.tickerTimeLabel && (
              <span className="floor-ticker-time">{model.tickerTimeLabel}</span>
            )}
            {model.tickerText}
          </span>
          <button
            type="button"
            className="floor-btn"
            data-testid="floor-feed-toggle"
            aria-expanded={feedOpen}
            onClick={() => {
              setSelectedKey(null);
              setFeedOpen(o => !o);
            }}
          >
            Feed
          </button>
        </div>
        <span
          className={`floor-sync-pill${disconnected ? " is-disconnected" : ""}`}
          data-testid="floor-sync-pill"
        >
          <span className="floor-sync-dot" aria-hidden="true" />
          {model.lastSyncedLabel}
        </span>
      </div>

      {/* Disconnected banner — distinct from stalled worker styling */}
      {disconnected && (
        <div className="floor-disconn-banner" role="alert" data-testid="floor-disconnected-banner">
          <span className="floor-disconn-text">
            {`Feed disconnected · ${model.lastSyncedLabel} · Activity cues frozen (workers are not marked stalled)`}
          </span>
          {onRetry && (
            <button type="button" className="floor-btn" data-testid="floor-reconnect" onClick={onRetry}>
              Reconnect
            </button>
          )}
        </div>
      )}

      {/* Main body */}
      <div className="floor-body">
        {/* Zone A: Fixed-position Project Map */}
        {model.mapTiles.length > 0 && (
          <section className="floor-map" aria-label="Project map" data-testid="floor-map">
            <div className="floor-map-head">
              <div className="floor-map-head-left">
                <span className={`floor-run-lamp ${lampClass}`} aria-hidden="true" />
                <span className="floor-sec-label">
                  {`Project map · ${model.counts.total} ${model.counts.total === 1 ? "feature" : "features"}`}
                </span>
              </div>
              <div className="floor-map-counts" data-testid="floor-map-counts">
                <span className="floor-cnt-live">{`${model.counts.live} Live`}</span>
                <span className="floor-cnt-moving">{`${model.counts.moving} Moving`}</span>
                <span className="floor-cnt-blocked">{`${model.counts.blocked + model.counts.needs} Blocked`}</span>
                <span className="floor-cnt-next">{`${model.counts.next} Next`}</span>
                {model.counts.unmapped > 0 && (
                  <span className="floor-cnt-unmapped">{`${model.counts.unmapped} Unmapped`}</span>
                )}
              </div>
            </div>

            <div className={`floor-map-grid ${mapColsClass(model.mapTiles.length)}${isDenseMap ? " is-dense" : ""}`}>
              {model.mapTiles.map(tile => {
                const isSelected = selectedKey === tile.key;
                const isChanged = changedKeys.has(`tile:${tile.key}`);
                return (
                  <button
                    type="button"
                    key={tile.key}
                    data-testid={`floor-tile-${tile.key}`}
                    data-tile-tone={tile.tone}
                    className={`floor-tile tone-${tile.tone}${tile.isUnmapped ? " is-unmapped" : ""}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => openInspector(tile.key)}
                  >
                    <span className="floor-tile-top">
                      <span className="floor-tile-name" title={tile.title}>{tile.title}</span>
                      {tile.isLive && <span className="floor-tile-live-tag">LIVE</span>}
                    </span>
                    {showDetailOnTiles && tile.stepText && (
                      <span className="floor-tile-step" title={tile.stepText}>{tile.stepText}</span>
                    )}
                    <span className="floor-tile-bot">
                      <span className={`floor-tile-status tone-${tile.tone}`}>{tile.statusText}</span>
                      {tile.progress !== null && (
                        <span className="floor-mini-bar" aria-hidden="true">
                          <span
                            className={`floor-mini-fill tone-${tile.tone}`}
                            style={{ width: `${Math.round(tile.progress * 100)}%` }}
                          />
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {/* Empty state when project has zero tracked items */}
        {model.isEmpty && (
          <div className="floor-empty-box" data-testid="floor-empty">
            <span className="floor-empty-title">
              {model.disconnected ? "Waiting for the feed" : "Nothing on the floor yet"}
            </span>
            <span>
              {model.disconnected
                ? "No cached project state is loaded yet. Floor will fill in once the feed reconnects."
                : "No active, blocked, queued, or finished features are recorded for this project."}
            </span>
          </div>
        )}

        {/* Quiet-day Approved band (only when 0 moving & 0 unblock & >=1 approved) */}
        {!model.isEmpty && showApprovedBand && (
          <section className="floor-approved-band" aria-label="Approved awaiting lead" data-testid="floor-approved">
            <div className="floor-sec-head">
              <span className="floor-sec-label">Approved · awaiting lead</span>
              <span className="floor-sec-meta">{`${model.approved.length} approved · 0 active`}</span>
            </div>
            <div className="floor-approved-grid">
              {model.approved.map(card => (
                <button
                  type="button"
                  key={card.key}
                  className="floor-approved-card"
                  data-testid={`floor-approved-${card.rowKey}`}
                  onClick={() => openInspector(card.key)}
                >
                  <span className="floor-approved-top">
                    <span className="floor-approved-title">{card.title}</span>
                    <span className="floor-approved-badge">APPROVED</span>
                  </span>
                  {card.detail && <span className="floor-approved-detail">{card.detail}</span>}
                  {card.scopeChips.length > 0 && (
                    <span className="floor-scope-row">
                      {card.scopeChips.map(chip => (
                        <span key={chip} className="floor-scope-chip">{chip}</span>
                      ))}
                    </span>
                  )}
                  <span className="floor-approved-meta">
                    <span>{card.unlocksText ?? "Ready to start"}</span>
                    <span className="floor-wait-tag kind-lead">{card.waitTag}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Zone B: Work area */}
        {!model.isEmpty && (
          <div className={`floor-work${model.isQuiet ? " is-quiet" : ""}`}>
            {!model.isQuiet ? (
              <>
                <div className="floor-work-col">
                  {/* Unblock first — takes zero space when empty */}
                  {showUnblock && (
                    <section className="floor-unblock" aria-label="Unblock first" data-testid="floor-unblock">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label is-alert">Unblock first</span>
                        <span className="floor-sec-meta">{`${model.unblock.length} open`}</span>
                      </div>
                      <div className="floor-unblock-box">
                        {model.unblock.map(ub => (
                          <div
                            key={ub.key}
                            role="button"
                            tabIndex={0}
                            className={`floor-unblock-row kind-${ub.kind}`}
                            data-testid={`floor-ub-${ub.key}`}
                            onClick={() => openInspector(ub.key)}
                            onKeyDown={e => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openInspector(ub.key);
                              }
                            }}
                          >
                            <div className="floor-unblock-left">
                              <span className="floor-unblock-title">
                                <span className="floor-ub-tag">{ub.tag}</span>
                                <span className="floor-ub-name">{ub.title}</span>
                              </span>
                              {ub.reason && <span className="floor-ub-reason">{ub.reason}</span>}
                            </div>
                            <div className="floor-ub-right">
                              {ub.ageText && <span className="floor-ub-age">{ub.ageText}</span>}
                              {ub.actionKind === "decide" && onOpenDecide ? (
                                <button
                                  type="button"
                                  className="floor-btn floor-btn-primary"
                                  onClick={e => {
                                    e.stopPropagation();
                                    const target = model.inspectors[ub.key];
                                    onOpenDecide(target ? decideTargetFor(target) : undefined);
                                  }}
                                >
                                  {canEdit ? "Decide" : "View"}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="floor-btn"
                                  onClick={e => {
                                    e.stopPropagation();
                                    openInspector(ub.key);
                                  }}
                                >
                                  Inspect
                                </button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Moving now */}
                  <section className="floor-moving" aria-label="Moving now" data-testid="floor-moving">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">Moving now</span>
                      <span className="floor-sec-meta">{`${model.moving.length} active`}</span>
                    </div>
                    {model.moving.length > 0 ? (
                      <div className="floor-stations-box">
                        {model.moving.map(card => {
                          const isSelected = selectedKey === card.key;
                          const isChanged = changedKeys.has(card.key);
                          return (
                            <div
                              key={card.key}
                              role="button"
                              tabIndex={0}
                              data-testid={`floor-station-${card.rowKey}`}
                              className={`floor-station state-${card.state}${model.moving.length === 1 ? " is-solo" : ""}${isSelected ? " is-selected" : ""}${isChanged ? " is-changed" : ""}`}
                              aria-pressed={isSelected}
                              onClick={() => openInspector(card.key)}
                              onKeyDown={e => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  openInspector(card.key);
                                }
                              }}
                            >
                              <div className="floor-st-top">
                                <span className="floor-st-title-wrap">
                                  <span className="floor-st-name" title={card.title}>{card.title}</span>
                                  <span className={`floor-st-pill state-${card.state}`}>{card.pillLabel}</span>
                                </span>
                                <span className="floor-st-right">
                                  {card.elapsedText && (
                                    <span className={`floor-st-elapsed state-${card.state}`}>{card.elapsedText}</span>
                                  )}
                                  <span
                                    className={`floor-hb state-${card.state}${card.stalled ? " is-flat" : ""}`}
                                    aria-hidden="true"
                                  >
                                    <span />
                                    <span />
                                    <span />
                                    <span />
                                  </span>
                                </span>
                              </div>

                              {(card.workerLabel || card.stepText) && (
                                <div className="floor-st-meta">
                                  <span className="floor-st-worker">{card.workerLabel ?? ""}</span>
                                  {card.stepText && <span className="floor-st-step">{card.stepText}</span>}
                                </div>
                              )}

                              <ChunkStrip chunks={card.chunks} />

                              {(card.lastLine || (card.agentId && onOpenAgent)) && (
                                <div className="floor-st-foot">
                                  {card.lastLine ? (
                                    <span className="floor-st-last" title={card.lastLine}>
                                      <strong>Last: </strong>
                                      {card.lastLine}
                                    </span>
                                  ) : (
                                    <span />
                                  )}
                                  {card.agentId && onOpenAgent && (
                                    <button
                                      type="button"
                                      className="floor-btn"
                                      onClick={e => {
                                        e.stopPropagation();
                                        onOpenAgent(card.agentId!);
                                      }}
                                    >
                                      Chat
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="floor-empty-box">
                        <span>No active workers moving right now.</span>
                      </div>
                    )}
                  </section>
                </div>

                {/* Right column: Next up + What finished */}
                <div className="floor-work-col">
                  {model.nextUp.length > 0 && (
                    <section className="floor-next" aria-label="Next up" data-testid="floor-next">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{`${model.nextUp.length} queued`}</span>
                      </div>
                      <div className="floor-next-box">
                        {model.nextUp.map(item => (
                          <button
                            type="button"
                            key={item.key}
                            className={`floor-next-item${item.isApproved ? " is-approved" : ""}`}
                            data-testid={`floor-next-${item.rowKey}`}
                            onClick={() => openInspector(item.key)}
                          >
                            <span className="floor-next-head">
                              <span className="floor-next-name" title={item.title}>{item.title}</span>
                              {item.waitLabel && item.waitKind && (
                                <span className={`floor-wait-tag kind-${item.waitKind}`}>{item.waitLabel}</span>
                              )}
                            </span>
                            {item.detail && <span className="floor-next-detail">{item.detail}</span>}
                            {item.unlocksText && <span className="floor-next-foot">{item.unlocksText}</span>}
                          </button>
                        ))}
                      </div>
                    </section>
                  )}

                  <section className="floor-done" aria-label="What finished" data-testid="floor-done">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{`${model.finishedTodayCount} finished today`}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div className={`floor-done-box${doneColsClass ? ` ${doneColsClass}` : ""}`}>
                        {model.finished.map(fn => (
                          <button
                            type="button"
                            key={fn.key}
                            className={`floor-fin-item${fn.isLive ? "" : " is-built-only"}`}
                            data-testid={`floor-fin-${fn.rowKey ?? fn.key}`}
                            onClick={() => openInspector(fn.key)}
                          >
                            <span className="floor-fin-top">
                              <span className="floor-fin-main">
                                <span className={`floor-fin-pip${fn.isLive ? "" : " is-built-only"}`} aria-hidden="true" />
                                <span className="floor-fin-name" title={fn.title}>{fn.title}</span>
                              </span>
                              {fn.timeLabel && <span className="floor-fin-time">{fn.timeLabel}</span>}
                            </span>
                            <span className="floor-fin-sub">
                              <strong>{fn.subLabel}</strong>
                              {fn.detailText ? ` · ${fn.detailText}` : ""}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="floor-empty-box">
                        <span>Nothing finished today yet.</span>
                      </div>
                    )}
                  </section>
                </div>
              </>
            ) : (
              /* Quiet layout: balanced Next up (compact natural height!) | What finished */
              <>
                <div className="floor-work-col">
                  {model.nextUp.length > 0 ? (
                    <section className="floor-next" aria-label="Next up" data-testid="floor-next">
                      <div className="floor-sec-head">
                        <span className="floor-sec-label">Next up</span>
                        <span className="floor-sec-meta">{`${model.nextUp.length} queued`}</span>
                      </div>
                      <div className={`floor-next-box${nextColsClass ? ` ${nextColsClass}` : ""}`}>
                        {model.nextUp.map(item => (
                          <button
                            type="button"
                            key={item.key}
                            className={`floor-next-item${item.isApproved ? " is-approved" : ""}`}
                            data-testid={`floor-next-${item.rowKey}`}
                            onClick={() => openInspector(item.key)}
                          >
                            <span className="floor-next-head">
                              <span className="floor-next-name" title={item.title}>{item.title}</span>
                              {item.waitLabel && item.waitKind && (
                                <span className={`floor-wait-tag kind-${item.waitKind}`}>{item.waitLabel}</span>
                              )}
                            </span>
                            {item.detail && <span className="floor-next-detail">{item.detail}</span>}
                            {item.scopeChips.length > 0 && (
                              <span className="floor-scope-row">
                                {item.scopeChips.map(chip => (
                                  <span key={chip} className="floor-scope-chip">{chip}</span>
                                ))}
                              </span>
                            )}
                            {item.unlocksText && <span className="floor-next-foot">{item.unlocksText}</span>}
                          </button>
                        ))}
                      </div>
                    </section>
                  ) : (
                    <div className="floor-empty-box">
                      <span className="floor-empty-title">Quiet day</span>
                      <span>No active blockers or moving workers right now.</span>
                    </div>
                  )}
                </div>

                <div className="floor-work-col">
                  <section className="floor-done" aria-label="What finished" data-testid="floor-done">
                    <div className="floor-sec-head">
                      <span className="floor-sec-label">What finished</span>
                      <span className="floor-sec-meta">{`${model.finishedTodayCount} finished today`}</span>
                    </div>
                    {model.finished.length > 0 ? (
                      <div className={`floor-done-box${doneColsClass ? ` ${doneColsClass}` : ""}`}>
                        {model.finished.map(fn => (
                          <button
                            type="button"
                            key={fn.key}
                            className={`floor-fin-item${fn.isLive ? "" : " is-built-only"}`}
                            data-testid={`floor-fin-${fn.rowKey ?? fn.key}`}
                            onClick={() => openInspector(fn.key)}
                          >
                            <span className="floor-fin-top">
                              <span className="floor-fin-main">
                                <span className={`floor-fin-pip${fn.isLive ? "" : " is-built-only"}`} aria-hidden="true" />
                                <span className="floor-fin-name" title={fn.title}>{fn.title}</span>
                              </span>
                              {fn.timeLabel && <span className="floor-fin-time">{fn.timeLabel}</span>}
                            </span>
                            <span className="floor-fin-sub">
                              <strong>{fn.subLabel}</strong>
                              {fn.detailText ? ` · ${fn.detailText}` : ""}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="floor-empty-box">
                        <span>Nothing finished today yet.</span>
                      </div>
                    )}
                  </section>
                </div>
              </>
            )}
          </div>
        )}

        {/* Zone C: Slim Finish Strip (Checking -> Ready) */}
        <footer className="floor-finish-strip" aria-label="Finish strip" data-testid="floor-finish-strip">
          <div className="floor-fs-stage">
            <span className="floor-fs-label is-chk">Checking</span>
            <div className="floor-fs-chips">
              {model.checkingStrip.length > 0 ? (
                model.checkingStrip.map(chip => (
                  <button
                    type="button"
                    key={chip.key}
                    className="floor-fs-chip is-chk"
                    onClick={() => openInspector(chip.targetKey)}
                  >
                    {chip.title}
                  </button>
                ))
              ) : (
                <span className="floor-fs-empty">none</span>
              )}
            </div>
          </div>
          <span className="floor-fs-arrow" aria-hidden="true">→</span>
          <div className="floor-fs-stage">
            <span className="floor-fs-label is-rdy">Ready</span>
            <div className="floor-fs-chips">
              {model.readyStrip.length > 0 ? (
                model.readyStrip.map(chip => (
                  <button
                    type="button"
                    key={chip.key}
                    className="floor-fs-chip is-rdy"
                    onClick={() => openInspector(chip.targetKey)}
                  >
                    {chip.title}
                  </button>
                ))
              ) : (
                <span className="floor-fs-empty">none</span>
              )}
            </div>
          </div>
          <span className="floor-fs-note">Live work appears in What finished above</span>
        </footer>
      </div>

      {/* Overlay Inspector drawer — never moves the Project Map */}
      {inspector && (
        <aside className="floor-drawer" role="dialog" aria-label={inspector.title} data-testid="floor-inspector">
          <div className="floor-drawer-head">
            <span className="floor-drawer-title" title={inspector.title}>{inspector.title}</span>
            <button type="button" className="floor-btn" data-testid="floor-inspector-close" onClick={() => setSelectedKey(null)}>
              Close
            </button>
          </div>
          <div className="floor-drawer-body">
            <div className="floor-insp-kv">
              <span className="floor-insp-lbl">Status</span>
              <span>{inspector.badge}</span>
              {inspector.workerLabel && <span>{inspector.workerLabel}</span>}
              {inspector.stepText && inspector.stepText !== inspector.reason && <span>{inspector.stepText}</span>}
              {inspector.elapsedText && <span>{`Elapsed: ${inspector.elapsedText}`}</span>}
            </div>

            {inspector.chunks.length > 0 && <ChunkStrip chunks={inspector.chunks} />}

            {inspector.reason && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Reason</span>
                <span>{inspector.reason}</span>
              </div>
            )}

            {inspector.lastLine && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Last line</span>
                <span>{inspector.lastLine}</span>
              </div>
            )}

            {inspector.detail && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Detail</span>
                <span>{inspector.detail}</span>
              </div>
            )}

            {inspector.pieces.length > 0 && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">{`Pieces (${inspector.pieces.length})`}</span>
                <div className="floor-insp-pieces">
                  {inspector.pieces.slice(0, 12).map(p => (
                    <span key={p.key} className="floor-insp-piece">
                      <span>{p.title}</span>
                      <span>{p.state}</span>
                    </span>
                  ))}
                  {inspector.pieces.length > 12 && (
                    <span className="floor-insp-piece">{`+${inspector.pieces.length - 12} more`}</span>
                  )}
                </div>
              </div>
            )}

            {(inspector.waitsOn.length > 0 || inspector.unblocks.length > 0) && (
              <div className="floor-insp-kv">
                <span className="floor-insp-lbl">Dependencies</span>
                {inspector.waitsOn.length > 0 && <span>{`Waits on: ${inspector.waitsOn.join(", ")}`}</span>}
                {inspector.unblocks.length > 0 && <span>{`Unblocks: ${inspector.unblocks.join(", ")}`}</span>}
              </div>
            )}

            <div className="floor-insp-actions">
              {inspector.canDecide && onOpenDecide && (
                <button
                  type="button"
                  className="floor-btn floor-btn-primary"
                  data-testid="floor-insp-decide"
                  onClick={() => onOpenDecide(decideTargetFor(inspector))}
                >
                  {canEdit ? "Decide" : "View decision"}
                </button>
              )}
              {inspector.featureKey && onOpenFeature && (
                <button
                  type="button"
                  className="floor-btn floor-btn-cyan"
                  data-testid="floor-insp-feature"
                  onClick={() => onOpenFeature(inspector.featureKey!)}
                >
                  Open feature
                </button>
              )}
              {inspector.agentId && onOpenAgent && (
                <button
                  type="button"
                  className="floor-btn"
                  data-testid="floor-insp-agent"
                  onClick={() => onOpenAgent(inspector.agentId!)}
                >
                  Open worker chat
                </button>
              )}
              {onAskOverlord && (
                <button
                  type="button"
                  className="floor-btn"
                  data-testid="floor-insp-ask"
                  onClick={() =>
                    onAskOverlord(
                      [
                        `Floor item: ${inspector.title} (${projectName || projectId})`,
                        `Status: ${inspector.badge}`,
                        inspector.reason ? `Reason: ${inspector.reason}` : "",
                        inspector.lastLine ? `Last: ${inspector.lastLine}` : "",
                      ]
                        .filter(Boolean)
                        .join("\n"),
                    )
                  }
                >
                  Ask Overlord
                </button>
              )}
            </div>
          </div>
        </aside>
      )}

      {/* On-demand Feed drawer */}
      {feedOpen && (
        <aside className="floor-drawer" role="dialog" aria-label="Activity feed" data-testid="floor-feed-drawer">
          <div className="floor-drawer-head">
            <span className="floor-drawer-title">Activity feed</span>
            <button type="button" className="floor-btn" data-testid="floor-feed-close" onClick={() => setFeedOpen(false)}>
              Close
            </button>
          </div>
          <div className="floor-feed-list">
            {model.feed.length > 0 ? (
              model.feed.map(entry => {
                const canOpen = Boolean(entry.targetKey && model.inspectors[entry.targetKey]);
                const inner = (
                  <>
                    <span className="floor-feed-top">
                      <span>{entry.title}</span>
                      {entry.timeLabel && <span className="floor-feed-time">{entry.timeLabel}</span>}
                    </span>
                    {entry.detail && <span className="floor-feed-detail">{entry.detail}</span>}
                  </>
                );
                return canOpen ? (
                  <button
                    type="button"
                    key={entry.key}
                    className="floor-feed-row"
                    onClick={() => openInspector(entry.targetKey!)}
                  >
                    {inner}
                  </button>
                ) : (
                  <div key={entry.key} className="floor-feed-row is-static">
                    {inner}
                  </div>
                );
              })
            ) : (
              <div className="floor-empty-box">
                <span>No activity recorded yet.</span>
              </div>
            )}
          </div>
        </aside>
      )}
    </section>
  );
}
