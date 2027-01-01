// Pure logic for compact parallel progress across promise parts.
// Zero React dependencies so node tests can import directly.
import {
  countDonePieces,
  lastChangeDisplay,
  partDoneShare,
  type PromisePart,
} from "./timelinePromiseLogic.ts";

export type PartParallelState = "active" | "waiting" | "completed" | "unknown";

export type PartProgressItem = {
  id: string;
  title: string;
  state: PartParallelState;
  donePieces: number;
  totalPieces: number;
  share: number;
  ready: boolean;
  workingUnavailable: boolean;
  lastChangeAt: string | null;
  progressLabel: string;
  accessibleLabel: string;
};

export type PartsParallelSummary = {
  total: number;
  active: number;
  waiting: number;
  completed: number;
  unknown: number;
  workingUnavailable: boolean;
  items: PartProgressItem[];
  summaryAccessibleLabel: string;
};

const STATE_ORDER: Record<PartParallelState, number> = {
  active: 0,
  unknown: 1,
  waiting: 2,
  completed: 3,
};

export function partStateLabel(state: PartParallelState): string {
  switch (state) {
    case "active":
      return "Active";
    case "waiting":
      return "Waiting";
    case "completed":
      return "Completed";
    case "unknown":
      return "Unknown";
  }
}

export function partStateGlyph(state: PartParallelState): string {
  switch (state) {
    case "active":
      return "▶";
    case "waiting":
      return "○";
    case "completed":
      return "✓";
    case "unknown":
      return "?";
  }
}

/**
 * Classify a single promise part strictly from actual data fields.
 * Never infers concurrency from `part.working.length`: any non-empty
 * live working list means this part is Active (1 active part).
 */
export function classifyPartParallelState(
  part: Pick<PromisePart, "ready" | "pieces" | "working">,
  opts?: { workingUnavailable?: boolean },
): PartParallelState {
  if (!part || !Array.isArray(part.pieces)) return "unknown";
  const workingUnavailable = opts?.workingUnavailable === true;
  const hasValidWorking = Array.isArray(part.working);

  if (workingUnavailable || !hasValidWorking) {
    // Completion state is still known from pieces/ready, but an incomplete part
    // cannot be labelled waiting when live worker state is unavailable.
    return part.ready === true ? "completed" : "unknown";
  }

  if (part.working.length > 0) return "active";
  if (part.ready === true) return "completed";
  return "waiting";
}

function formatProgressLabel(done: number, total: number, state: PartParallelState): string {
  if (total === 0) return state === "completed" ? "Ready" : "No pieces";
  return `${done}/${total}`;
}

export function buildPartsParallelSummary(
  parts: readonly PromisePart[],
  opts?: { workingUnavailable?: boolean; nowMs?: number },
): PartsParallelSummary {
  const workingUnavailable = opts?.workingUnavailable === true;
  const nowMs = opts?.nowMs;
  const safeParts = Array.isArray(parts) ? parts : [];

  let active = 0;
  let waiting = 0;
  let completed = 0;
  let unknown = 0;

  const indexed = safeParts.map((part, idx) => {
    const state = classifyPartParallelState(part, { workingUnavailable });
    if (state === "active") active += 1;
    else if (state === "waiting") waiting += 1;
    else if (state === "completed") completed += 1;
    else unknown += 1;

    const pieces = Array.isArray(part.pieces) ? part.pieces : [];
    const { done, total } = countDonePieces(pieces);
    const share = partDoneShare({ pieces, ready: part.ready === true });
    const progressLabel = formatProgressLabel(done, total, state);
    const lc = lastChangeDisplay(part.lastChange, nowMs);
    const pieceText = total > 0 ? `${done} of ${total} pieces done` : "no pieces listed";
    const unavailableNote =
      workingUnavailable && state === "completed"
        ? ", live work status unavailable"
        : workingUnavailable && state === "unknown"
          ? ", could not load who is working"
          : "";
    const accessibleLabel = `${part.title}, ${partStateLabel(state)}, ${pieceText}${unavailableNote}. Open part details.`;

    const item: PartProgressItem = {
      id: part.id,
      title: part.title,
      state,
      donePieces: done,
      totalPieces: total,
      share,
      ready: part.ready === true,
      workingUnavailable,
      lastChangeAt: lc?.time ?? null,
      progressLabel,
      accessibleLabel,
    };
    return { item, idx };
  });

  indexed.sort((a, b) => STATE_ORDER[a.item.state] - STATE_ORDER[b.item.state] || a.idx - b.idx);

  const total = safeParts.length;
  const countPartsWord = total === 1 ? "part" : "parts";
  const summaryParts = [
    `${total} ${countPartsWord}`,
    `${active} active`,
    `${waiting} waiting`,
    `${completed} completed`,
    `${unknown} unknown`,
  ];
  if (workingUnavailable) {
    summaryParts.push("live work status unavailable");
  }

  return {
    total,
    active,
    waiting,
    completed,
    unknown,
    workingUnavailable,
    items: indexed.map((entry) => entry.item),
    summaryAccessibleLabel: `Parallel parts progress: ${summaryParts.join(", ")}`,
  };
}

/**
 * Compute the next focused index for a roving-tabindex keyboard group.
 * Returns null if the key is not a navigation key or count is 0.
 */
export function nextRovingIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 0) return null;
  const safe = currentIndex >= 0 && currentIndex < count ? currentIndex : 0;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (safe + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (safe - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}
