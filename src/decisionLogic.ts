// E2 (docs/PLAN_ANDROID_END_STATE.md Phase 2): the structured Overlord escalation. Pure, no React: test/decision-card.test.mjs imports this directly.
//
//   ```vs:decision
//   summary: Merge of unit-x is blocked: 2 tests fail on master.
//   do: Rebase unit-x on master and rerun the suite
//   alt: Merge anyway and fix forward
//   alt: Hold the merge until the owner reviews
//   vs:riff @and
//   ```
//
// `summary` is required. A `kind: answer` question can omit `do`. The optional riff route must be a lane slug.
import { decodeChatTransfer, messageSource, messageSourceRef } from "./contextChipLogic.ts";

export const DECISION_MARKER = "vs:decision";
export const DECISION_MAX_ALTS = 6;
const FIELD_MAX = 240;

export type Decision = {
  summary: string;
  /** What the owner's answer changes (optional `decides:` line). */
  decides?: string;
  action: string;
  kind?: "answer";
  alternatives: string[];
  /** Lane slug of the Buddy to jump to, without the `@`. */
  riffLane: string | null;
};

export type DecisionOffer = Decision & { id: string; sourceRef?: string };

/** A lane id as teams.json writes it: lowercase letters/digits, `-` or `_` inside. Rejects paths, spaces, markup. */
export const LANE_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, FIELD_MAX);

/** `@and`, `and`, `` `@and` `` -> `and`; null when it is not a lane slug. */
export function parseRiffLane(raw: string): string | null {
  const v = raw.replace(/`/g, "").trim().replace(/^@/, "");
  return LANE_SLUG.test(v) ? v : null;
}

/** Parse the body of a vs:decision fence. */
export function parseDecision(body: string): Decision | null {
  let summary = "";
  let decides = "";
  let action = "";
  let answer = false;
  let riffLane: string | null = null;
  const alternatives: string[] = [];
  for (const line of String(body ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const t = line.trim();
    if (!t || /^```/.test(t)) continue;
    const riff = /^(?:vs:riff|riff)\s*:?\s+(\S+)\s*$/i.exec(t);
    if (riff) {
      riffLane = parseRiffLane(riff[1]);
      continue;
    }
    const f = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(t);
    if (!f) continue;
    const key = f[1].toLowerCase();
    const val = clip(f[2]);
    if (!val) continue;
    if (key === "kind" && val.toLowerCase() === "answer") answer = true;
    else if (key === "summary" && !summary) summary = val;
    else if (key === "decides" && !decides) decides = val;
    else if ((key === "do" || key === "action" || key === "recommend") && !action) action = val;
    else if ((key === "alt" || key === "alternative" || key === "option") && alternatives.length < DECISION_MAX_ALTS) alternatives.push(val);
  }
  if (!summary || (!action && !answer)) return null;
  return {
    summary,
    ...(decides ? { decides } : {}),
    action,
    ...(answer ? { kind: "answer" as const } : {}),
    alternatives: alternatives.filter((a) => a.toLowerCase() !== action.toLowerCase()),
    riffLane,
  };
}

/** Stable, agent-free id (same scheme as send-to / spin-off): the dismissal follows the card text across resumes and devices. */
export function decisionCardId(_agentId: string, d: Decision, sourceRef?: string): string {
  const fields = [d.summary, ...(d.decides ? [d.decides] : []), d.action, ...d.alternatives];
  if (d.kind === "answer" && sourceRef) fields.push(sourceRef);
  const text = fields.join("\n").replace(/\s+/g, " ").trim().toLowerCase();
  // Preserve the persisted FNV-1a IDs of existing decision cards.
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `decision:*:${d.riffLane ?? "-"}:${hash.toString(36)}`;
}

/** Normalize a project/origin scope key (lowercase, trimmed). Empty string when absent. */
export function normalizeAskScope(scope?: string | null): string {
  return String(scope ?? "").trim().toLowerCase();
}

/**
 * Canonical ask id for a chat decision card in a project/origin scope.
 * Keeps `decisionCardId`'s agent-free base id so dismissals survive agent resumes and work across devices,
 * while keeping identical choice asks from different projects distinct. Non-`decision:` and already-scoped ids pass through.
 */
export function scopedChatAskId(baseId: string, scope?: string | null): string {
  const raw = String(baseId ?? "");
  if (!raw || raw.startsWith("decision-p:") || !raw.startsWith("decision:")) return raw;
  const normScope = normalizeAskScope(scope);
  if (!normScope) return raw;
  return `decision-p:${encodeURIComponent(normScope)}:${raw.slice("decision:".length)}`;
}

