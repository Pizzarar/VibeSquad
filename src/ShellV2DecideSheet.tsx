import { openDecideAt } from "./decideLink";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import type { DecisionItem } from "./BoringDecisionDesk";
import "./shellV2Cockpit.css";

/** Header Decide button: opens the One Decide page (no popup dialog). */
export function ShellV2DecideSheet({ count, unreadable = 0, onDecide }: {
  count: number | null;
  unreadable?: number;
  onDecide?: () => void;
}) {
  const isUnknown = isDecideCountDash(count, unreadable);
  const badge = formatDecideCount(count, unreadable);
  const showBadge = isUnknown || (count !== null && count > 0);
  const label = count === null
    ? "Decide, count unknown"
    : unreadable > 0
      ? count > 0
        ? `Decide, ${count}+ open, ${unreadable} ${unreadable === 1 ? "chat" : "chats"} unreadable`
        : "Decide, count unavailable"
      : `Decide, ${count} open`;
  const title = count === null
    ? "Decide, count unknown"
    : unreadable > 0
      ? `${count > 0 ? `${count}+ open` : "Count unavailable"} (${unreadable} ${unreadable === 1 ? "chat" : "chats"} unreadable)`
      : `${count} open across all projects`;
  return (
    <button
      type="button"
      className="shell-v2-link"
      data-testid="shell-v2-decide-open"
      aria-label={label}
      title={title}
      onClick={() => (onDecide ? onDecide() : openDecideAt())}
    >
      Decide{showBadge && <span className="shell-v2-decide-count" data-unknown={isUnknown || undefined} aria-hidden="true">{badge}</span>}
    </button>
  );
}

/** Header Decide button wrapper kept compatible with existing callers. */
export function ShellV2Decide({ count, unreadable = 0, onDecide, onOpenQueue }: {
  items?: DecisionItem[];
  count: number | null;
  unreadable?: number;
  queueOnly?: ReadonlyMap<string, number>;
  projectId?: string;
  onDecide?: () => void;
  onOpenQueue?: (id: string) => void;
}) {
  return <ShellV2DecideSheet count={count} unreadable={unreadable} onDecide={onDecide ?? (onOpenQueue ? () => openDecideAt() : undefined)} />;
}
