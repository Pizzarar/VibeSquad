// Floor history split Explore view (idea-4760).
// Renders:
// - Default ("split"): Now with Coming alongside, compact Recent outcomes below.
// - "history": Searchable confirmed-finished History with local-only Restore (zero archive writes).
// - "all": Full deduplicated inventory (including unlabeled tasks and unplaced promises).
// - Compact content-sized Detail drawer showing Promise -> Parts -> Evidence, change since last update,
//   collapsed Technical IDs, and relevant Ask / Try / Decide / Restore actions.

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import {
  filterFloorHistory,
  resolveSplitOpenFeatureKey,
  type FloorHistorySplitModel,
  type FloorOutcomeItem,
  type FloorSplitTab,
} from "./floorHistorySplit";
import { formatDurationShort } from "./featureTimelineTiming";
import { SuiteProgressRow } from "./SuiteProgress.tsx";
import type { MatchedSuiteProgress } from "./suiteProgressStore.ts";
import { FloorUsageStrip } from "./FloorUsageStrip";
import "./floorHistorySplit.css";

type AllFilter = "all" | "now" | "coming" | "verify" | "history" | "unlabeled";

export type FloorHistorySplitViewProps = {
  tab: "split" | "history" | "all";
  data: FloorHistorySplitModel;
  activityNow: number;
  selectedId: string | null;
  returnTab: FloorSplitTab | null;
  historyQuery: string;
  onHistoryQueryChange: (q: string) => void;
  onSelect: (id: string | null) => void;
  onNavigateTab: (tab: FloorSplitTab, opts?: { rememberReturn?: boolean }) => void;
  onRestoreFromHistory: (id: string) => void;
  onReturnToHistory: (id: string) => void;
  scrollByTabRef?: MutableRefObject<Record<string, number>>;
  onOpenDecide?: (item: FloorOutcomeItem) => void;
  onOpenFeature?: (featureKey: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onAskOverlord?: (text: string) => void;
  suiteMatch?: MatchedSuiteProgress | null;
  suiteLastKnown?: boolean;
  squad?: string | null;
  onOpenUsage?: () => void;
};

function pillToneClass(item: FloorOutcomeItem): string {
  if (item.nowKind === "owner-ask") return "tone-owner";
  if (item.nowKind === "failed") return "tone-failed";
  if (item.nowKind === "blocked") return "tone-blocked";
  if (item.nowKind === "held") return "tone-held";
  if (item.nowKind === "waiting") return "tone-waiting";
  if (item.nowKind === "superseded") return "tone-superseded";
  if (item.nowKind === "stalled") return "tone-stalled";
  if (item.nowKind === "built-unverified" || item.badge === "MIXED" || item.badge === "UNKNOWN") return "tone-verify";
  if (item.motion === "moving") return "tone-moving";
  if (item.historyEligible && !item.restoredFromHistory) return "tone-done";
  return "";
}

function normFact(v: string | null | undefined): string {
  return (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function liveAgeText(item: FloorOutcomeItem, activityNow: number): string | null {
  if (item.motion === "stale" || item.nowKind === "stalled") return item.ageText;
  if (item.ageSinceAt !== null && Number.isFinite(item.ageSinceAt)) {
    const dur = formatDurationShort(Math.max(0, activityNow - item.ageSinceAt));
    if (item.bucket === "coming") return `updated ${dur} ago`;
    if (item.nowKind === "owner-ask" || item.nowKind === "waiting") return `waiting ${dur}`;
    if (item.nowKind === "held") return `held ${dur}`;
    if (item.nowKind === "blocked") return `blocked ${dur}`;
    if (item.nowKind === "superseded") return `superseded ${dur} ago`;
    if (item.nowKind === "failed") return `stopped ${dur} ago`;
    return dur === "0s" ? "active now" : `active ${dur} ago`;
  }
  return item.ageText;
}

function MotionBars({ item }: { item: FloorOutcomeItem }) {
  const isStale = item.motion === "stale";
  const label = item.motion === "moving"
    ? "In progress"
    : isStale
      ? "Feed disconnected — activity cues frozen"
      : "Paused silently";
  return (
    <span className="floor-oc-motion-wrap" title={label} aria-label={label}>
      <span className="floor-oc-motion" data-motion={item.motion} aria-hidden="true">
        <span />
        <span />
        <span />
      </span>
      {isStale && <span className="floor-oc-stale-label">STALE</span>}
    </span>
  );
}

function SplitColBody({
  children,
  testId,
  bodyRef: externalBodyRef,
}: {
  children: ReactNode;
  testId?: string;
  bodyRef?: MutableRefObject<HTMLDivElement | null>;
}) {
  const internalBodyRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = externalBodyRef ?? internalBodyRef;
  const [belowCount, setBelowCount] = useState(0);

  const measure = useCallback(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (el.scrollHeight <= el.clientHeight + 4) {
      setBelowCount(0);
      return;
    }
    const bottom = el.getBoundingClientRect().bottom;
    const cards = el.querySelectorAll('li[data-testid^="floor-oc-"]');
    let hidden = 0;
    cards.forEach(card => {
      const rect = card.getBoundingClientRect();
      if (rect.top >= bottom - 4 || rect.bottom > bottom + 8) {
        hidden += 1;
      }
    });
    setBelowCount(hidden);
  }, []);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.addEventListener("resize", measure);
    const t = window.setTimeout(measure, 120);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
      window.clearTimeout(t);
    };
  }, [children, measure]);

  return (
    <>
      <div
        ref={bodyRef}
        className="floor-split-col-body"
        data-has-more={belowCount > 0 ? "true" : undefined}
        onScroll={measure}
        data-testid={testId ? `${testId}-body` : undefined}
      >
        {children}
      </div>
      {belowCount > 0 && (
        <button
          type="button"
          className="floor-split-more-cue"
          data-testid={testId ? `${testId}-more` : undefined}
          onClick={() => {
            const el = bodyRef.current;
            if (!el) return;
            el.scrollBy({ top: Math.max(120, Math.round(el.clientHeight * 0.8)), behavior: "smooth" });
          }}
        >
          {`${belowCount} more below ↓`}
        </button>
      )}
    </>
  );
}

