import { openDecideAt } from "./decideLink";
import type { DecisionItem } from "./BoringDecisionDesk";
import "./shellV2Cockpit.css";

/** Header Decide button: opens the One Decide page (no popup dialog). */
export function ShellV2DecideSheet({ count, onDecide }: {
  count: number | null;
  onDecide?: () => void;
}) {
  return (
    <button
      type="button"
      className="shell-v2-link"
      data-testid="shell-v2-decide-open"
      title={count === null ? "Status unknown" : `${count} open across all projects`}
      onClick={() => (onDecide ? onDecide() : openDecideAt())}
    >
      Decide{(count === null || count > 0) && <span className="shell-v2-decide-count">{count === null ? "—" : count}</span>}
    </button>
  );
}

/** Header Decide button wrapper kept compatible with existing callers. */
export function ShellV2Decide({ count, onDecide, onOpenQueue }: {
  items?: DecisionItem[];
  count: number | null;
  queueOnly?: ReadonlyMap<string, number>;
  projectId?: string;
  onDecide?: () => void;
  onOpenQueue?: (id: string) => void;
}) {
  return <ShellV2DecideSheet count={count} onDecide={onDecide ?? (onOpenQueue ? () => openDecideAt() : undefined)} />;
}
