import { useEffect, useRef } from "react";
import { formatPlayed, type TryPlace } from "./shellV2TryMonitorLogic";
import {
  canJumpToTarget,
  describeMarkReturn,
  pickNextUnresolved,
  targetShortLabel,
  type TryFrameTarget,
  type TryMarkReturnItem,
} from "./trySessionReturn";
import "./trySessionReturn.css";

type TrySessionReturnBarProps = {
  items: readonly TryMarkReturnItem[];
  shownCardId: string | null;
  here: TryPlace | null;
  canNavigateFrame: boolean;
  reloadedToTarget?: boolean;
  locked: boolean;
  lockTitle?: string;
  onJump: (item: TryMarkReturnItem) => void;
  onOpenSavedPath?: (item: TryMarkReturnItem) => void;
  onClearShown: () => void;
  onBarFocusChange?: (focused: boolean) => void;
};

/** Compact quick-return strip for unresolved feedback captured in the current test session. */
export function TrySessionReturnBar({
  items,
  shownCardId,
  here,
  canNavigateFrame,
  reloadedToTarget = false,
  locked,
  lockTitle,
  onJump,
  onOpenSavedPath,
  onClearShown,
  onBarFocusChange,
}: TrySessionReturnBarProps) {
  const returnBtnRef = useRef<HTMLButtonElement>(null);
  const clearBtnRef = useRef<HTMLButtonElement>(null);
  const prevBtnRef = useRef<HTMLButtonElement>(null);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const barFocusedRef = useRef(false);
  const pendingFocusRef = useRef<"clear" | "return" | null>(null);

  const activeIndex = shownCardId ? items.findIndex(item => item.mark.cardId === shownCardId) : -1;
  const activeItem = activeIndex >= 0 ? items[activeIndex] : null;
  const focusItem = activeItem ?? items[0] ?? null;
  const prevItem = items.length > 1 ? pickNextUnresolved(items, shownCardId, -1) : null;
  const nextItem = items.length > 1 ? pickNextUnresolved(items, shownCardId, 1) : null;
  const hasActive = activeItem !== null;

  useEffect(() => () => { pendingFocusRef.current = null; }, []);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === "clear" && hasActive) {
      pendingFocusRef.current = null;
      (clearBtnRef.current ?? prevBtnRef.current ?? nextBtnRef.current)?.focus();
      return;
    }
    if (pending === "return" && !hasActive) {
      pendingFocusRef.current = null;
      returnBtnRef.current?.focus();
      return;
    }
    if (
      items.length === 1
      && barFocusedRef.current
      && (!document.activeElement || document.activeElement === document.body)
    ) {
      (clearBtnRef.current ?? returnBtnRef.current)?.focus();
    }
  }, [hasActive, items.length]);

  if (!items.length || !focusItem) return null;

  const outcome = activeItem
    ? describeMarkReturn(activeItem.mark, activeItem.target, { here, canNavigateFrame, reloadedToTarget })
    : null;
  const countText = items.length === 1 ? "1 unresolved" : `${items.length} unresolved`;

  return (
    <div
      className="try-return-bar"
      role="region"
      aria-label="Unresolved feedback in this session"
      data-testid="try-session-return-bar"
      onFocus={() => {
        barFocusedRef.current = true;
        onBarFocusChange?.(true);
      }}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          barFocusedRef.current = false;
          onBarFocusChange?.(false);
        }
      }}
    >
      <span className="try-return-count">{countText}</span>
      {activeItem ? (
        <span className="try-return-active">
          Mark {activeItem.mark.n}
          {activeItem.target.at !== null ? ` · ${formatPlayed(activeItem.target.at)}` : ""}
          {activeIndex >= 0 && items.length > 1 ? ` (${activeIndex + 1}/${items.length})` : ""}
        </span>
      ) : (
        <button
          ref={returnBtnRef}
          type="button"
          className="mock-t try-return-jump"
          disabled={locked}
          title={lockTitle ?? `Return to unresolved mark ${focusItem.mark.n}`}
          aria-label={`Return to unresolved mark ${focusItem.mark.n}`}
          onClick={() => {
            pendingFocusRef.current = "clear";
            onJump(focusItem);
          }}
        >
          Return to #{focusItem.mark.n}
        </button>
      )}
      {prevItem && nextItem && (
        <span className="try-return-step" role="group" aria-label="Step unresolved marks">
          <button
            ref={prevBtnRef}
            type="button"
            className="mock-t try-return-jump"
            disabled={locked}
            title={lockTitle ?? `Previous unresolved mark (#${prevItem.mark.n})`}
            aria-label="Previous unresolved mark"
            onClick={() => onJump(prevItem)}
          >
            Prev
          </button>
          <button
            ref={nextBtnRef}
            type="button"
            className="mock-t try-return-jump"
            disabled={locked}
            title={lockTitle ?? `Next unresolved mark (#${nextItem.mark.n})`}
            aria-label="Next unresolved mark"
            onClick={() => onJump(nextItem)}
          >
            Next
          </button>
        </span>
      )}
      <span
        className="try-return-target"
        data-kind={focusItem.target.kind}
        title={outcome ? outcome.detailText : targetShortLabel(focusItem.target)}
      >
        {targetShortLabel(focusItem.target)}
      </span>
      {activeItem && outcome?.canExplicitReload && onOpenSavedPath && (
        <button
          type="button"
          className="mock-t try-return-jump try-return-reload"
          disabled={locked}
          title={lockTitle ?? "Reloads the build at this saved path and loses unsaved state"}
          aria-label={reloadedToTarget
            ? `Reload saved path for mark ${activeItem.mark.n} (reloads build and loses unsaved state)`
            : `Open saved path for mark ${activeItem.mark.n} (reloads build and loses unsaved state)`}
          onClick={() => onOpenSavedPath(activeItem)}
        >
          {reloadedToTarget ? "Reload saved path" : "Open saved path"}
        </button>
      )}
      {outcome && (outcome.missingFrame || outcome.status === "unconfirmed-navigation" || outcome.status === "needs-reload") && (
        <span className="try-return-detail" role="status">{outcome.detailText}</span>
      )}
      {activeItem && (
        <button
          ref={clearBtnRef}
          type="button"
          className="mock-t try-return-jump try-return-clear"
          disabled={locked}
          title={lockTitle}
          onClick={() => {
            pendingFocusRef.current = "return";
            onClearShown();
          }}
        >
          Back to live
        </button>
      )}
    </div>
  );
}

