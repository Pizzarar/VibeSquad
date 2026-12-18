// Delivery observation for prompt sends whose adapter swallows errors (the hook adapter logs and returns undefined).
// The transport (runner-hooks send) records each outcome keyed by agent + exact text; a caller that must know whether
// a send landed (lead-handoff adoption) reads it back after the send. Bounded; keyed by text so concurrent sends do not collide.
import { createHash } from "node:crypto";

const MAX = 128;
const outcomes = new Map(); // key -> { ok, error }

const keyOf = (agentId, text) => `${agentId}\0${createHash("sha1").update(String(text)).digest("hex")}`;

export function recordSendOutcome(agentId, text, ok, error) {
  const k = keyOf(agentId, text);
  outcomes.delete(k);
  outcomes.set(k, { ok, ...(ok ? {} : { error: String(error?.message ?? error) }) });
  while (outcomes.size > MAX) outcomes.delete(outcomes.keys().next().value);
}

/** The most recent recorded outcome of sending exactly `text` to `agentId`, or undefined when unobserved. */
export function lastSendOutcome(agentId, text) {
  return outcomes.get(keyOf(agentId, text));
}

export function clearSendOutcome(agentId, text) {
  outcomes.delete(keyOf(agentId, text));
}

/** Wrap a send so its outcome is recorded; the rejection still propagates unchanged. */
export function observeSend(agentId, text, run) {
  clearSendOutcome(agentId, text);
  return Promise.resolve().then(run).then(
    (v) => { recordSendOutcome(agentId, text, true); return v; },
    (e) => { recordSendOutcome(agentId, text, false, e); throw e; },
  );
}
