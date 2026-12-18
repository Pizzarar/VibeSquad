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

// Whether the pending-proposal check has answered, so Decide never claims all-clear before it knows (R4 M1).
export type ProposalStatus = "loading" | "ready" | "error";
let status: ProposalStatus = "loading";
const statusSubs = new Set<() => void>();
export function setProposalStatus(next: ProposalStatus): void {
  if (next === status) return;
  status = next;
  statusSubs.forEach((f) => f());
}
export function useProposalStatus(): ProposalStatus {
  return useSyncExternalStore((f) => { statusSubs.add(f); return () => void statusSubs.delete(f); }, () => status, () => "loading");
}