/** Compact target/frame and session membership line shown inside a mark card in the Marks sidebar. */
export function TryMarkFrameMeta({
  target,
  sessionScope,
  isUnresolvedStatus,
  unresolvedInSession,
  showing,
  showAction,
  canReportHere,
  canNavigateFrame,
  reloadedToTarget = false,
  locked,
  lockTitle,
  onJump,
  onOpenSavedPath,
}: {
  target: TryFrameTarget;
  sessionScope: "current" | "earlier";
  isUnresolvedStatus: boolean;
  unresolvedInSession: boolean;
  showing: boolean;
  showAction: boolean;
  canReportHere: boolean;
  canNavigateFrame: boolean;
  reloadedToTarget?: boolean;
  locked: boolean;
  lockTitle?: string;
  onJump: () => void;
  onOpenSavedPath?: () => void;
}) {
  const showSessionTag = sessionScope === "current" || isUnresolvedStatus;
  const showTargetChip = unresolvedInSession || target.kind !== "missing-frame" || target.reason === "non-navigable-bookmark";
  const showExplicitReload = showing && !canReportHere && canNavigateFrame && !unresolvedInSession && canJumpToTarget(target) && Boolean(onOpenSavedPath);
  if (!showSessionTag && !showTargetChip && !showExplicitReload) return null;
  const actionLabel = target.kind === "missing-frame"
    ? "View note"
    : canReportHere
      ? (target.kind === "bookmark" ? "Open bookmark" : "Go to frame")
      : "Show mark";
  return (
    <div className="try-return-meta" data-kind={target.kind}>
      {showSessionTag && (
        <span className="try-return-session" data-scope={sessionScope}>
          {sessionScope === "current" ? "This session" : "Earlier session"}
        </span>
      )}
      {showTargetChip && (
        <span className="try-return-chip" data-kind={target.kind}>{targetShortLabel(target)}</span>
      )}
      {showAction && !showing && showTargetChip && (
        <button
          type="button"
          className="mock-t try-return-inline-btn"
          disabled={locked}
          title={lockTitle}
          onClick={onJump}
        >
          {actionLabel}
        </button>
      )}
      {showExplicitReload && onOpenSavedPath && (
        <>
          <button
            type="button"
            className="mock-t try-return-inline-btn try-return-reload"
            disabled={locked}
            title={lockTitle ?? "Reloads the build at this saved path and loses unsaved state"}
            onClick={onOpenSavedPath}
          >
            {reloadedToTarget ? "Reload saved path" : "Open saved path"}
          </button>
          <span className="try-return-reload-note">Reloads build and loses unsaved state.</span>
        </>
      )}
    </div>
  );
}
