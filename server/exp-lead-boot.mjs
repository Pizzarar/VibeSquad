// E2 (@per, PLAN_PER_E2_E4_ARMS_1219; designs thanks to Carbon, Gemini app pass): lead boot diet arm `vs.lead_boot=full|clipped`.
//   full     today's successor prompt: the whole Brainstorm summary inlined.
//   clipped  the inlined summary is cut to MAX_INJECT_BRIEF_CHARS (6000) plus a pointer to the summary file.
// The arm is assigned once per lane lead chain and persisted in the lead's labels (the successor inherits the predecessor's
// label, so retries and handoffs keep it). OFF by default: no arm is assigned (and `full` is rendered) unless VS_LEAD_BOOT_ARM
// is set explicitly: `alternate` (fewest-leads-first per lane, like exp14-ctx.mjs), or `full` / `clipped` to force one.
// Pure functions; the caller injects the agent list and env. Fails open to full.

export const LEAD_BOOT_LABEL = "vs.lead_boot";
export const LEAD_BOOT_ARMS = Object.freeze(["full", "clipped"]);
/** Same cap the spawn hook uses for an inlined brief (MAX_INJECT_BRIEF_CHARS in hooks/agent-duties.ts). */
export const LEAD_BOOT_CLIP_CHARS = 6_000;

const norm = (s) => String(s ?? "").trim().toLowerCase();

export function normalizeLeadBoot(v) {
  const s = norm(v);
  return LEAD_BOOT_ARMS.includes(s) ? s : "";
}

/** Clip `text` to <= `max` chars of content (cut at a newline when one is near the end) plus a pointer line. */
export function clipSummary(text, pointer, max = LEAD_BOOT_CLIP_CHARS) {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  const cut = t.lastIndexOf("\n", max);
  const kept = t.slice(0, cut > max / 2 ? cut : max);
  return `${kept}\n[... ${t.length - kept.length} more chars not shown; read ${pointer}]`;
}

const leadsOfLane = (agents, { lane, team }) => (agents ?? []).map((a) => a?.agent ?? a).filter((a) => {
  const l = a?.labels ?? {};
  return norm(l.role) === "lead" && norm(l.lane) === norm(lane) && (!norm(team) || norm(l.team) === norm(team));
});

/**
 * The arm for a new lead of `lane`: "" = no arm (disabled, or fail-open). Order: the predecessor's persisted label (the chain
 * keeps one arm), then any lead of the lane that already carries one, then a fresh assignment per `mode`.
 */
export function decideLeadBoot({ mode = "", oldLead, agents, lane, team } = {}) {
  const m = norm(mode);
  // Validate the mode first: an unrecognized one is off, even when the predecessor carries an arm.
  if (!m || (m !== "alternate" && !normalizeLeadBoot(m))) return "";
  try {
    const inherited = normalizeLeadBoot(oldLead?.labels?.[LEAD_BOOT_LABEL]);
    if (inherited) return inherited;
    const forced = normalizeLeadBoot(m);
    if (forced) return forced;
    if (m !== "alternate" || !norm(lane)) return "";
    const leads = leadsOfLane(agents, { lane, team });
    const chain = leads.map((a) => normalizeLeadBoot(a.labels?.[LEAD_BOOT_LABEL])).find(Boolean);
    if (chain) return chain;
    // A new chain: pick the arm with fewer chains so far in this team (heads of chains are leads of any lane carrying a label).
    const counts = Object.fromEntries(LEAD_BOOT_ARMS.map((a) => [a, 0]));
    const seenLanes = new Map();
    for (const a of (agents ?? []).map((x) => x?.agent ?? x)) {
      const l = a?.labels ?? {};
      const arm = normalizeLeadBoot(l[LEAD_BOOT_LABEL]);
      if (!arm || norm(l.role) !== "lead" || (norm(team) && norm(l.team) !== norm(team))) continue;
      seenLanes.set(norm(l.lane), arm);
    }
    for (const arm of seenLanes.values()) counts[arm]++;
    return LEAD_BOOT_ARMS.reduce((best, a) => (counts[a] < counts[best] ? a : best), LEAD_BOOT_ARMS[0]);
  } catch {
    return "";
  }
}
