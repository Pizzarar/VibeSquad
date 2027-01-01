import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { PromisePart } from "./timelinePromiseLogic";
import {
  buildPartsParallelSummary,
  nextRovingIndex,
  partStateGlyph,
  partStateLabel,
  type PartParallelState,
} from "./promisePartsProgressLogic";
import "./promisePartsProgress.css";

const STATE_KEYS: readonly PartParallelState[] = ["active", "waiting", "completed", "unknown"];

const SHORT_STATE_LABEL: Record<PartParallelState, string> = {
  active: "active",
  waiting: "waiting",
  completed: "done",
  unknown: "unknown",
};

export function PromisePartsProgress({
  parts,
  workingUnavailable = false,
  selectedPartId,
  onDrilldown,
  variant,
  detailRegionId,
  title = "Parts progress",
  defaultExpanded,
  inert = false,
  testIdPrefix = "ppp",
}: {
  parts: readonly PromisePart[];
  workingUnavailable?: boolean;
  selectedPartId: string | null;
  onDrilldown: (partId: string) => void;
  variant: "column" | "strip" | "dock";
  detailRegionId?: string;
  title?: string;
  defaultExpanded?: boolean;
  inert?: boolean;
  testIdPrefix?: string;
}) {
  const summary = useMemo(
    () => buildPartsParallelSummary(parts, { workingUnavailable }),
    [parts, workingUnavailable],
  );
  const initialExpanded = defaultExpanded ?? (variant === "column" || variant === "strip");
  const [expanded, setExpanded] = useState(initialExpanded);
  const [focusedId, setFocusedId] = useState<string | null>(selectedPartId);
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const listId = useId();
  const rootRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el) el.inert = inert;
  }, [inert]);

  useEffect(() => {
    if (selectedPartId && summary.items.some((item) => item.id === selectedPartId)) {
      setFocusedId(selectedPartId);
    }
  }, [selectedPartId, summary.items]);

  const tabStopId = useMemo(() => {
    if (!summary.items.length) return null;
    if (focusedId && summary.items.some((item) => item.id === focusedId)) return focusedId;
    if (selectedPartId && summary.items.some((item) => item.id === selectedPartId)) return selectedPartId;
    return summary.items[0].id;
  }, [summary.items, focusedId, selectedPartId]);

  const handleListKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const count = summary.items.length;
      if (!count) return;
      const currentIdx = btnRefs.current.findIndex((el) => el === document.activeElement);
      const nextIdx = nextRovingIndex(
        currentIdx >= 0 ? currentIdx : summary.items.findIndex((item) => item.id === tabStopId),
        count,
        e.key,
      );
      if (nextIdx === null) return;
      e.preventDefault();
      const target = summary.items[nextIdx];
      const el = btnRefs.current[nextIdx];
      if (!target || !el) return;
      setFocusedId(target.id);
      el.focus();
      el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    },
    [summary.items, tabStopId],
  );

  if (summary.total === 0) {
    return null;
  }

  const countFor = (state: PartParallelState): number => summary[state];
  const barSegments = STATE_KEYS.map((state) => ({
    state,
    count: countFor(state),
  })).filter((seg) => seg.count > 0);

  const renderBadges = (compact = false) => (
    <span className="ppp-counts" aria-hidden="true">
      {STATE_KEYS.map((state) => {
        const count = countFor(state);
        if (compact && state === "unknown" && count === 0) return null;
        return (
          <span
            key={state}
            className={`ppp-badge ppp-badge-${state}`}
            data-zero={count === 0 || undefined}
            data-testid={`${testIdPrefix}-count-${state}`}
          >
            <span className="ppp-glyph">{partStateGlyph(state)}</span>
            <span className="ppp-badge-num">{count}</span>
            <span className="ppp-badge-label">{SHORT_STATE_LABEL[state]}</span>
          </span>
        );
      })}
    </span>
  );

  const renderBar = () => (
    <span className="ppp-meter" aria-hidden="true" data-testid={`${testIdPrefix}-meter`}>
      {barSegments.map((seg) => (
        <i
          key={seg.state}
          className={`ppp-meter-seg ppp-meter-${seg.state}`}
          style={{ flexGrow: seg.count }}
        />
      ))}
    </span>
  );

  const renderList = () => (
    <div
      id={listId}
      className="ppp-list"
      role="group"
      aria-label={`${title}: choose a part to inspect details`}
      data-testid={`${testIdPrefix}-list`}
      onKeyDown={handleListKeyDown}
    >
      {summary.items.map((item, idx) => {
        const isSelected = selectedPartId === item.id;
        const fillPct = Math.round(item.share * 100);
        return (
          <button
            key={item.id}
            ref={(el) => { btnRefs.current[idx] = el; }}
            type="button"
            className={`ppp-part ppp-part-${item.state}`}
            data-pv-parallel-btn={item.id}
            data-testid={`${testIdPrefix}-part-${item.id}`}
            data-state={item.state}
            data-selected={isSelected || undefined}
            aria-pressed={isSelected}
            aria-controls={detailRegionId}
            aria-label={item.accessibleLabel}
            tabIndex={item.id === tabStopId ? 0 : -1}
            title={`${item.title} — ${partStateLabel(item.state)} (${item.progressLabel})`}
            onFocus={() => setFocusedId(item.id)}
            onClick={() => {
              setFocusedId(item.id);
              onDrilldown(item.id);
            }}
          >
            <span className="ppp-part-top">
              <span className={`ppp-part-glyph ppp-glyph-${item.state}`} aria-hidden="true">
                {partStateGlyph(item.state)}
              </span>
              <span className="ppp-part-title">{item.title}</span>
              <span className="ppp-part-ratio">{item.progressLabel}</span>
            </span>
            <span className="ppp-track" aria-hidden="true">
              <i
                className={`ppp-track-fill ppp-fill-${item.state}`}
                style={{ width: `${fillPct}%` }}
              />
            </span>
          </button>
        );
      })}
    </div>
  );

  const isDock = variant === "dock";

  return (
    <section
      ref={rootRef}
      className={`ppp-root ppp-variant-${variant}`}
      data-testid={`${testIdPrefix}-root`}
      data-variant={variant}
      data-expanded={expanded || undefined}
      data-working-unknown={workingUnavailable || undefined}
      aria-label={summary.summaryAccessibleLabel}
    >
      {isDock ? (
        <button
          type="button"
          className="ppp-dock-toggle"
          data-testid={`${testIdPrefix}-toggle`}
          aria-expanded={expanded}
          aria-controls={listId}
          aria-label={`${summary.summaryAccessibleLabel}. ${expanded ? "Collapse" : "Expand"} parts list.`}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="ppp-dock-head-row">
            <span className="ppp-title">{title}</span>
            {renderBadges(false)}
            <span className="ppp-chevron" aria-hidden="true">{expanded ? "▴" : "▾"}</span>
          </span>
          {renderBar()}
        </button>
      ) : (
        <div className="ppp-head">
          <div className="ppp-head-top">
            <span className="ppp-title">{title}</span>
            {variant === "strip" && (
              <button
                type="button"
                className="ppp-strip-toggle"
                data-testid={`${testIdPrefix}-toggle`}
                aria-expanded={expanded}
                aria-controls={listId}
                aria-label={`${expanded ? "Collapse" : "Expand"} parallel parts progress list`}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? "Hide" : "Show"}
              </button>
            )}
          </div>
          {renderBar()}
          {renderBadges(false)}
        </div>
      )}

      {expanded && renderList()}
    </section>
  );
}
