/** Decide what the Pitch draft becomes when a room opens. The owner's local text always wins: a non-empty local draft
 * is kept, and so is a local draft the owner deliberately emptied (`touched`). A queued handoff is appended after
 * non-empty local text (blank-line separator) instead of replacing it. Returns the new text, or null for "leave as is". */
export function seedConferenceDraft(o: { local: string; touched: boolean; server?: string | null; handoff?: string | null }): string | null {
  const local = o.local ?? "";
  if (o.handoff) return local.trim() ? `${local.replace(/\s+$/, "")}\n\n${o.handoff}` : o.handoff;
  if (!local && !o.touched && o.server) return o.server;
  return null;
}
