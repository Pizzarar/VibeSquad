import { openDecideAt } from "./decideLink";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import type { DecisionItem } from "./BoringDecisionDesk";
import "./shellV2Cockpit.css";

/** Header Decide button: opens the One Decide page (no popup dialog). */
export function ShellV2DecideSheet({ count, unreadable = 0, incomplete = false, onDecide }: {
  count: number | null;
  unreadable?: number;
  incomplete?: boolean;
  onDecide?: () => void;
}) {
  const partial = unreadable > 0 || incomplete;
  const isUnknown = isDecideCountDash(count, unreadable, incomplete);
  const badge = formatDecideCount(count, unreadable, incomplete);
  const showBadge = isUnknown || (count !== null && count > 0);
  const reason = unreadable > 0
    ? `${unreadable} ${unreadable === 1 ? "chat" : "chats"} unreadable`
    : "proposals incomplete";
  const label = count === null
    ? "Decide, count unknown"
    : partial
      ? count > 0
        ? `Decide, ${count}+ open, ${reason}`
        : "Decide, count unavailable"
      : `Decide, ${count} open`;
  const title = count === null
    ? "Decide, count unknown"
    : partial
      ? `${count > 0 ? `${count}+ open` : "Count unavailable"} (${reason})`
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
export function ShellV2Decide({ count, unreadable = 0, incomplete = false, onDecide, onOpenQueue }: {
  items?: DecisionItem[];
  count: number | null;
  unreadable?: number;
  incomplete?: boolean;
  queueOnly?: ReadonlyMap<string, number>;
  projectId?: string;
  onDecide?: () => void;
  onOpenQueue?: (id: string) => void;
}) {
  return <ShellV2DecideSheet count={count} unreadable={unreadable} incomplete={incomplete} onDecide={onDecide ?? (onOpenQueue ? () => openDecideAt() : undefined)} />;
}