function OutcomeCard({
  item,
  activityNow,
  selected,
  highlighted = false,
  onSelect,
  onRestore,
  onReturnToHistory,
  onOpenDecide,
  compact = false,
}: {
  item: FloorOutcomeItem;
  activityNow: number;
  selected: boolean;
  highlighted?: boolean;
  onSelect: (id: string) => void;
  onRestore?: (id: string) => void;
  onReturnToHistory?: (id: string) => void;
  onOpenDecide?: (item: FloorOutcomeItem) => void;
  compact?: boolean;
}) {
  const age = liveAgeText(item, activityNow);
  const showMotion = item.motion === "moving" || item.motion === "stale" || item.nowKind === "stalled";
  const showStep = Boolean(item.step && normFact(item.step) !== normFact(item.badge));
  const showPromiseLink = Boolean(
    item.promiseLink
    && (
      (Boolean(item.promiseLink.partTitle) && normFact(item.promiseLink.partTitle) !== normFact(item.title))
      || normFact(item.promiseLink.title) !== normFact(item.title)
    ),
  );
  const showChange = Boolean(
    item.latestChange
    && normFact(item.latestChange) !== normFact(item.blocker?.summary)
    && normFact(item.latestChange) !== normFact(item.step)
    && normFact(item.latestChange) !== normFact(item.badge)
    && normFact(item.latestChange) !== normFact(item.nextStep)
    && normFact(item.latestChange) !== normFact(item.reason)
    && (!compact || item.bucket === "coming"),
  );
  const showBlocker = Boolean(item.blocker);
  const showReason = !showBlocker && Boolean(item.reason);
  const showNext = !showBlocker && Boolean(item.nextStep);
  const classes = [
    "floor-oc-card",
    `kind-${item.nowKind}`,
    selected ? "is-selected" : "",
    highlighted ? "is-jump-highlight" : "",
    item.motion === "stale" ? "is-stale" : "",
    item.unlabeledFallback ? "is-unlabeled" : "",
  ].filter(Boolean).join(" ");

  return (
    <li
      data-testid={`floor-oc-${item.id}`}
      data-outcome-bucket={item.bucket}
      data-outcome-motion={item.motion}
      data-outcome-now-kind={item.nowKind}
    >
      <div
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        className={classes}
        onClick={() => onSelect(item.id)}
        onKeyDown={e => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelect(item.id);
          }
        }}
      >
        <div className="floor-oc-row">
          <span className="floor-oc-title-wrap">
            <span className="floor-oc-title" title={item.title}>{item.title}</span>
            <span className={`floor-oc-pill ${pillToneClass(item)}`}>{item.badge}</span>
          </span>
          {showMotion && <MotionBars item={item} />}
        </div>

        {(item.who || showStep || age) && (
          <div className="floor-oc-meta">
            {item.who && <span className="floor-oc-who">{item.who}</span>}
            {showStep && <span>{item.step}</span>}
            {age && <span className="floor-oc-age">{age}</span>}
          </div>
        )}

        {showPromiseLink && item.promiseLink && (
          <span className="floor-oc-promise" title={item.promiseLink.title}>
            {item.promiseLink.isUnplaced
              ? item.promiseLink.title
              : item.promiseLink.partTitle && normFact(item.promiseLink.partTitle) !== normFact(item.title)
                ? `${item.promiseLink.title} → ${item.promiseLink.partTitle}`
                : item.promiseLink.title}
          </span>
        )}

        {showChange && (
          <span className="floor-oc-change" title={item.latestChange!}>{item.latestChange}</span>
        )}

        {item.progress && (
          <div className="floor-oc-progress">
            <span className="floor-oc-bar" aria-hidden="true">
              <span
                className={`floor-oc-bar-fill${item.historyEligible ? " is-done" : ""}`}
                style={{ width: `${Math.round(item.progress.ratio * 100)}%` }}
              />
            </span>
            <span>{item.progress.label}</span>
          </div>
        )}

        {showBlocker && item.blocker && (
          <div className={`floor-oc-blocker kind-${item.blocker.kind}`} data-testid={`floor-oc-blocker-${item.id}`}>
            <strong>{
              item.blocker.ownerActionRequired ? "You:"
                : item.blocker.kind === "held" ? "Held:"
                : item.blocker.kind === "blocked" ? "Blocked:"
                : item.blocker.kind === "waiting" ? "Waiting:"
                : item.blocker.kind === "superseded" ? "Superseded:"
                : item.blocker.kind === "restart" ? "Verify:"
                : "Lead:"
            }</strong>
            <span>{item.blocker.summary}</span>
          </div>
        )}

        {showReason && (
          <span className="floor-oc-reason">{`Reason: ${item.reason}`}</span>
        )}

        {showNext && (
          <span className="floor-oc-next">{`Next: ${item.nextStep}`}</span>
        )}

        {(item.canDecide && onOpenDecide) || onRestore || onReturnToHistory ? (
          <div className="floor-oc-actions">
            {item.canDecide && onOpenDecide && (
              <button
                type="button"
                className="floor-btn floor-btn-primary"
                onClick={e => {
                  e.stopPropagation();
                  onOpenDecide(item);
                }}
              >
                Decide
              </button>
            )}
            {onRestore && item.historyEligible && !item.restoredFromHistory && (
              <button
                type="button"
                className="floor-btn"
                data-testid={`floor-history-restore-${item.id}`}
                onClick={e => {
                  e.stopPropagation();
                  onRestore(item.id);
                }}
              >
                Restore to Floor
              </button>
            )}
            {onReturnToHistory && item.restoredFromHistory && (
              <button
                type="button"
                className="floor-btn"
                data-testid={`floor-history-return-${item.id}`}
                onClick={e => {
                  e.stopPropagation();
                  onReturnToHistory(item.id);
                }}
              >
                Return to History
              </button>
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
}

export function FloorSplitDetailDrawer({
  item,
  activityNow,
  onClose,
  onRestoreFromHistory,
  onReturnToHistory,
  onOpenDecide,
  onOpenFeature,
  onOpenAgent,
  onAskOverlord,
  suiteMatch = null,
  suiteLastKnown = false,
}: {
  item: FloorOutcomeItem;
  activityNow: number;
  onClose: () => void;
  onRestoreFromHistory: (id: string) => void;
  onReturnToHistory: (id: string) => void;
  scrollByTabRef?: MutableRefObject<Record<string, number>>;
  onOpenDecide?: (item: FloorOutcomeItem) => void;
  onOpenFeature?: (featureKey: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onAskOverlord?: (text: string) => void;
  suiteMatch?: MatchedSuiteProgress | null;
  suiteLastKnown?: boolean;
}) {
  const [showAllParts, setShowAllParts] = useState(false);
  const drawerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    setShowAllParts(false);
    drawerRef.current?.focus();
  }, [item.id]);

  const age = liveAgeText(item, activityNow);
  const ageLabel = suiteMatch && age
    ? age.startsWith("active ")
      ? `Last agent activity: ${age.slice(7)}`
      : age.startsWith("last active ")
        ? `Last agent activity: ${age.slice(12)}`
        : `Last agent activity: ${age}`
    : age;
  const openFeatureKey = resolveSplitOpenFeatureKey(item);
  const partsToShow = showAllParts ? item.parts : item.parts.slice(0, 8);
  const hasTechIds = Boolean(
    item.rawIds.rowKey
    || item.rawIds.tileKey
    || item.rawIds.featureKey
    || item.rawIds.promiseId
    || item.rawIds.partId
    || item.rawIds.workIds.length
    || item.rawIds.agentIds.length,
  );

  const seenFacts = new Set<string>();
  const addFact = (v: string | null | undefined) => {
    const n = normFact(v);
    if (n) seenFacts.add(n);
  };
  const isNewFact = (v: string | null | undefined): boolean => {
    const n = normFact(v);
    return Boolean(n && !seenFacts.has(n));
  };

  addFact(item.title);
  addFact(item.badge);

  const blockerText = item.blocker?.summary ?? null;
  if (blockerText) addFact(blockerText);
  const showAskReason = Boolean(item.blocker?.ownerActionRequired && isNewFact(item.askReason));
  if (showAskReason) addFact(item.askReason);
  const showNextStep = Boolean(!item.blocker && isNewFact(item.nextStep));
  if (showNextStep) addFact(item.nextStep);

  const showPromise = Boolean(item.promiseLink);
  const showParts = item.parts.length > 0;
  const showEvidenceLabel = isNewFact(item.evidence.label);
  if (showEvidenceLabel) addFact(item.evidence.label);
  const showEvidenceDetail = isNewFact(item.evidence.detail);
  if (showEvidenceDetail) addFact(item.evidence.detail);
  const showEvidence = showEvidenceLabel || showEvidenceDetail;
  const showChain = showPromise || showParts || showEvidence;

  const eventCandidate = [item.latestEvent, item.latestChange].find(c => isNewFact(c)) ?? null;
  if (eventCandidate) addFact(eventCandidate);
  const showEventSection = Boolean(item.sinceLastUpdate || eventCandidate);

  return (
    <>
      <div
        className="floor-split-drawer-scrim"
        data-testid="floor-split-drawer-scrim"
        aria-hidden="true"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        role="dialog"
        aria-label={item.title}
        className="floor-split-drawer"
        data-testid="floor-split-drawer"
      >
        <div className="floor-drawer-head">
          <span className="floor-drawer-title" title={item.title}>{item.title}</span>
          <button type="button" className="floor-btn" data-testid="floor-split-drawer-close" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="floor-split-drawer-body">
          <div className="floor-oc-meta">
            <span className={`floor-oc-pill ${pillToneClass(item)}`}>{item.badge}</span>
            {(item.motion === "moving" || item.motion === "stale" || item.nowKind === "stalled") && <MotionBars item={item} />}
            {item.who && <span className="floor-oc-who">{item.who}</span>}
            {ageLabel && <span className="floor-oc-age">{ageLabel}</span>}
          </div>

          {suiteMatch && (
            <SuiteProgressRow
              item={suiteMatch.item}
              lastKnown={suiteLastKnown}
              compact
            />
          )}

          {item.blocker && (
            <div className={`floor-oc-blocker floor-split-drawer-blocker kind-${item.blocker.kind}`} data-testid="floor-split-drawer-ask">
              <div className="floor-split-drawer-ask-row">
                <strong>{
                  item.blocker.ownerActionRequired ? "Requested action:"
                    : item.blocker.kind === "held" ? "Held:"
                    : item.blocker.kind === "blocked" ? "Blocked:"
                    : item.blocker.kind === "waiting" ? "Waiting:"
                    : item.blocker.kind === "superseded" ? "Superseded:"
                    : item.blocker.kind === "restart" ? "Restart needed:"
                    : "Lead handling:"
                }</strong>
                <span>{item.blocker.summary}</span>
              </div>
              {showAskReason && (
                <div className="floor-split-drawer-reason">
                  <strong>Reason:</strong>
                  <span>{item.askReason}</span>
                </div>
              )}
            </div>
          )}

          {item.rawGoal && normFact(item.rawGoal) !== normFact(item.title) && (
            <div className="floor-insp-kv" data-testid="floor-split-drawer-goal">
              <span className="floor-insp-lbl">Raw goal</span>
              <span className="floor-oc-change">{item.rawGoal}</span>
            </div>
          )}

          {showNextStep && item.nextStep && (
            <div className="floor-oc-next">{`Next step: ${item.nextStep}`}</div>
          )}

          {/* Promise -> Parts -> Evidence chain (empty sections omitted) */}
          {showChain && (
            <div className="floor-split-chain" data-testid="floor-split-chain">
              {showPromise && item.promiseLink && (
                <div className="floor-split-chain-step is-promise" data-testid="floor-split-chain-promise">
                  <span className="floor-split-chain-lbl">Promise</span>
                  <span>
                    {`${item.promiseLink.title}${item.promiseLink.isUnplaced ? " (unplaced)" : ""}`}
                    {item.promiseLink.partTitle ? ` → ${item.promiseLink.partTitle}` : ""}
                  </span>
                </div>
              )}

              {showParts && (
                <div className="floor-split-chain-step is-parts" data-testid="floor-split-chain-parts">
                  <span className="floor-split-chain-lbl">{`Parts (${item.parts.length})`}</span>
                  <ul className="floor-split-part-list">
                    {partsToShow.map(p => {
                      const stCls = p.isHeld ? "is-held" : p.confirmedDone ? "is-done" : p.isUnknown ? "is-unknown" : "is-open";
                      return (
                        <li key={p.key} className="floor-split-part-row">
                          <span>{p.title}</span>
                          <span className={`floor-split-part-state ${stCls}`}>{p.stateLabel}</span>
                        </li>
                      );
                    })}
                  </ul>
                  {item.parts.length > 8 && (
                    <button type="button" className="floor-btn" onClick={() => setShowAllParts(v => !v)}>
                      {showAllParts ? "Show fewer parts" : `Show all ${item.parts.length} parts`}
                    </button>
                  )}
                </div>
              )}

              {showEvidence && (
                <div className="floor-split-chain-step is-evidence" data-testid="floor-split-chain-evidence">
                  <span className="floor-split-chain-lbl">Evidence</span>
                  {showEvidenceLabel && <span>{item.evidence.label}</span>}
                  {showEvidenceDetail && <span className="floor-oc-change">{item.evidence.detail}</span>}
                  {item.evidenceItems && item.evidenceItems.length > 1 && (
                    <ul className="floor-split-part-list" data-testid="floor-split-evidence-list">
                      {item.evidenceItems.map((ev, i) => (
                        <li key={`${i}:${ev}`} className="floor-oc-change">{ev}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}

          {showEventSection && (
            <div className="floor-insp-kv" data-testid="floor-split-drawer-event">
              <span className="floor-insp-lbl">
                {item.sinceLastUpdate ? "Change since last update" : "Latest event"}
              </span>
              {item.sinceLastUpdate && <span>{item.sinceLastUpdate}</span>}
              {eventCandidate && <span className="floor-oc-change">{eventCandidate}</span>}
            </div>
          )}

          <div className="floor-insp-actions">
            {item.canDecide && onOpenDecide && (
              <button type="button" className="floor-btn floor-btn-primary" onClick={() => onOpenDecide(item)}>
                Decide
              </button>
            )}
            {item.canTry && openFeatureKey && onOpenFeature && (
              <button type="button" className="floor-btn floor-btn-cyan" data-testid="floor-split-try" onClick={() => onOpenFeature(openFeatureKey)}>
                Try / Open
              </button>
            )}
            {item.agentId && onOpenAgent && (
              <button type="button" className="floor-btn" onClick={() => onOpenAgent(item.agentId!)}>
                Chat
              </button>
            )}
            {item.canAsk && onAskOverlord && (
              <button
                type="button"
                className="floor-btn"
                data-testid="floor-split-ask"
                onClick={() => onAskOverlord(
                  [
                    `Floor outcome: ${item.title}`,
                    `Status: ${item.badge}`,
                    item.blocker ? `Ask: ${item.blocker.summary}` : "",
                    showAskReason ? `Reason: ${item.askReason}` : "",
                    item.evidence.detail ? `Evidence: ${item.evidence.detail}` : "",
                  ].filter(Boolean).join("\n"),
                )}
              >
                Ask
              </button>
            )}
            {item.historyEligible && !item.restoredFromHistory && (
              <button
                type="button"
                className="floor-btn"
                data-testid="floor-split-drawer-restore"
                onClick={() => onRestoreFromHistory(item.id)}
              >
                Restore to Floor
              </button>
            )}
            {item.restoredFromHistory && (
              <button
                type="button"
                className="floor-btn"
                data-testid="floor-split-drawer-return"
                onClick={() => onReturnToHistory(item.id)}
              >
                Return to History
              </button>
            )}
          </div>

          {hasTechIds && (
            <details className="floor-split-tech">
              <summary>Technical IDs</summary>
              <dl>
                {item.rawIds.rowKey && (<><dt>row</dt><dd>{item.rawIds.rowKey}</dd></>)}
                {item.rawIds.tileKey && (<><dt>tile</dt><dd>{item.rawIds.tileKey}</dd></>)}
                {item.rawIds.featureKey && (<><dt>feature</dt><dd>{item.rawIds.featureKey}</dd></>)}
                {item.rawIds.promiseId && (<><dt>promise</dt><dd>{item.rawIds.promiseId}</dd></>)}
                {item.rawIds.partId && (<><dt>part</dt><dd>{item.rawIds.partId}</dd></>)}
                {item.rawIds.workIds.length > 0 && (<><dt>work</dt><dd>{item.rawIds.workIds.join(", ")}</dd></>)}
                {item.rawIds.agentIds.length > 0 && (<><dt>agent</dt><dd>{item.rawIds.agentIds.join(", ")}</dd></>)}
              </dl>
            </details>
          )}
        </div>
      </aside>
    </>
  );
}

export function FloorHistorySplitView({
  tab,
  data,
  activityNow,
  selectedId,
  returnTab,
  historyQuery,
  onHistoryQueryChange,
  onSelect,
  onNavigateTab,
  onRestoreFromHistory,
  onReturnToHistory,
  scrollByTabRef: externalScrollRef,
  onOpenDecide,
  onOpenFeature,
  onOpenAgent,
  onAskOverlord,
  suiteMatch = null,
  suiteLastKnown = false,
  squad = null,
  onOpenUsage,
}: FloorHistorySplitViewProps) {
  const [allFilter, setAllFilter] = useState<AllFilter>("all");
  const [allQuery, setAllQuery] = useState("");
  const squadScopeKey = squad ?? "";
  const [expandedDrawers, setExpandedDrawers] = useState<{
    squad: string;
    nowStale: boolean;
    comingBacklog: boolean;
    recentOlder: boolean;
  }>({
    squad: squadScopeKey,
    nowStale: false,
    comingBacklog: false,
    recentOlder: false,
  });

  // Scope drawer expansion to the active squad and auto-collapse any drawer whose folded list empties.
  useEffect(() => {
    setExpandedDrawers(prev => {
      if (prev.squad !== squadScopeKey) {
        return { squad: squadScopeKey, nowStale: false, comingBacklog: false, recentOlder: false };
      }
      const nextNowStale = data.nowStale.length === 0 ? false : prev.nowStale;
      const nextComingBacklog = data.comingBacklog.length === 0 ? false : prev.comingBacklog;
      const nextRecentOlder = data.recentOlder.length === 0 ? false : prev.recentOlder;
      if (
        nextNowStale === prev.nowStale
        && nextComingBacklog === prev.comingBacklog
        && nextRecentOlder === prev.recentOlder
      ) {
        return prev;
      }
      return {
        squad: squadScopeKey,
        nowStale: nextNowStale,
        comingBacklog: nextComingBacklog,
        recentOlder: nextRecentOlder,
      };
    });
  }, [squadScopeKey, data.nowStale.length, data.comingBacklog.length, data.recentOlder.length]);

  const nowStaleExpanded = expandedDrawers.squad === squadScopeKey && data.nowStale.length > 0 && expandedDrawers.nowStale;
  const comingBacklogExpanded = expandedDrawers.squad === squadScopeKey && data.comingBacklog.length > 0 && expandedDrawers.comingBacklog;
  const recentOlderExpanded = expandedDrawers.squad === squadScopeKey && data.recentOlder.length > 0 && expandedDrawers.recentOlder;

  const toggleDrawer = (key: "nowStale" | "comingBacklog" | "recentOlder") => {
    setExpandedDrawers(prev => {
      if (prev.squad !== squadScopeKey) {
        return {
          squad: squadScopeKey,
          nowStale: key === "nowStale",
          comingBacklog: key === "comingBacklog",
          recentOlder: key === "recentOlder",
        };
      }
      return { ...prev, [key]: !prev[key] };
    });
  };
  const [jumpHighlightId, setJumpHighlightId] = useState<string | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const nowBodyRef = useRef<HTMLDivElement | null>(null);
  const jumpIdxRef = useRef<Record<"failed" | "blocked" | "stalled" | "held" | "waiting" | "superseded", number>>({
    failed: 0,
    blocked: 0,
    stalled: 0,
    held: 0,
    waiting: 0,
    superseded: 0,
  });
  const jumpHighlightTimerRef = useRef<number | null>(null);
  const localScrollRef = useRef<Record<string, number>>({});
  const scrollByTabRef = externalScrollRef ?? localScrollRef;

  useEffect(() => () => {
    if (jumpHighlightTimerRef.current !== null) {
      window.clearTimeout(jumpHighlightTimerRef.current);
      jumpHighlightTimerRef.current = null;
    }
  }, []);

  // Restore saved scroll position when entering Floor, History, or All (even after parent remount).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const saved = scrollByTabRef.current[tab] ?? 0;
    if (saved > 0) {
      el.scrollTop = saved;
    } else {
      el.scrollTop = 0;
    }
  }, [tab, scrollByTabRef]);

  const handleScroll = () => {
    if (scrollerRef.current) {
      scrollByTabRef.current[tab] = scrollerRef.current.scrollTop;
    }
  };

  const historyFiltered = useMemo(
    () => filterFloorHistory(data.all, historyQuery),
    [data.all, historyQuery],
  );

  const allFiltered = useMemo(() => {
    const q = allQuery.trim().toLowerCase();
    return data.all.filter(it => {
      if (allFilter === "now" && it.bucket !== "now") return false;
      if (allFilter === "coming" && it.bucket !== "coming") return false;
      if (allFilter === "verify" && !it.evidence.awaitingVerification) return false;
      if (allFilter === "history" && (!it.historyEligible || it.restoredFromHistory)) return false;
      if (allFilter === "unlabeled" && !it.unlabeledFallback) return false;
      if (!q) return true;
      const hay = `${it.title} ${it.badge} ${it.who ?? ""} ${it.step ?? ""} ${it.promiseLink?.title ?? ""} ${it.rawIds.rowKey ?? ""} ${it.rawIds.tileKey ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [data.all, allFilter, allQuery]);

  const selectedItem = selectedId ? data.byId[selectedId] ?? null : null;
  const nowJumpIds = useMemo(() => ({
    failed: data.nowActive.filter(it => it.nowKind === "failed" || it.blocker?.kind === "failed").map(it => it.id),
    blocked: data.nowActive.filter(it => it.nowKind === "blocked" || it.blocker?.kind === "blocked").map(it => it.id),
    stalled: data.nowActive.filter(it => it.nowKind === "stalled" || it.blocker?.kind === "stalled").map(it => it.id),
    held: data.nowActive.filter(it => it.nowKind === "held" || it.blocker?.kind === "held").map(it => it.id),
    waiting: data.nowActive.filter(it => it.nowKind === "waiting" || it.blocker?.kind === "waiting").map(it => it.id),
    superseded: data.nowActive.filter(it => it.nowKind === "superseded" || it.blocker?.kind === "superseded").map(it => it.id),
  }), [data.nowActive]);
  const nowEmpty = data.now.length === 0;
  const comingEmpty = data.coming.length === 0;
  const recentTodayConfirmedCount = data.counts.recentTodayConfirmed;
  const recent24hConfirmedCount = data.recent.filter(it => it.historyEligible && !it.restoredFromHistory).length;
  const historyUnknown = data.disconnected && data.counts.historyConfirmed === 0 && data.recent.length === 0;
  const baseComingMeta = data.counts.comingBacklog > 0
    ? `${data.counts.comingActive} upcoming · ${data.counts.comingBacklog} paused/blocked`
    : data.counts.unplacedPromises > 0
      ? `${data.counts.comingQueued} queued · ${data.counts.unplacedPromises} unplaced`
      : `${data.counts.coming} queued`;
  const comingMeta = data.proposalsUnavailable
    ? `${baseComingMeta} · proposals — (not loaded)`
    : baseComingMeta;
  const jumpToSection = (testId: string) => {
    const target = scrollerRef.current?.querySelector(`[data-testid="${testId}"]`);
    if (target && "scrollIntoView" in target) {
      (target as HTMLElement).scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  const jumpToNowKind = (kind: "failed" | "blocked" | "stalled" | "held" | "waiting" | "superseded") => {
    const ids = nowJumpIds[kind];
    if (!ids.length) return;
    const idx = jumpIdxRef.current[kind] % ids.length;
    jumpIdxRef.current[kind] = (idx + 1) % ids.length;
    const targetId = ids[idx];
    const desiredTestId = `floor-oc-${targetId}`;
    const nowEl = scrollerRef.current?.querySelector('[data-testid="floor-split-now"]');
    const card = nowEl
      ? Array.from(nowEl.querySelectorAll('li[data-testid^="floor-oc-"]'))
        .find(el => el.getAttribute("data-testid") === desiredTestId) as HTMLElement | undefined
      : undefined;
    if (!card) return;
    const prefersReduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const bodyEl = nowBodyRef.current;
    if (bodyEl && bodyEl.scrollHeight > bodyEl.clientHeight + 4) {
      const cardRect = card.getBoundingClientRect();
      const bodyRect = bodyEl.getBoundingClientRect();
      const delta = cardRect.top - bodyRect.top - Math.max(8, Math.round((bodyRect.height - cardRect.height) / 2));
      bodyEl.scrollTo({ top: Math.max(0, bodyEl.scrollTop + delta), behavior: prefersReduced ? "auto" : "smooth" });
    } else {
      card.scrollIntoView({ behavior: prefersReduced ? "auto" : "smooth", block: "center" });
    }
    const focusTarget = card.querySelector('.floor-oc-card[role="button"]') as HTMLElement | null;
    if (focusTarget) {
      focusTarget.focus({ preventScroll: true });
    } else {
      if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
      card.focus({ preventScroll: true });
    }
    setJumpHighlightId(targetId);
    if (jumpHighlightTimerRef.current !== null) window.clearTimeout(jumpHighlightTimerRef.current);
    jumpHighlightTimerRef.current = window.setTimeout(() => {
      jumpHighlightTimerRef.current = null;
      setJumpHighlightId(null);
    }, 1500);
  };

  return (
    <>
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        className={`floor-split-scroll${tab === "split" ? " is-split" : ""}`}
        data-testid={`floor-split-${tab}`}
      >
        {returnTab && returnTab !== tab && (
          <div className="floor-split-return-bar" data-testid="floor-split-return-bar">
            <span>{tab === "history" ? "Viewing confirmed finished History" : "Viewing All outcomes"}</span>
            <button
              type="button"
              className="floor-btn"
              data-testid="floor-split-return-btn"
              onClick={() => onNavigateTab(returnTab)}
            >
              {`← Return to ${returnTab === "split" ? "Floor" : returnTab === "history" ? "History" : returnTab === "all" ? "All" : returnTab}`}
            </button>
          </div>
        )}

        {tab === "split" && (
          <>
            <nav className="floor-split-jump-row" aria-label="Jump to section" data-testid="floor-split-jump-row">
              <button type="button" className="floor-split-jump-btn" onClick={() => jumpToSection("floor-split-coming")}>
                {`Coming ${data.counts.coming} ↓`}
              </button>
              <button type="button" className="floor-split-jump-btn" onClick={() => jumpToSection("floor-split-recent")}>
                {historyUnknown ? "Recent ?" : `Recent ${data.recent.length} ↓`}
              </button>
            </nav>

            <div className={`floor-split-columns${nowEmpty ? " is-now-empty" : ""}`}>
              {/* NOW column */}
              <section className={`floor-split-col is-now${nowEmpty ? " is-empty" : ""}`} aria-label="Now" data-testid="floor-split-now">
                <div className="floor-split-col-head">
                  <h2 className="floor-split-col-title">Now</h2>
                  <span className="floor-split-col-meta" data-testid="floor-split-now-meta">
                    <span>{`${data.counts.nowActive} active`}</span>
                    {data.counts.moving > 0 && <span>{` · ${data.counts.moving} moving`}</span>}
                    {data.counts.nowStale > 0 && <span>{` · ${data.counts.nowStale} stale`}</span>}
                    {nowJumpIds.failed.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-failed"
                          data-testid="floor-now-jump-failed"
                          onClick={() => jumpToNowKind("failed")}
                        >
                          {`${nowJumpIds.failed.length} failed ↓`}
                        </button>
                      </>
                    )}
                    {nowJumpIds.blocked.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-blocked"
                          data-testid="floor-now-jump-blocked"
                          onClick={() => jumpToNowKind("blocked")}
                        >
                          {`${nowJumpIds.blocked.length} blocked ↓`}
                        </button>
                      </>
                    )}
                    {nowJumpIds.stalled.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-stalled"
                          data-testid="floor-now-jump-stalled"
                          onClick={() => jumpToNowKind("stalled")}
                        >
                          {`${nowJumpIds.stalled.length} stalled ↓`}
                        </button>
                      </>
                    )}
                    {nowJumpIds.waiting.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-waiting"
                          data-testid="floor-now-jump-waiting"
                          onClick={() => jumpToNowKind("waiting")}
                        >
                          {`${nowJumpIds.waiting.length} waiting ↓`}
                        </button>
                      </>
                    )}
                    {nowJumpIds.held.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-held"
                          data-testid="floor-now-jump-held"
                          onClick={() => jumpToNowKind("held")}
                        >
                          {`${nowJumpIds.held.length} held ↓`}
                        </button>
                      </>
                    )}
                    {nowJumpIds.superseded.length > 0 && (
                      <>
                        <span> · </span>
                        <button
                          type="button"
                          className="floor-split-now-jump is-superseded"
                          data-testid="floor-now-jump-superseded"
                          onClick={() => jumpToNowKind("superseded")}
                        >
                          {`${nowJumpIds.superseded.length} superseded ↓`}
                        </button>
                      </>
                    )}
                  </span>
                </div>

                <SplitColBody testId="floor-split-now" bodyRef={nowBodyRef}>
                  {data.now.length === 0 ? (
                    <div className="floor-split-empty" data-testid="floor-split-now-empty">
                      {data.disconnected
                        ? "Stale data · no active items cached."
                        : "Quiet · nothing active, blocked, or waiting on you right now."}
                    </div>
                  ) : (
                    <>
                      {data.ownerAsks.length > 0 && (
                        <div className="floor-split-sub" data-testid="floor-split-owner-asks">
                          <div className="floor-split-sub-head is-owner">
                            <span>Needs your answer</span>
                            <span>{data.ownerAsks.length}</span>
                          </div>
                          <ul className="floor-split-list">
                            {data.ownerAsks.map(it => (
                              <OutcomeCard
                                key={it.id}
                                item={it}
                                activityNow={activityNow}
                                selected={selectedId === it.id}
                                highlighted={jumpHighlightId === it.id}
                                onSelect={id => onSelect(selectedId === id ? null : id)}
                                onOpenDecide={onOpenDecide}
                              />
                            ))}
                          </ul>
                        </div>
                      )}

                      {data.activeNowAndBlockers.length > 0 && (
                        <div className="floor-split-sub" data-testid="floor-split-active">
                          <div className="floor-split-sub-head">
                            <span>Active &amp; blockers</span>
                            <span>{data.activeNowAndBlockers.length}</span>
                          </div>
                          <ul className="floor-split-list">
                            {data.activeNowAndBlockers.map(it => (
                              <OutcomeCard
                                key={it.id}
                                item={it}
                                activityNow={activityNow}
                                selected={selectedId === it.id}
                                highlighted={jumpHighlightId === it.id}
                                onSelect={id => onSelect(selectedId === id ? null : id)}
                                onOpenDecide={onOpenDecide}
                              />
                            ))}
                          </ul>
                        </div>
                      )}

                      {data.nowActive.filter(it => it.nowKind === "built-unverified").length > 0 && (
                        <div className="floor-split-sub" data-testid="floor-split-verify">
                          <div className="floor-split-sub-head is-verify">
                            <span>Built · awaiting verification</span>
                            <span>{data.nowActive.filter(it => it.nowKind === "built-unverified").length}</span>
                          </div>
                          <ul className="floor-split-list">
                            {data.nowActive.filter(it => it.nowKind === "built-unverified").map(it => (
                              <OutcomeCard
                                key={it.id}
                                item={it}
                                activityNow={activityNow}
                                selected={selectedId === it.id}
                                highlighted={jumpHighlightId === it.id}
                                onSelect={id => onSelect(selectedId === id ? null : id)}
                              />
                            ))}
                          </ul>
                        </div>
                      )}

                      {data.nowActive.length === 0 && data.nowStale.length > 0 && (
                        <div className="floor-split-empty" data-testid="floor-split-now-quiet">
                          {data.disconnected
                            ? "Stale data · no active items cached."
                            : "Quiet · nothing actively moving right now."}
                        </div>
                      )}

                      {data.nowStale.length > 0 && (
                        <div className="floor-split-fold" data-testid="floor-now-stale-drawer">
                          <button
                            type="button"
                            className="floor-split-fold-toggle"
                            data-testid="floor-now-stale-toggle"
                            aria-expanded={nowStaleExpanded}
                            onClick={() => toggleDrawer("nowStale")}
                          >
                            <span className="floor-split-fold-chev" aria-hidden="true">{nowStaleExpanded ? "▾" : "▸"}</span>
                            <span>{`Stale / stopped (${data.nowStale.length})`}</span>
                          </button>
                          {nowStaleExpanded && (
                            <ul className="floor-split-list floor-split-fold-list" data-testid="floor-now-stale-list">
                              {data.nowStale.map(it => (
                                <OutcomeCard
                                  key={it.id}
                                  item={it}
                                  activityNow={activityNow}
                                  selected={selectedId === it.id}
                                  highlighted={jumpHighlightId === it.id}
                                  onSelect={id => onSelect(selectedId === id ? null : id)}
                                  onOpenDecide={onOpenDecide}
                                />
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </SplitColBody>
              </section>

              {/* COMING column alongside Now */}
              <section className={`floor-split-col is-coming${comingEmpty ? " is-empty" : ""}`} aria-label="Coming" data-testid="floor-split-coming">
                <div className="floor-split-col-head">
                  <h2 className="floor-split-col-title">Coming</h2>
                  <span className="floor-split-col-meta" data-testid="floor-split-coming-meta">
                    {comingMeta}
                  </span>
                </div>
                {data.proposalsUnavailable && (
                  <div className="floor-split-note" data-testid="floor-split-proposals-status" role="status">
                    Proposals: — (not loaded)
                  </div>
                )}

                <SplitColBody testId="floor-split-coming">
                  {data.coming.length === 0 ? (
                    <div className="floor-split-empty" data-testid="floor-split-coming-empty">
                      Nothing queued or unplaced.
                    </div>
                  ) : (
                    <>
                      {data.comingActive.length > 0 ? (
                        <ul className="floor-split-list" data-testid="floor-coming-active-list">
                          {data.comingActive.map(it => (
                            <OutcomeCard
                              key={it.id}
                              item={it}
                              activityNow={activityNow}
                              selected={selectedId === it.id}
                              onSelect={id => onSelect(selectedId === id ? null : id)}
                              onOpenDecide={onOpenDecide}
                              compact
                            />
                          ))}
                        </ul>
                      ) : (
                        <div className="floor-split-empty" data-testid="floor-split-coming-quiet">
                          No active upcoming work queued.
                        </div>
                      )}
                      {data.comingBacklog.length > 0 && (
                        <div className="floor-split-fold" data-testid="floor-coming-backlog-drawer">
                          <button
                            type="button"
                            className="floor-split-fold-toggle"
                            data-testid="floor-coming-backlog-toggle"
                            aria-expanded={comingBacklogExpanded}
                            onClick={() => toggleDrawer("comingBacklog")}
                          >
                            <span className="floor-split-fold-chev" aria-hidden="true">{comingBacklogExpanded ? "▾" : "▸"}</span>
                            <span>{`Paused / blocked backlog (${data.comingBacklog.length})`}</span>
                          </button>
                          {comingBacklogExpanded && (
                            <ul className="floor-split-list floor-split-fold-list" data-testid="floor-coming-backlog-list">
                              {data.comingBacklog.map(it => (
                                <OutcomeCard
                                  key={it.id}
                                  item={it}
                                  activityNow={activityNow}
                                  selected={selectedId === it.id}
                                  onSelect={id => onSelect(selectedId === id ? null : id)}
                                  onOpenDecide={onOpenDecide}
                                  compact
                                />
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </SplitColBody>
              </section>
            </div>

            {/* Quick-view usage strip (compact meter bars + expandable table) */}
            <FloorUsageStrip squad={squad} now={activityNow} onOpenUsage={onOpenUsage} />

            {/* Compact recent outcomes below Now + Coming */}
            <section className="floor-split-recent" aria-label="Recent outcomes" data-testid="floor-split-recent">
              <div className="floor-split-recent-head">
                <h3 className="floor-split-recent-title" data-testid="floor-split-recent-title">
                  {historyUnknown ? "Recent outcomes (unknown)" : `Recent outcomes (${data.recent.length})`}
                </h3>
                <div className="floor-split-actions-inline">
                  <span className="floor-split-col-meta" style={{ marginRight: 8 }}>
                    {historyUnknown
                      ? "History unknown while disconnected"
                      : recentTodayConfirmedCount > 0
                        ? `${recentTodayConfirmedCount} today · ${data.counts.historyConfirmed} total in History`
                        : recent24hConfirmedCount > 0
                          ? `${recent24hConfirmedCount} in 24h · ${data.counts.historyConfirmed} total in History`
                          : `${data.counts.historyConfirmed} in History`}
                  </span>
                  <button
                    type="button"
                    className="floor-btn"
                    data-testid="floor-open-history"
                    onClick={() => onNavigateTab("history", { rememberReturn: true })}
                  >
                    {historyUnknown ? "Search History (unknown) →" : `Search History (${data.counts.historyConfirmed}) →`}
                  </button>
                </div>
              </div>

              {data.recent.length === 0 ? (
                <div className="floor-split-empty">
                  {historyUnknown
                    ? "Feed disconnected · recent outcomes unknown (none cached)."
                    : "No recent outcomes yet. Confirmed finished outcomes are searchable in History."}
                </div>
              ) : (
                <>
                  {data.recentFresh.length > 0 ? (
                    <div className="floor-split-recent-grid" data-testid="floor-recent-fresh-grid">
                      {data.recentFresh.map(it => (
                        <button
                          type="button"
                          key={it.id}
                          data-testid={`floor-recent-${it.id}`}
                          className="floor-split-recent-chip"
                          onClick={() => onSelect(selectedId === it.id ? null : it.id)}
                        >
                          <span className="floor-split-recent-chip-main">
                            <span className="floor-split-recent-chip-title" title={it.title}>{it.title}</span>
                            <span className="floor-split-recent-chip-sub">
                              {[it.timeLabel, it.restoredFromHistory ? "kept on Floor" : it.historyEligible ? "" : it.step].filter(Boolean).join(" · ") || "—"}
                            </span>
                          </span>
                          <span className={`floor-oc-pill ${pillToneClass(it)}`}>
                            {it.badge}
                          </span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="floor-split-empty" data-testid="floor-recent-quiet">
                      No outcomes in the last 24h.
                    </div>
                  )}
                  {data.recentOlder.length > 0 && (
                    <div className="floor-split-fold" data-testid="floor-recent-older-drawer">
                      <button
                        type="button"
                        className="floor-split-fold-toggle"
                        data-testid="floor-recent-older-toggle"
                        aria-expanded={recentOlderExpanded}
                        onClick={() => toggleDrawer("recentOlder")}
                      >
                        <span className="floor-split-fold-chev" aria-hidden="true">{recentOlderExpanded ? "▾" : "▸"}</span>
                        <span>{`Older outcomes (${data.recentOlder.length})`}</span>
                      </button>
                      {recentOlderExpanded && (
                        <div className="floor-split-recent-grid floor-split-fold-list" data-testid="floor-recent-older-list">
                          {data.recentOlder.map(it => (
                            <button
                              type="button"
                              key={it.id}
                              data-testid={`floor-recent-${it.id}`}
                              className="floor-split-recent-chip"
                              onClick={() => onSelect(selectedId === it.id ? null : it.id)}
                            >
                              <span className="floor-split-recent-chip-main">
                                <span className="floor-split-recent-chip-title" title={it.title}>{it.title}</span>
                                <span className="floor-split-recent-chip-sub">
                                  {[it.timeLabel, it.restoredFromHistory ? "kept on Floor" : it.historyEligible ? "" : it.step].filter(Boolean).join(" · ") || "—"}
                                </span>
                              </span>
                              <span className={`floor-oc-pill ${pillToneClass(it)}`}>
                                {it.badge}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </section>
          </>
        )}

        {tab === "history" && (
          <>
            <div className="floor-split-toolbar">
              <input
                type="search"
                className="floor-split-search"
                data-testid="floor-history-search"
                placeholder="Search confirmed finished outcomes, promises, IDs…"
                value={historyQuery}
                onChange={e => onHistoryQueryChange(e.target.value)}
                aria-label="Search History"
              />
              <span className="floor-split-col-meta" data-testid="floor-history-count">
                {`${historyFiltered.length} of ${data.counts.historyConfirmed} confirmed`}
              </span>
              {historyQuery && (
                <button type="button" className="floor-btn" onClick={() => onHistoryQueryChange("")}>
                  Clear
                </button>
              )}
            </div>

            <p className="floor-split-note">
              Confirmed finished outcomes only (no open, held, mixed, or unknown parts).
              {data.counts.keptOutOfHistory > 0 ? ` ${data.counts.keptOutOfHistory} mixed/held/unknown/unverified kept on Floor & All.` : ""}
              {" No archive writes — Restore keeps an item on Floor for this session."}
            </p>

            {historyFiltered.length === 0 ? (
              <div className="floor-split-empty" data-testid="floor-history-empty">
                {historyQuery ? "No confirmed finished outcomes match your search." : "No confirmed finished outcomes in History yet."}
              </div>
            ) : (
              <ul className="floor-split-list floor-history-list">
                {historyFiltered.map(it => {
                  const meta = [
                    it.who,
                    normFact(it.evidence.label) !== normFact(it.badge) ? it.evidence.label : null,
                    it.progress?.label,
                    it.timeLabel,
                  ].filter(Boolean).join(" · ");
                  return (
                    <li
                      key={it.id}
                      data-testid={`floor-oc-${it.id}`}
                      data-outcome-bucket={it.bucket}
                      data-outcome-motion={it.motion}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        aria-pressed={selectedId === it.id}
                        className={`floor-history-row${selectedId === it.id ? " is-selected" : ""}`}
                        onClick={() => onSelect(selectedId === it.id ? null : it.id)}
                        onKeyDown={e => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelect(selectedId === it.id ? null : it.id);
                          }
                        }}
                      >
                        <div className="floor-history-row-main">
                          <span className="floor-oc-title-wrap">
                            <span className="floor-oc-title" title={it.title}>{it.title}</span>
                            <span className={`floor-oc-pill ${pillToneClass(it)}`}>{it.badge}</span>
                          </span>
                          <span className="floor-history-row-meta" title={meta}>
                            {it.promiseLink ? `${it.promiseLink.title} · ` : ""}
                            {meta}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="floor-btn"
                          data-testid={`floor-history-restore-${it.id}`}
                          onClick={e => {
                            e.stopPropagation();
                            onRestoreFromHistory(it.id);
                          }}
                        >
                          Restore to Floor
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}

        {tab === "all" && (
          <>
            <div className="floor-split-toolbar">
              <input
                type="search"
                className="floor-split-search"
                data-testid="floor-all-search"
                placeholder="Filter all outcomes, unlabeled tasks, IDs…"
                value={allQuery}
                onChange={e => setAllQuery(e.target.value)}
                aria-label="Filter All outcomes"
              />
              <span className="floor-split-col-meta" data-testid="floor-all-count">
                {`${allFiltered.length} shown · ${data.counts.currentTotal} open · ${data.counts.historyConfirmed} History · ${data.counts.allTotal} All`}
              </span>
            </div>

            <div className="floor-split-filters" role="group" aria-label="Filter All">
              {([
                ["all", `All (${data.counts.allTotal})`],
                ["now", `Now (${data.counts.now})`],
                ["coming", `Coming (${data.counts.coming})`],
                ["verify", `Verify (${data.counts.builtAwaitingVerification})`],
                ["history", `History (${data.counts.historyConfirmed})`],
                ["unlabeled", `Unlabeled (${data.counts.unlabeledCount})`],
              ] as const).map(([key, lbl]) => (
                <button
                  key={key}
                  type="button"
                  className={`floor-split-filter-btn${allFilter === key ? " is-active" : ""}`}
                  data-testid={`floor-all-filter-${key}`}
                  onClick={() => setAllFilter(key)}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {allFiltered.length === 0 ? (
              <div className="floor-split-empty">No outcomes match this filter.</div>
            ) : (
              <ul className="floor-split-list">
                {allFiltered.map(it => (
                  <OutcomeCard
                    key={it.id}
                    item={it}
                    activityNow={activityNow}
                    selected={selectedId === it.id}
                    onSelect={id => onSelect(selectedId === id ? null : id)}
                    onRestore={it.historyEligible && !it.restoredFromHistory ? onRestoreFromHistory : undefined}
                    onReturnToHistory={it.restoredFromHistory ? onReturnToHistory : undefined}
                    onOpenDecide={onOpenDecide}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {selectedItem && (
        <FloorSplitDetailDrawer
          item={selectedItem}
          activityNow={activityNow}
          onClose={() => onSelect(null)}
          onRestoreFromHistory={onRestoreFromHistory}
          onReturnToHistory={onReturnToHistory}
          onOpenDecide={onOpenDecide}
          onOpenFeature={onOpenFeature}
          onOpenAgent={onOpenAgent}
          onAskOverlord={onAskOverlord}
          suiteMatch={suiteMatch}
          suiteLastKnown={suiteLastKnown}
        />
      )}
    </>
  );
}
