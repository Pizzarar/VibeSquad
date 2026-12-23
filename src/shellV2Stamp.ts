// @art U7 weird layer: the ONE state-to-stamp mapping. A stamp only repeats what the read layer beside it already says.
import { AUTHORIZED_WORK_PREFIX, type SchedulerWork } from "./shellV2Logic.ts";

export const STAMPS = ["PROMISED", "HELD", "CROSS-CHECKED"] as const;
export type Stamp = (typeof STAMPS)[number];

/** Any card, unit, inbox item or proposal row. Every field is optional: a missing one means "not known", never a guess. */
export type StampItem = Partial<Pick<SchedulerWork, "workId" | "state" | "dispatch" | "writerProvenance">> & {
  /** Proposal rows (WaitingRow): the server's own authorization state. */
  authorizationState?: string | null;
};

const family = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");

/** The scheduler records outcome "passed" only for a binding verdict. It must be the latest step, and every writer family must be known and different. */
function crossChecked({ dispatch, writerProvenance }: StampItem): boolean {
  const last = Array.isArray(dispatch?.attempts) ? dispatch.attempts.at(-1) : undefined;
  const reviewer = family(last?.family);
  if (last?.profile !== "Review" || last.outcome !== "passed" || !reviewer) return false;
  const writers = Array.isArray(writerProvenance) ? writerProvenance.map(writer => family(writer?.family)) : [];
  return writers.length > 0 && writers.every(writer => writer && writer !== reviewer);
}

/** HELD wins (it is what stops the card now), then CROSS-CHECKED, then PROMISED. Null when the client has no such fact. */
export function stampFor(item: StampItem | null | undefined): Stamp | null {
  if (!item) return null;
  if (item.state === "held" || item.state === "parked") return "HELD";
  if (crossChecked(item)) return "CROSS-CHECKED";
  if (item.authorizationState === "authorized" || item.workId?.startsWith(AUTHORIZED_WORK_PREFIX)) return "PROMISED";
  return null;
}
