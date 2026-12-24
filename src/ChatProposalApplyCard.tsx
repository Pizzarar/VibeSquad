import { useLayoutEffect, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { ProposalApplyCard } from "./ProposalApplyCard";
import { ProposalName } from "./ProposalName";

// The earliest mounted slot owns the card across chat and the Decision Desk.
// Keep other slots in mount order so unmounting the owner hands off to the next slot.
const slots = new Map<string, Set<symbol>>();
const listeners = new Set<() => void>();
let owners: ReadonlyMap<string, symbol> = new Map();

function updateOwner(id: string, owner?: symbol) {
  const next = new Map(owners);
  if (owner) next.set(id, owner);
  else next.delete(id);
  owners = next;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useProposalOwners() {
  return useSyncExternalStore(subscribe, () => owners);
}

export function ChatProposalApplyCard(props: ComponentProps<typeof ProposalApplyCard>) {
  const { proposalId } = props;
  const token = useRef(Symbol());
  const owner = useProposalOwners().get(proposalId);
  const pendingFocus = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const slot = token.current;
    const group = slots.get(proposalId) ?? new Set<symbol>();
    group.add(slot);
    slots.set(proposalId, group);
    if (group.size === 1) updateOwner(proposalId, slot);
    return () => {
      group.delete(slot);
      if (!group.size) slots.delete(proposalId);
      if (owners.get(proposalId) === slot) updateOwner(proposalId, group.values().next().value);
      pendingFocus.current?.();
    };
  }, [proposalId]);

  if (owner === token.current) return <ProposalApplyCard {...props} />;
  if (!owner) return null;
  return <button type="button" className="btn ghost small tl-proposal-chip" onClick={() => {
    pendingFocus.current?.();
    pendingFocus.current = focusApplyControl(proposalId);
  }}>View <ProposalName teamId={props.teamId} id={proposalId} /></button>;
}

const APPLY_CONTROL = '[data-testid="proposal-apply-btn"],[data-testid="proposal-apply-review"],[data-testid="proposal-apply-undo"],[data-testid="proposal-apply-open"]';

/**
 * Reveal the matching card and focus its primary control once available.
 * Returns a focus cleanup, or null when the chat has no card to reveal.
 * Center the control to clear the "Follow output" bar.
 */
export function focusApplyControl(id: string, chipScope?: ParentNode): (() => void) | null {
  const cardSelector = `[data-testid="proposal-apply-card"][data-proposal-id="${id}"]`;
  const card = document.querySelector<HTMLElement>(cardSelector);
  const dismissed = card ? null : document.querySelector<HTMLElement>(`[data-reopen-apply][data-proposal-id="${id}"]`);
  const mounting = card || dismissed ? null : chipScope?.querySelector<HTMLElement>(`[data-testid="decision-apply-slot"][data-proposal-id="${id}"]`);
  const chipSelector = `[data-testid="tl-proposal-chip-${id}"]`;
  const chip = !card && !dismissed && !mounting && chipScope
    ? chipScope.querySelector<HTMLButtonElement>(chipSelector) ?? document.querySelector<HTMLButtonElement>(chipSelector)
    : null;
  const host = card?.parentElement ?? dismissed ?? mounting ?? chip?.closest(".tl-proposal-chips");
  if (!host) return null;
  const focus = () => {
    const control = host.querySelector(cardSelector)?.querySelector<HTMLElement>(APPLY_CONTROL);
    if (!control) return false;
    control.scrollIntoView?.({ block: "center" });
    control.focus({ preventScroll: true });
    return true;
  };
  if (focus()) return () => undefined;
  host.scrollIntoView?.({ block: "center" });
  if (card && card.getAttribute("aria-busy") !== "true") return () => undefined;
  const seen = new MutationObserver(() => { if (focus()) stop(); });
  const timer = setTimeout(stop, 10_000);
  function stop() { seen.disconnect(); clearTimeout(timer); }
  seen.observe(host, { childList: true, subtree: true });
  if (dismissed) dismissed.dispatchEvent(new Event("vs:reopen-apply"));
  chip?.click();
  return stop;
}
