// A3 (docs/PLAN_DESK_ONE_TAP_APPLY.md): pure helpers that find a named proposal in chat text.
// No React, no network: test/desk-apply-a3-chat.test.mjs imports this directly.
//
//   ```vs:promise
//   proposal: prop-83bab5ab
//   lane: studio-scheduler        (optional)
//   ```
import { LANE_SLUG } from "./decisionLogic.ts";

export const PROPOSAL_ID = /\bprop-[0-9a-f]{8}\b/g;
const PROPOSAL_ID_ONE = /^prop-[0-9a-f]{8}$/;
export const PROMISE_MARKER = "vs:promise";

export type PromiseRef = { proposalId: string; laneId?: string };

/** Parse the body of a vs:promise fence. Needs a well-formed proposal id; a bad `lane:` is dropped, not trusted. */
export function parsePromiseFence(body: string): PromiseRef | null {
  let proposalId = "";
  let laneId: string | undefined;
  for (const line of String(body ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const f = /^\s*([A-Za-z]+)\s*:\s*(.*?)\s*$/.exec(line);
    if (!f) continue;
    const key = f[1].toLowerCase();
    const val = f[2].replace(/`/g, "").trim();
    if (key === "proposal" && !proposalId && PROPOSAL_ID_ONE.test(val)) proposalId = val;
    else if (key === "lane" && !laneId && LANE_SLUG.test(val.replace(/^@/, ""))) laneId = val.replace(/^@/, "");
  }
  return proposalId ? { proposalId, ...(laneId ? { laneId } : {}) } : null;
}

/** Unique proposal ids named in text, in order of first mention. Ids inside vs:promise fences are skipped via `skip`. */
export function proposalIdsIn(text: string, skip: ReadonlySet<string> = new Set()): string[] {
  const seen: string[] = [];
  for (const m of String(text ?? "").matchAll(PROPOSAL_ID)) {
    if (!skip.has(m[0]) && !seen.includes(m[0])) seen.push(m[0]);
  }
  return seen;
}

const NEGATED_APPLY = /\b(?:don'?t|dont|do\s+not|doesn'?t|never|not|no|won'?t|can'?t|cannot|without|skip|avoid|hold\s+off(?:\s+on)?)\s+(?:(?!(?:and|then|but|so|plus)\s)[a-z']+\s+){0,2}?apply(?:ing)?\b/i;

function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u02BC\u2032]/g, "'");
}

/** A negated Apply phrase suppresses its named IDs, leaving other clauses eligible. */
export function negatedProseApplyIds(text: string): string[] {
  const scope = new RegExp(`${NEGATED_APPLY.source}([^.?!;:\n]*?)(?=(?:,?\\s+)(?:but|then|and|so|plus)\\s+(?:please\\s+)?(?:apply|approve|review|consider)\\b|[.?!;:\n]|$)`, "gi");
  return Array.from(normalizeApostrophes(text).matchAll(scope)).flatMap(match => proposalIdsIn(match[1]));
}

/** The proposal a vs:decision option offers to Apply: the option must say "apply" AND name a prop id. */
export function applyProposalIn(option: string): string | null {
  const text = normalizeApostrophes(String(option ?? "")); // M1: "Don\u2019t" (curly) negates like "Don't"
  if (!/\bapply\b/i.test(text)) return null;
  // L1: only a negation directly governing "apply" cancels it ("Apply prop-x and stop the old lane" stays an Apply). m3: "Don't apply prop-x yet" / "Do not apply" / "Never apply" must not offer the Apply card.
  // Rework 4 m3: a joining word between the negation and "apply" ends its scope ("Skip review and apply prop-x", "Don't wait, then apply prop-x" are Apply options). "or"/"nor" keep it ("Don't merge or apply prop-x").
  if (NEGATED_APPLY.test(text)) return null;
  return proposalIdsIn(text)[0] ?? null;
}

/** Prop ids named only by negated Apply options ("Don't apply prop-x yet"): they get no card and no chip. */
export function negatedApplyIds(d: { action: string; alternatives: readonly string[] }): string[] {
  const out: string[] = [];
  for (const option of [d.action, ...d.alternatives]) {
    if (/\bapply(?:ing)?\b/i.test(option) && !applyProposalIn(option)) out.push(...proposalIdsIn(option));
  }
  return out;
}

/** First Apply-with-prop-id among a decision's action and alternatives (idea-2697). */
export function decisionApplyProposal(d: { action: string; alternatives: readonly string[] }): string | null {
  for (const option of [d.action, ...d.alternatives]) {
    const id = applyProposalIn(option);
    if (id) return id;
  }
  return null;
}
