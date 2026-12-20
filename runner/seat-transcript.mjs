// @Dra M3b fix2 H1: a mock seat's transcript is owner-only. Its prompt embeds the owner's mock HTML / spec and its reply is
// the next mock version, so the content may reach only the owner (through the owner-only mock-artifacts routes and the
// owner's own runner reads). Every other reader gets a redacted stub:
//   - runner/server.mjs GET /agents/:id/timeline for a verified agent caller (MCP get_agent_status / wait / vs status
//     from an agent shell read the runner directly with agent headers);
//   - server/runner-api.mjs GET /__vibesquad/runner/agents/:id/timeline for any non-owner caller (read-only loopback, agent);
//   - after archive the runner rewrites the seat's own log with the content scrubbed and seals the id, so later appends
//     (a cancelled turn's tail) are scrubbed at write time too (Runner.archive -> scrubSeatTranscript).
// The markers (mockSeat=1, vs.tools=none) are protected labels: an agent spawn carrying either is refused and a meta
// patch setting or clearing either is a 403 (runner.mjs spawnMetaForAgent / PROTECTED_LABEL_KEYS). Status records and the
// SSE stream carry no transcript text (records: meta/usage; runner SSE: admin only; server SSE timeline events: seq/type only;
// server SSE lifecycle error text is stubbed for non-owners, redactSeatStreamEvent below).
import { TEXT_ONLY_LABEL } from './adapters/claude.mjs';

export const SEAT_LABEL = 'mockSeat';
export const SEAT_REDACTED = '[owner-only mock seat transcript]';

const labelOf = (rec, k) => rec?.labels?.[k] ?? rec?.meta?.labels?.[k];

// @Dra M3b fix5 H1: the owner-only read capability. RunnerBackend.fetchAgentTimeline stubs a seat's timeline for EVERY server
// caller (watch lastMessage / pings, digests, vs status / wait, decisions context, context guard, tester reads, ...) unless the
// options carry this symbol. Only the two owner paths pass it: the mock seat dispatcher (server/mock-seat.mjs, reads the reply
// it asked for) and the owner's own runner timeline route (server/runner-api.mjs). A symbol cannot cross JSON/HTTP, so no
// request body or query can forge it; in-process code is trusted.
export const SEAT_OWNER_READ = Symbol('vs.seat-owner-read');

// @Dra seat fix H1: the seat security capability. A runner advertises it on /health (`seatSecurity`) and echoes it on the
// POST /agents answer that took a `seatPrompt`. The prompt rides in `seatPrompt`, a field an older runner does not know, so a
// stale runner (kept alive by the supervisor while busy) creates at most an idle, prompt-less agent and answers without the
// echo; the server then archives that agent and refuses the seat (503 SEAT_UNAVAILABLE). Bump when a seat guarantee changes
// (text-only spawn, owner-only timeline, scrub on archive): an older runner then fails closed instead of running the seat.
export const SEAT_SECURITY = 1;
export const SEAT_PROMPT_FIELD = 'seatPrompt';
export const hasSeatSecurity = (v) => Number.isInteger(v?.seatSecurity) && v.seatSecurity >= SEAT_SECURITY;

/** True when a record carries real labels (a fetch-failure placeholder has only `backend`): its seat test is then authoritative. */
export function seatLabelsKnown(rec) {
  const labels = rec?.labels ?? rec?.meta?.labels;
  return Boolean(labels && typeof labels === 'object' && Object.keys(labels).some((k) => k !== 'backend'));
}

// Lifecycle events whose strings can be a seat turn's text (a failed turn's result / upstream error).
const SEAT_TEXT_KINDS = new Set(['turn_ended', 'upstream_exit']);

/**
 * @Dra M3b fix5 M1: is a server SSE event a seat's? `known` is the backend's last known record for ev.agentId. A labelled
 * record (either one) decides; when neither carries labels (snapshotFor's { labels: { backend } } placeholder after a failed
 * fetch and log read) a text-bearing event (turn_ended / upstream_exit) is treated as a seat's: fail closed.
 */
export function seatOfStreamEvent(ev, known) {
  if (isSeatTranscript(ev?.agent) || isSeatTranscript(known)) return true;
  return SEAT_TEXT_KINDS.has(ev?.kind) && !seatLabelsKnown(ev?.agent) && !seatLabelsKnown(known);
}

