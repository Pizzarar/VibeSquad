import { useSyncExternalStore } from "react";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import "./shellV2NeedsChip.css";

/**
 * The header's `Needs you · N` chip. It is a count plus a link to THE Needs-you panel (the right stack): the right stack publishes
 * the count of the cards it lists (cockpitNeeds), so the chip number is always the panel's. `hidden` counts asks in other projects that
 * the panel's project scope leaves out; they are never "all clear" (clicking the chip widens the panel to all projects).
 */
export type NeedsChipState = { count: number; hidden: number; incomplete?: boolean; unreadable?: number; loading?: boolean };
let state: NeedsChipState | null = null;
const listeners = new Set<() => void>();
export function publishNeedsChip(next: NeedsChipState | null) {
  if (state === next || (state && next
    && state.count === next.count
    && state.hidden === next.hidden
    && Boolean(state.incomplete) === Boolean(next.incomplete)
    && Boolean(state.loading) === Boolean(next.loading)
    && (state.unreadable ?? 0) === (next.unreadable ?? 0))) return;
  state = next;
  listeners.forEach(listener => listener());
}
export const useNeedsChip = () => useSyncExternalStore(
  listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => state, () => null);

export const NEEDS_CHIP_OPEN_EVENT = "vs:needs-chip-open";

export function ShellV2NeedsChip() {
  const chip = useNeedsChip();
  if (!chip) return null;
  const total = chip.count + chip.hidden;
  const unreadable = chip.unreadable ?? 0;
  const incomplete = Boolean(chip.incomplete);
  const unknown = isDecideCountDash(total, unreadable, incomplete);
  const partial = !unknown && (incomplete || unreadable > 0);
  const display = unknown ? "—" : partial ? formatDecideCount(chip.count, unreadable, incomplete) : String(chip.count);
  const label = <>Needs you · <b data-testid="needs-chip-count" data-unknown={unknown || undefined}>{display}</b>{chip.hidden > 0 && <span className="shell-v2-needs-chip-hidden"> +{chip.hidden} other</span>}</>;
  if (unknown) return <button type="button" className="shell-v2-needs-chip" data-testid="shell-v2-needs-chip" data-unknown="true"
    title="Some asks couldn't be checked. Opens Needs you." onClick={() => window.dispatchEvent(new CustomEvent(NEEDS_CHIP_OPEN_EVENT))}>{label}</button>;
  if (total === 0) return <button type="button" className="shell-v2-needs-chip" data-testid="shell-v2-needs-chip" data-empty="true"
    title="Nothing needs you in any project. Opens Done recently." onClick={() => window.dispatchEvent(new CustomEvent(NEEDS_CHIP_OPEN_EVENT))}>{label}</button>;
  return <button type="button" className="shell-v2-needs-chip" data-testid="shell-v2-needs-chip"
    title={partial
      ? `At least ${total} waiting (some couldn't be checked). Opens Needs you.`
      : chip.hidden > 0 ? `${chip.count} here, ${chip.hidden} in other projects. Opens Needs you for all projects.` : `${chip.count} waiting. Opens Needs you.`}
    onClick={() => window.dispatchEvent(new CustomEvent(NEEDS_CHIP_OPEN_EVENT))}>{label}</button>;
}
