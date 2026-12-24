// Row order and the finished fold for the Timeline Gantt. Pure, so it can be tested without a browser.
export type OrderableRow = {
  key: string;
  category: "moving" | "frozen" | "waiting" | "planned" | "finished";
  isReadyToTry: boolean;
  isIdle: boolean;
  awaitingOwnerOk: boolean;
  dependsOn: string[];
  holdsUp: string[];
  endedAt: number | null;
  estimate: { projectedEndMs: number | null };
  liveWord?: "Live since" | "Finished";
};

export const FINISHED_FOLD_KEY = "vs.timeline.finished.v1";
type Store = Pick<Storage, "getItem" | "setItem">;
/** Reading `localStorage` itself can throw, so callers pass a getter. */
export function readFinishedOpen(store: () => Store): boolean {
  try { return store().getItem(FINISHED_FOLD_KEY) === "1"; } catch { return false; }
}
export function writeFinishedOpen(store: () => Store, open: boolean) {
  try { store().setItem(FINISHED_FOLD_KEY, open ? "1" : "0"); } catch { /* storage may be unavailable */ }
}

/** Soonest first: no owner OK needed, then the earliest estimate, then the recorded order. A row never comes before planned work it waits for. */
function soonestFirst<T extends OrderableRow>(planned: T[]): T[] {
  const end = (r: T) => r.estimate.projectedEndMs ?? Infinity;
  const left = [...planned].sort((a, b) =>
    Number(a.awaitingOwnerOk) - Number(b.awaitingOwnerOk) || (end(a) === end(b) ? 0 : end(a) - end(b)));
  const waiting = new Set(left.map(r => r.key));
  const out: T[] = [];
  const byKey = new Map(left.map(r => [r.key, r]));
  /** Every row still waiting that this one needs first, itself included when it is in a loop. */
  const needs = (r: T): Set<string> => {
    const seen = new Set<string>();
    const todo = [r];
    for (let x = todo.pop(); x; x = todo.pop()) {
      for (const k of x.dependsOn) if (k !== x.key && waiting.has(k) && !seen.has(k)) { seen.add(k); todo.push(byKey.get(k)!); }
    }
    return seen;
  };
  while (left.length) {
    let at = left.findIndex(r => !r.dependsOn.some(k => k !== r.key && waiting.has(k)));
    if (at < 0) {
      // Only dependency loops hold what is left. Start with the soonest row whose loop waits on nothing outside it, not one behind the loop.
      const need = new Map(left.map(r => [r.key, needs(r)]));
      at = left.findIndex(r => [...need.get(r.key)!].every(k => need.get(k)!.has(r.key)));
    }
    const [next] = left.splice(Math.max(0, at), 1);
    waiting.delete(next.key);
    out.push(next);
  }
  return out;
}

/** Top to bottom: planned (latest first, so what is up next touches the work in progress), in progress, finished (newest first). */
export function orderGanttRows<T extends OrderableRow>(rows: readonly T[]): T[] {
  const planned = rows.filter(r => r.category === "planned");
  const plannedKeys = new Set(planned.map(r => r.key));
  const moving = rows.filter(r => r.category === "moving");
  const holdsPlanned = (r: T) => r.holdsUp.some(k => plannedKeys.has(k));
  const waiting = rows.filter(r => r.category === "waiting");
  return [
    ...soonestFirst(planned).reverse(),
    // Moving rows that hold up planned work sit next to it, which keeps the connectors short.
    ...moving.filter(holdsPlanned),
    ...moving.filter(r => !holdsPlanned(r)),
    ...waiting.filter(r => !r.isReadyToTry && !r.isIdle),
    ...waiting.filter(r => r.isReadyToTry && !r.isIdle),
    ...rows.filter(r => r.category === "frozen"),
    ...waiting.filter(r => r.isIdle),
    ...rows.filter(r => r.category === "finished").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)),
  ];
}

/** "Live · 12". Rows that finished without going live are not called live. */
export function finishedFoldLabel(finished: readonly Pick<OrderableRow, "liveWord">[]): string {
  const live = finished.filter(r => r.liveWord === "Live since").length;
  const word = live === finished.length ? "Live" : live === 0 ? "Finished" : "Live and finished";
  return `${word} · ${finished.length}`;
}