/** True for a mock seat: a runner status record ({ meta: { labels } }), a fold meta ({ labels }) or a server agent record. */
export function isSeatTranscript(rec) {
  return String(labelOf(rec, SEAT_LABEL) ?? '') === '1' || labelOf(rec, TEXT_ONLY_LABEL) === 'none';
}

// Structural keys a scrubbed raw event keeps (primitives only): enough for the fold (status, turn ends, consumed inputs,
// exit code) and for a reader to see that something happened. Anything else (text, images, tool input, stderr lines,
// error strings) is dropped; a content string is replaced with SEAT_REDACTED so a timeline still shows a row.
const KEEP_KEYS = ['seq', 'ts', 'type', 'status', 'phase', 'code', 'signal', 'upTo', 'how', 'owner', 'ownTurn', 'senderId', 'origin', 'serverPing', 'resume', 'id', 'kind', 'sessionId', 'turnId', 'isError'];
const CONTENT_KEYS = ['text', 'line', 'error', 'message'];
// Events that never carry transcript content and that the fold needs whole (meta/config patches, archive markers).
const PASS_TYPES = new Set(['meta', 'archive', 'unarchive']);
const numbersOnly = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every((x) => typeof x === 'number');

/** One raw runner log event with its content scrubbed (idempotent). `created` keeps its meta, minus any system prompt. */
export function redactSeatEvent(ev) {
  if (!ev || typeof ev !== 'object') return ev;
  if (ev.type === 'created') { const { systemPrompt: _drop, ...rest } = ev; return rest; }
  if (PASS_TYPES.has(ev.type)) return ev;
  const out = {};
  for (const k of KEEP_KEYS) if (Object.hasOwn(ev, k) && (ev[k] === null || typeof ev[k] !== 'object')) out[k] = ev[k];
  for (const k of CONTENT_KEYS) if (typeof ev[k] === 'string') out[k] = SEAT_REDACTED;
  if (numbersOnly(ev.usage)) out.usage = ev.usage;
  out.redacted = true;
  return out;
}

/** A projected timeline page ({ entries, ... } as RunnerBackend.fetchAgentTimeline returns it) with every item's content stubbed. */
export function redactSeatTimeline(page) {
  const entries = (Array.isArray(page?.entries) ? page.entries : []).map((e) => ({
    ...(typeof e?.timestamp === 'string' ? { timestamp: e.timestamp } : {}),
    ...(Number.isFinite(e?.seqStart) ? { seqStart: e.seqStart } : {}),
    ...(Number.isFinite(e?.seqEnd) ? { seqEnd: e.seqEnd } : {}),
    item: { type: String(e?.item?.type ?? 'unknown'), text: SEAT_REDACTED, ...(typeof e?.item?.status === 'string' ? { status: e.item.status } : {}) },
  }));
  return { ...page, entries, redacted: true };
}

// @Dra M3b fix4 H1: the server SSE (GET /__vibesquad/runner/events) is readable by non-owners. Its lifecycle events can carry
// a seat turn's error text (turn_ended outcome.error.message, upstream_exit error: a failed Claude turn's result string, which
// may be the next mock's HTML). For a seat event a non-owner gets only these keys; strings outside them never go out.
const STREAM_KEEP = ['kind', 'agentId', 'agent', 'turnId', 'from', 'to', 'seq', 'type', 'ts', 'quota', 'quotaExhausted', 'failed', 'openToolSince', 'openToolName', 'openToolTimeoutMs', 'updatedAt'];
const ERROR_KEEP = ['kind', 'quota', 'quotaExhausted', 'regionBlocked', 'at'];

/** One server SSE event as a non-owner may see it: a seat's event keeps its structure with every content string stubbed. */
export function redactSeatStreamEvent(ev, seatOf) {
  if (!ev || typeof ev !== 'object' || !ev.agentId) return ev;
  if (!seatOf(ev)) return ev;
  const out = {};
  for (const k of STREAM_KEEP) if (Object.hasOwn(ev, k)) out[k] = ev[k];
  if (ev.outcome && typeof ev.outcome === 'object') {
    out.outcome = { kind: ev.outcome.kind };
    if (ev.outcome.error) {
      out.outcome.error = { message: SEAT_REDACTED };
      for (const k of ERROR_KEEP) if (Object.hasOwn(ev.outcome.error, k)) out.outcome.error[k] = ev.outcome.error[k];
    }
  }
  if (Object.hasOwn(ev, 'error')) out.error = SEAT_REDACTED;
  if (ev.request && typeof ev.request === 'object') out.request = { id: ev.request.id, toolName: ev.request.toolName };
  out.redacted = true;
  return out;
}
