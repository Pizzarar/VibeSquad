// Shared count of Decide proposals that still need action, per Squad (@desk A4 idea-2694).
// BoringProposalsWaiting publishes it; the project pills and the Decide summary read it so all four counts agree.
import { useSyncExternalStore } from "react";

export type ProposalCounts = Readonly<Record<string, number>>;
const EMPTY: ProposalCounts = {};
let current: ProposalCounts = EMPTY;
const subs = new Set<() => void>();

export function setProposalCounts(next: ProposalCounts): void {
  const a = Object.keys(next), b = Object.keys(current);
  if (a.length === b.length && a.every((k) => next[k] === current[k])) return;
  current = next;
  subs.forEach((f) => f());
}
export function useProposalCounts(): ProposalCounts {
  return useSyncExternalStore((f) => { subs.add(f); return () => void subs.delete(f); }, () => current, () => EMPTY);
}