/** Extract the legacy unscoped `decision:*:...` base id and optional project scope from a chat ask id. */
export function parseScopedChatAskId(id: string): { baseId: string; scope: string | null } {
  const raw = String(id ?? "");
  if (!raw.startsWith("decision-p:")) return { baseId: raw, scope: null };
  const rest = raw.slice("decision-p:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return { baseId: raw, scope: null };
  let scope = rest.slice(0, sep);
  try {
    scope = decodeURIComponent(scope);
  } catch {
    // keep raw segment
  }
  return { baseId: `decision:${rest.slice(sep + 1)}`, scope: normalizeAskScope(scope) || null };
}

/** Per-occurrence dismissal/send key when a chat ask carries a message sourceRef (keeps new asks with identical wording open). */
export function chatAskDismissKey(canonicalId: string, sourceRef?: string | null): string {
  const ref = String(sourceRef ?? "").trim();
  return ref ? `${canonicalId}@${ref}` : canonicalId;
}

/**
 * Compute base chat ask ids (`decision:*:...`) that appear in 2+ distinct scopes/projects.
 * Legacy unscoped dismissals cannot tell those projects apart, so callers must keep both asks visible.
 */
export function ambiguousChatAskBases(
  entries: Iterable<{ baseId: string; scope?: string | null }>,
): Set<string> {
  const scopesByBase = new Map<string, Set<string>>();
  for (const entry of entries) {
    const scope = normalizeAskScope(entry.scope);
    if (!entry.baseId || !scope) continue;
    const set = scopesByBase.get(entry.baseId) ?? new Set<string>();
    set.add(scope);
    scopesByBase.set(entry.baseId, set);
  }
  const out = new Set<string>();
  for (const [baseId, scopes] of scopesByBase) {
    if (scopes.size > 1) out.add(baseId);
  }
  return out;
}

/**
 * True only when an agent's active owner `needs-you` label explicitly matches the answered chat ask summary.
 * Prevents answering an unlogged chat ask from clearing an unrelated `needs-you` label on the same agent.
 */
export function needsYouMatchesChatOffer(
  ny: { reason: string; at?: string } | null | undefined,
  offer: Pick<Decision, "summary">,
): boolean {
  if (!ny) return false;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const reason = norm(ny.reason);
  const summary = norm(offer.summary);
  return reason.length > 0 && reason === summary;
}

type DecisionWithdraw = { __withdraw: true; summary: string; supersedes: string };

const EXPLICIT_WITHDRAW_KIND_RE = /^(?:withdraw|withdrawn|cancel|cancelled|canceled|supersede|superseded)$/i;
const EXPLICIT_WITHDRAW_STATUS_RE = /^(?:withdrawn|cancelled|canceled|superseded)$/i;
const EXPLICIT_WITHDRAW_BOOL_RE = /^(?:true|1|yes)$/i;

/** Parse an explicit withdrawal marker block inside a vs:decision fence (never treats status: closed/resolved as withdrawn). */
function parseDecisionWithdraw(body: string): DecisionWithdraw | null {
  let summary = "";
  let supersedes = "";
  let withdrawn = false;
  for (const line of String(body ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const t = line.trim();
    if (!t || /^```/.test(t)) continue;
    const f = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(t);
    if (!f) continue;
    const key = f[1].toLowerCase();
    const val = clip(f[2]);
    if (!val) continue;
    if (key === "kind" && EXPLICIT_WITHDRAW_KIND_RE.test(val)) withdrawn = true;
    else if (key === "status" && EXPLICIT_WITHDRAW_STATUS_RE.test(val)) withdrawn = true;
    else if (key === "withdrawn" && EXPLICIT_WITHDRAW_BOOL_RE.test(val)) withdrawn = true;
    else if (key === "supersedes" && !supersedes) supersedes = val;
    else if (key === "summary" && !summary) summary = val;
  }
  if (!withdrawn || (!summary && !supersedes)) return null;
  return { __withdraw: true, summary, supersedes };
}

function withdrawMatchesOffer(w: DecisionWithdraw, offer: DecisionOffer): boolean {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const matches = (target: string) => {
    const t = norm(target);
    if (!t) return false;
    return norm(offer.id) === t
      || Boolean(offer.sourceRef && norm(offer.sourceRef) === t)
      || norm(offer.summary) === t
      || norm(parseScopedChatAskId(offer.id).baseId) === t;
  };
  return Boolean((w.supersedes && matches(w.supersedes)) || (w.summary && matches(w.summary)));
}

/** A fence nested in another fence is an example. */
function fenceItemsFromText(agentId: string, text: string, sourceRef?: string): (DecisionOffer | DecisionWithdraw | null)[] {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let outer: { ch: string; len: number } | null = null;
  let block: string[] | null = null;
  const items: (DecisionOffer | DecisionWithdraw | null)[] = [];
  const add = (lines: string[]) => {
    const body = lines.join("\n");
    const w = parseDecisionWithdraw(body);
    if (w) {
      items.push(w);
      return;
    }
    const d = parseDecision(body);
    items.push(d ? { ...d, id: decisionCardId(agentId, d, sourceRef), ...(sourceRef ? { sourceRef } : {}) } : null);
  };
  for (const line of lines) {
    const f = /^\s{0,3}(`{3,}|~{3,})\s*(\S*)\s*$/.exec(line);
    if (block) {
      if (f && f[1][0] === "`" && f[1].length >= 3 && !f[2]) {
        add(block);
        block = null;
      } else block.push(line);
    } else if (outer) {
      if (f && f[1][0] === outer.ch && f[1].length >= outer.len && !f[2]) outer = null;
    } else if (f) {
      if (f[1] === "```" && f[2].toLowerCase() === DECISION_MARKER) block = [];
      else outer = { ch: f[1][0], len: f[1].length };
    }
  }
  if (block) add(block);
  return items;
}

function decisionsFromText(agentId: string, text: string, sourceRef?: string): (DecisionOffer | null)[] {
  return fenceItemsFromText(agentId, text, sourceRef).map((item) => (item && "__withdraw" in item ? null : item));
}

export function decisionFromText(agentId: string, text: string, sourceRef?: string): DecisionOffer | null {
  return decisionsFromText(agentId, text, sourceRef).at(-1) ?? null;
}

type DecisionEntry = NonNullable<Parameters<typeof messageSourceRef>[1]> & {
  item?: { owner?: boolean; senderId?: string; serverPing?: boolean; resume?: boolean; origin?: string };
};

type UserReply = { chatId: string; text: string; transferRef?: string };

const isChoiceReply = (text: string) =>
  text.startsWith("Approved: ") || text.startsWith("Not the recommended fix. Do this instead: ");

function isOwnerUserMessage(item: DecisionEntry["item"]): item is { type: "user_message"; text: string } {
  return item?.type === "user_message"
    && typeof item.text === "string"
    && item.text.trim().length > 0
    && !item.senderId
    && !item.serverPing
    && !item.resume
    && item.owner !== false
    && item.origin !== "bg-wake";
}

function parseUserReply(agentId: string, entry: DecisionEntry | undefined): UserReply | null {
  if (!entry || !isOwnerUserMessage(entry.item)) return null;
  const text = entry.item.text.trim();
  const transfer = decodeChatTransfer(text);
  if (!transfer && !isChoiceReply(text)) return null;
  return { chatId: entry.sourceAgentId ?? agentId, text, transferRef: transfer?.sourceRef };
}

function matchesReply(offer: DecisionOffer, source: string, reply: UserReply, agentId: string): boolean {
  if (source !== reply.chatId && reply.chatId !== agentId) return false;
  if (reply.transferRef) return reply.transferRef === offer.sourceRef;
  if (isChoiceReply(reply.text)) {
    return approvalText(offer) === reply.text || offer.alternatives.some(alt => alternativeText(alt) === reply.text);
  }
  return false;
}

export function chatDecisionStates(
  agentId: string,
  entries: readonly DecisionEntry[],
  isDismissed: (id: string, sourceRef?: string) => boolean = () => false,
) {
  const offers = new Map<string, { offer: DecisionOffer; chatId: string; answered: boolean; withdrawn: boolean }>();
  for (const entry of entries) {
    const chatId = entry.sourceAgentId ?? agentId;
    const item = entry.item;
    if (typeof item?.text !== "string" || !item.text.trim()) continue;
    if (item.type === "assistant_message") {
      for (const parsed of fenceItemsFromText(agentId, item.text, messageSourceRef(agentId, entry))) {
        if (!parsed) continue;
        if ("__withdraw" in parsed) {
          for (const rec of offers.values()) {
            if (!rec.answered && !rec.withdrawn && withdrawMatchesOffer(parsed, rec.offer)) rec.withdrawn = true;
          }
          continue;
        }
        // Key by offer.id + sourceRef when present so a NEW ask with the same wording never inherits an earlier answered state.
        const key = parsed.sourceRef ? `${parsed.id}\u0000${parsed.sourceRef}` : parsed.id;
        const answered = offers.get(key)?.answered ?? false;
        offers.delete(key);
        offers.set(key, { offer: parsed, chatId, answered, withdrawn: false });
      }
    } else {
      const reply = parseUserReply(agentId, entry);
      if (!reply) continue;
      const replyTo = [...offers.values()].reverse().find(
        ({ offer, chatId: source, answered, withdrawn }) => !answered && !withdrawn && matchesReply(offer, source, reply, agentId),
      );
      if (replyTo) replyTo.answered = true;
    }
  }
  return [...offers.values()]
    .reverse()
    .filter(({ withdrawn }) => !withdrawn)
    .map(({ offer, answered }) => ({
      ...offer, answered: answered || isDismissed(offer.id, offer.sourceRef),
    }));
}

/** Show the newest offer or an older unanswered question. */
export function decisionFromEntries(
  agentId: string,
  entries: readonly (DecisionEntry | undefined)[],
  isDismissed: (id: string, sourceRef?: string) => boolean = () => false,
): DecisionOffer | null {
  let newest = true;
  const replies: UserReply[] = [];
  const withdrawals: DecisionWithdraw[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const reply = parseUserReply(agentId, entry);
    if (reply) {
      replies.push(reply);
      continue;
    }
    const it = entry?.item;
    if (it?.type !== "assistant_message" || typeof it.text !== "string" || !it.text.trim()) continue;
    const chatId = entry?.sourceAgentId ?? agentId;
    const parsedItems = fenceItemsFromText(agentId, it.text, messageSourceRef(agentId, entry));
    let offer: DecisionOffer | null = null;
    for (let j = parsedItems.length - 1; j >= 0; j--) {
      const p = parsedItems[j];
      if (!p) continue;
      if ("__withdraw" in p) withdrawals.push(p);
      else if (!offer) offer = p;
    }
    if (offer) {
      const matchIdx = replies.findIndex(r => matchesReply(offer, chatId, r, agentId));
      const withdrawn = withdrawals.some(w => withdrawMatchesOffer(w, offer));
      if (matchIdx !== -1) replies.splice(matchIdx, 1);
      else if (!withdrawn && !isDismissed(offer.id, offer.sourceRef) && (offer.kind === "answer" || newest)) return offer;
    }
    newest = false;
  }
  return null;
}

/** Whether a plain composer send to `agentId` may dismiss its pinned `kind: "answer"` card. */
export function canDismissPinnedAnswer(
  offer: DecisionOffer | null | undefined,
  opts: {
    agentId: string;
    predecessorId?: string;
    typedText: string;
    slashCommands: readonly string[];
    overrideText?: string;
    alreadyDismissed?: boolean;
    canAnswer?: boolean;
  },
): offer is DecisionOffer {
  if (!offer || offer.kind !== "answer") return false;
  if (opts.canAnswer === false || opts.alreadyDismissed) return false;
  if (opts.overrideText !== undefined) return false;
  const typed = opts.typedText.trim();
  if (!typed) return false;
  const knownCommands = new Set(opts.slashCommands.map((cmd) => cmd.toLowerCase()));
  if (knownCommands.has(typed.split(/\s/, 1)[0].toLowerCase())) return false;
  if (offer.sourceRef) {
    const origin = messageSource(offer.sourceRef)?.agentId;
    if (origin !== opts.agentId && (!opts.predecessorId || origin !== opts.predecessorId)) return false;
  }
  return true;
}

/** The text sent to the Overlord when the owner taps a button. Plain sentences: the Overlord reads them as the owner's reply. */
export const approvalText = (d: Pick<Decision, "action">): string => `Approved: ${d.action}. Go ahead.`;
export const alternativeText = (alt: string): string => `Not the recommended fix. Do this instead: ${alt}`;

/** Cap explicit and legacy answer questions among the open cards in the current feed. */
export function splitCreativeQuestions<T extends { squad: string; kind?: string; lean?: string; ts: number }>(
  items: readonly T[],
): { prominent: T[]; deferred: T[] } {
  const prominent: T[] = [];
  const deferred: T[] = [];
  const projects = new Set<string>();
  for (const item of [...items].sort((a, b) => a.ts - b.ts)) {
    const creative = item.kind === "answer" || (!item.kind && !item.lean?.trim());
    if (!creative) {
      prominent.push(item);
      continue;
    }
    const project = item.squad.toLowerCase();
    if (projects.has(project) || projects.size >= 3) {
      deferred.push(item);
      continue;
    }
    projects.add(project);
    prominent.push(item);
  }
  return { prominent, deferred };
}
