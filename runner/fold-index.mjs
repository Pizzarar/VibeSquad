import { foldWake, mergeWakeFields, wakeRecord } from "./wake-record.mjs";
// Runner boot fold, persisted: <runner home>/fold-index.json (unit-runner-fold-incr, idea-261). The boot pass (recoverQueued)
// used to fold EVERY agent log from byte 0 (5035 logs / ~450MB live on 11-16: 12.5s of a 12.6s boot, growing with the logs).
// The runner now saves each log's fold state with the byte offset it covers, and the next boot resumes from it: an unchanged
// log costs one stat and one JSON entry, a grown log folds only its new bytes. Same approach as server/backend/roster-index.mjs
// (9563c6e0, Tier A x3), adapted to the runner's own fold (Runner._fold) and its sync boot:
//   - an entry is { size, mtimeMs, statAt, offset, headLen, head, tail, ix, state }: `state` is the fold of bytes [0, offset)
//     (saveFold), size/mtimeMs/statAt the stat taken BEFORE that fold read the log, `ix` the LogStore line index at `offset`
//     (event count + sparse offsets, so appends and timeline reads after boot never rescan the file to count lines);
//   - trusted without opening the log only when size AND mtime are unchanged and the entry is not racy (mtime within RACY_MS of
//     statAt: a same-size rewrite in the same clock tick is invisible to a stat); resumed at `offset` only when the log grew and
//     `head` (sha256 of the first line, capped at HEAD_MAX = 4KB) and `tail` (the PROBE bytes before `offset`) still match;
//     anything else (shrunk, same-size rewrite, racy, probes differ, unreadable entry) is folded from byte 0;
//   - head/tail are taken by the fold read itself, on its fd (probeWith via LogStore.readFrom's atEnd): they pin the bytes the
//     state was folded from, and a cold boot's first save opens no log (12.3s -> 0.15s on 5000 logs, unit-fold-hash-4k);
//   - the header pins FOLD_VERSION, a hash of the fold code (foldEvent / saveFold / loadFold and runner/open-tools.mjs), so any
//     change to what the fold computes drops the whole index once; so does a malformed file (any bad line: the index is a cache);
//     the boot line's foldIndex.discardReason names which (readFoldIndexInfo). Only the fold's own functions are hashed: editing
//     anything else here (the reader, probes, comments outside them) keeps every saved index;
//   - written atomically (private tmp + rename, retried through win32 EPERM/EBUSY), one entry per line, by one writer at a time
//     (fold-index.lock, runner/lock.mjs start lock). A writer that finds the lock held SKIPS the save (it is only a cache): boot
//     never waits on another process's lock, and reading needs no lock (a rename replaces the whole file).
// Not detected, as in roster-index: a same-size rewrite whose mtime is set back outside the racy window, and an append that also
// rewrites bytes strictly between the head and the tail probe (incl. a first line's bytes past HEAD_MAX). Runner logs are
// append-only and see neither.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { acquireStartLock, readLock } from './lock.mjs';
import { applyToolEvent } from './open-tools.mjs';

export const FOLD_INDEX_FILE = 'fold-index.json';
const INDEX_VERSION = 1;
const PROBE = 512; // bytes just before `offset` that pin an entry to the same file
// The head hash covers the first line (the created event: agent id + ts) up to HEAD_MAX bytes: one 4KB read per log, so a cold
// save probes ~5000 logs in a few hundred ms instead of hashing a 10-40KB system prompt each (unit-fold-hash-4k). The head pins
// the log's identity (a replaced/rotated log starts with another created line); truncation and rewrites are the size/mtime
// checks' and the tail probe's job. Entries saved before this (headLen up to LEGACY_HEAD_MAX) are still verified as written.
const HEAD_MAX = 4096;
const LEGACY_HEAD_MAX = 1 << 20;
export const RACY_MS = 3000; // an mtime this close to the stat that recorded it proves nothing (coarse FS clocks tick in 2s)
const LOCK_STALE_MS = 60_000;
const TRANSIENT = ['EPERM', 'EACCES', 'EBUSY']; // win32: the file is mid-rename by another writer

// ---- the fold (one state per agent log; Runner._fold applies foldEvent to every event in log order) ----

/** Empty fold state. `offset` is the end of the last complete line folded. */
export function newFold() {
  return {
    created: null, lastSeq: undefined, lastTs: undefined, status: 'unknown', turns: 0, usage: null, perms: new Map(), tools: new Map(), meta: null, archivedAt: null, exit: null, offset: 0,
    chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, lastRespawnedAs: null, targetStampSeen: false },
    ...newSpecFold(),
  };
}

// The resume paths' part of the fold (idea-307): what Runner._parkedSpec / _lostSpec / _unstartedPlan / _cutTurn used to
// re-derive from a full sync read of the log on every send/resume. Each field mirrors one of their loops exactly:
//   archived   - the last archive/unarchive (a flag, never archivedAt: a ts-less archive still archives);
//   park       - the parked event a resume would use (dropped by any status but parked/queued), without its systemPrompt: the
//                runner reads that one line back by seq when it needs the prompt (role prompts stay out of the index);
//   refused    - the last park-drain-refused, stopped the last bg-stopped, each since the last non-steer-only input (notices);
//   lastStatus - the last status event's status/resume/ts (_cutTurn, the queue age); lastState that, or 'exited' after an exit;
//   pending    - text inputs (not steer-only) not yet delivered: what a queued-then-restarted agent still owes. An untagged input
//                is delivered by the next non-queued status (bar a queued park); one tagged `ownTurn` (or held by `inputs-held`) waits
//                for a turn of its own and is delivered only by an `inputs-consumed` marker covering its seq (idea-869);
//   seqMono    - every seq so far a safe integer above the one before: only then is a by-seq read of `park` that one event.
//
// INVARIANT (idea-869), when a pending input is consumed (leaves `pending`); nothing else ever removes one:
//   - any input: at the first later `inputs-consumed` whose `upTo` is >= its seq (no `upTo`: every pending input);
//   - untagged (every log older than idea-869, and an input that rides the next turn) also at the first later `status` that is
//     not `queued` and not a park tagged `queued: true` (that park only freed a queued agent's process: nothing was delivered);
//   - tagged `own` (input `ownTurn: true`, or named by a later `inputs-held`): ONLY by that marker; another turn's status never
//     consumes it. The runner logs the marker when
//     the job carrying the input is handed to the agent (_deliverJob), fails to start (_failJob), is dropped (archive), or when
//     a restart left it behind a cut turn and the agent may no longer act on it (Runner._owedOwn / _dropOwed). A restart that
//     finds own inputs no job carries re-queues them on the agent's next resume or send (_owedOwn), so each is delivered once
//     and none is left to replay on a later queued restart (recoverQueued replays `pending` whole when the log ends queued).
function newSpecFold() {
  return { seqMono: true, archived: false, park: null, refused: null, stopped: null, lastStatus: null, lastState: null, pending: [], ownerInputs: new Map(), ownerStopEventSeq: 0, ownerOrderSeq: 0, ownerStopSeq: 0, ownerResumeSeq: 0 };
}

/**
 * Applies one log event to `st`. Keeps only what the runner reads: the created event without its systemPrompt (role prompts are
 * read from the log by the resume paths, never from the fold) and the last event's seq + ts, not the last event itself.
 */
export function foldEvent(st, e) {
  foldWake(st, e);
  const cp = st.chainProvenance ?? (st.chainProvenance = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, lastRespawnedAs: null, targetStampSeen: false });
  const hasTarget = (l) => Boolean(l && typeof l === 'object' && (
    String(l['vs.review-evidence'] ?? '').trim().toLowerCase() === 'target' ||
    String(l['vs.review-target'] ?? '').trim() !== '' ||
    String(l['vs.review-git-common-dir'] ?? '').trim() !== ''
  ));
  if (!st.created) {
    if (e.systemPrompt !== undefined) { const { systemPrompt, ...c } = e; st.created = c; } else st.created = e;
    st.meta = { ...e.meta };
    const cl = e.meta?.labels;
    if (cl && typeof cl === 'object') {
      if (hasTarget(cl)) cp.targetStampSeen = true;
      if (Object.hasOwn(cl, 'respawnOf') && cl.respawnOf != null && cl.respawnOf !== '') {
        if (typeof cl.respawnOf === 'string' && cl.respawnOf.trim()) cp.createdRespawnOf = cl.respawnOf.trim();
        else cp.respawnOfMalformed = true;
      }
      if (Object.hasOwn(cl, 'respawnedAs') && cl.respawnedAs != null && cl.respawnedAs !== '') {
        cp.createdRespawnedAs = true;
        if (typeof cl.respawnedAs === 'string' && cl.respawnedAs.trim()) cp.lastRespawnedAs = cl.respawnedAs.trim();
        else cp.respawnedAsMutated = true;
      }
    }
  }
  if (!(Number.isSafeInteger(e.seq) && (st.lastSeq === undefined || e.seq > st.lastSeq))) st.seqMono = false;
  st.lastSeq = e.seq;
  st.lastTs = e.ts;
  // idea-2771: the quiet detector's own marker and re-announcing the same queue
  // position on boot are not progress. Count everything else, including raw output.
  if (e.type !== 'turn-quiet' && !(e.type === 'status' && e.status === 'queued' && st.status === 'queued' && st.ahead === e.ahead)) {
    st.lastActivityTs = e.ts;
  }
  if (e.type === 'error' && e.code === 'REVIEW_TIMEOUT' && st.lastStatus) st.lastStatus.reviewTimedOut = true;
  applyToolEvent(st.tools, e); // R4-1: oldest open tool call (byte-offset fold: each event is applied exactly once)
  if (e.type === 'status') {
    st.status = e.status;
    st.ahead = e.status === 'queued' && Number.isInteger(e.ahead) ? e.ahead : undefined;
    st.lastStatus = { status: e.status, resume: e.resume, ts: e.ts, ...(Number.isSafeInteger(e.seq) ? { seq: e.seq } : {}) };
    st.lastState = e.status;
    // idea-868: a park tagged `queued: true` freed a queued agent's process: its queued inputs are still owed (not delivered).
    // idea-869: a status delivers the inputs that ride the next turn (untagged: the legacy rule, every older log); an input that
    // waits for a turn of its own (`own`) is another turn's status away from delivery and leaves only by an `inputs-consumed` marker.
    // H2: pending managed compaction inputs (`compactManaged: true`) may only be consumed by exact delivery (`inputs-consumed`)
    // or durable atomic pre-delivery drop (`compacting { preDelivery: true, compactInputSeq }`), never by status transitions (incl. rate-limit park).
    if (e.status !== 'queued') {
      if (!(e.status === 'parked' && e.queued === true)) st.pending = st.pending.filter((p) => p.own === true || p.compactManaged === true);
      if (e.status !== 'parked') st.park = null;
    }
  }
  // idea-869: the runner delivered (or failed/dropped) the job holding every input up to seq `upTo` (an agent's jobs run in send order).
  // H1 (idea-4285): `seqs` removes only the named input seqs (e.g. dropping transient server-managed compactions on recovery while keeping ordinary queued work).
  else if (e.type === 'inputs-consumed') {
    if (Array.isArray(e.seqs)) {
      const seqs = new Set(e.seqs);
      st.pending = st.pending.filter((p) => !seqs.has(p.seq));
    } else {
      st.pending = Number.isSafeInteger(e.upTo) ? st.pending.filter((p) => !(Number.isSafeInteger(p.seq) && p.seq <= e.upTo)) : [];
    }
  }
  // idea-869: untagged inputs (an older runner's coalesced queue) re-admitted as a later turn of their own: owed until consumed.
  else if (e.type === 'owner-input-delivery') {
    const input = st.ownerInputs.get(e.input);
    if (e.outcome === 'undelivered' && input) input.undelivered = true;
    else if (e.outcome === 'delivered' || e.outcome === 'dismissed') st.ownerInputs.delete(e.input);
  }
  else if (e.type === 'inputs-held') { const seqs = new Set(Array.isArray(e.seqs) ? e.seqs : []); st.pending = st.pending.map((p) => (seqs.has(p.seq) ? { ...p, own: true } : p)); }
  else if (e.type === 'compacting' && e.active === false && e.result === 'cancelled' && e.preDelivery === true && Number.isSafeInteger(e.compactInputSeq)) {
    // H2: single atomic durable operation consumes exact managed input seq while preserving ordinary queued inputs.
    st.pending = st.pending.filter((p) => p.seq !== e.compactInputSeq);
  }
  else if (e.type === 'parked') st.park = {
    seq: e.seq, ts: e.ts, sessionId: e.sessionId, prompt: e.systemPrompt != null,
    ...(typeof e.resendRules === 'boolean' ? { resendRules: e.resendRules } : {}),
    ...(e.resendPrimer === true ? { resendPrimer: true } : {}),
  };
  else if (e.type === 'park-drain-refused') st.refused = { drain: e.drain, work: e.work };
  else if (e.type === 'bg-stopped') st.stopped = { work: e.work };
  else if (e.type === 'input') {
    if (!e.steerOnly) { // a steer-only input joined a running turn: the notices still owe, and it never starts a turn
      st.refused = null;
      st.stopped = null;
      // Tracked coordinator input belongs to the delivery ledger, outside the restart replay queue.
      if (e.ownerInput && Number.isSafeInteger(e.seq) && typeof e.text === 'string') {
        // Older ledger entries predate the lane field. Use the source lane as it stood at this input event.
        const lane = e.ownerInput.lane ?? st.meta?.lane ?? st.meta?.labels?.lane;
        st.ownerInputs.set(e.seq, {
          text: e.ownerInput.text, team: String(e.ownerInput.team ?? '').trim().toLowerCase(),
          lane: String(lane ?? '').trim().toLowerCase(), ts: e.ts, undelivered: false,
        });
      } else if (typeof e.text === 'string') {
        const seq = Number.isSafeInteger(e.seq) ? { seq: e.seq } : {};
        // idea-869: `resume` marks a cut turn's continue (CONTINUE_PROMPT): recovery keeps it first and its own turn (turnGroups).
        st.pending.push({
          ...(e.wakeVersion ? wakeRecord(e) : mergeWakeFields(e)),
          text: e.text,
          owner: e.owner,
          ts: e.ts,
          ...seq,
          ...(e.ownTurn === true && seq.seq !== undefined ? { own: true } : {}),
          ...(e.resume === true ? { resume: true } : {}),
          ...(e.serverPing === true ? { serverPing: true } : {}),
          ...(e.compactManaged === true ? { compactManaged: true } : {}),
          ...(typeof e.compactSessionId === 'string' && e.compactSessionId ? { compactSessionId: e.compactSessionId } : {}),
          ...(typeof e.senderId === 'string' && e.senderId ? { senderId: e.senderId } : {}),
          ...(typeof e.origin === 'string' && e.origin ? { origin: e.origin } : {}),
        });
      }
    }
  }
  // K2b: `compacted` marks the ACP adapter's post-compact ESTIMATE (no real reading until the next turn); the crossing re-arm ignores it.
  // Take the latest usage reading wholesale — never inherit contextMax across readings and never key on sessionId.
  else if (e.type === 'usage') {
    const model = typeof e.model === 'string' && e.model.trim() ? e.model.trim() : null;
    st.usage = {
      contextTokens: e.contextTokens,
      ...(model ? { model } : {}),
      ...(e.contextMax !== undefined ? { contextMax: e.contextMax } : {}),
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      costUsd: e.costUsd,
      ...(e.compacted === true ? { compacted: true } : {}),
    };
  }
  else if (e.type === 'turn_done') st.turns = (st.turns ?? 0) + 1;
  else if (e.type === 'permission') { if (e.phase === 'request') st.perms.set(e.id, { id: e.id, toolName: e.toolName }); else st.perms.delete(e.id); }
  else if (e.type === 'meta') {
    if (st.offered?.efforts?.length && e.patch?.model !== undefined && e.patch.model !== (st.meta.model ?? st.created?.model)) {
      st.offered = { ...st.offered, efforts: [] };
    }
    if (e.patch?.labels && Object.hasOwn(e.patch.labels, 'vs.owner-stopped') && String(e.patch.labels['vs.owner-stopped'] ?? '').trim() !== '') {
      if (Number.isSafeInteger(e.seq) && e.seq > (st.ownerStopEventSeq ?? 0)) st.ownerStopEventSeq = e.seq;
    }
    const pl = e.patch?.labels;
    if (pl && typeof pl === 'object') {
      if (hasTarget(pl)) cp.targetStampSeen = true;
      if (Object.hasOwn(pl, 'respawnOf')) cp.respawnOfMutated = true;
      if (Object.hasOwn(pl, 'respawnedAs')) {
        const raw = pl.respawnedAs;
        if (typeof raw !== 'string' || !raw.trim()) cp.respawnedAsMutated = true;
        else {
          const next = raw.trim();
          if (cp.lastRespawnedAs && cp.lastRespawnedAs !== next) cp.respawnedAsMutated = true;
          cp.lastRespawnedAs = next;
        }
      }
    }
    Object.assign(st.meta, e.patch, e.patch?.labels ? { labels: { ...st.meta.labels, ...e.patch.labels } } : {});
  }
  else if (e.type === 'owner-action') {
    if (Number.isSafeInteger(e.actionSeq) && e.actionSeq > (st.ownerOrderSeq ?? 0)) st.ownerOrderSeq = e.actionSeq;
    if (Number.isSafeInteger(e.latestStopSeq) && e.latestStopSeq > (st.ownerStopSeq ?? 0)) st.ownerStopSeq = e.latestStopSeq;
    if (Number.isSafeInteger(e.latestResumeSeq) && e.latestResumeSeq > (st.ownerResumeSeq ?? 0)) st.ownerResumeSeq = e.latestResumeSeq;
  }
  else if (e.type === 'session') {
    if (e.sessionId) {
      st.sessionId = e.sessionId;
      // Replacement/new session resets session-scoped compactSupported unless explicitly set on this event.
      st.compactSupported = typeof e.compactSupported === 'boolean' ? e.compactSupported : undefined;
    } else if (typeof e.compactSupported === 'boolean') {
      if (!e.compactSessionId || e.compactSessionId === st.sessionId) st.compactSupported = e.compactSupported;
    }
    if (Array.isArray(e.modes)) st.offered = { modes: e.modes, models: Array.isArray(e.models) ? e.models : [] };
    if (Array.isArray(e.efforts)) st.offered = { ...(st.offered ?? { modes: [], models: [] }), efforts: e.efforts };
  }
  else if (e.type === 'archive') { st.archivedAt = e.ts; st.archived = true; }
  else if (e.type === 'unarchive') { st.archivedAt = null; st.archived = false; }
  else if (e.type === 'exit') { if (!st.exit) st.exit = e; st.lastState = 'exited'; }
}

/** The fold state as plain JSON (Maps as [key, value] entries, in insertion order). Bookkeeping (stamp, stat, rec) is not state. */
export function saveFold(st) {
  return {
    wake: st.wake, wakeClosed: st.wakeClosed,
    created: st.created, lastSeq: st.lastSeq, lastTs: st.lastTs, lastActivityTs: st.lastActivityTs, status: st.status, ahead: st.ahead, turns: st.turns ?? 0, usage: st.usage,
    perms: [...st.perms], tools: [...st.tools], meta: st.meta, sessionId: st.sessionId, offered: st.offered,
    ...(typeof st.compactSupported === 'boolean' ? { compactSupported: st.compactSupported } : {}),
    archivedAt: st.archivedAt, exit: st.exit, offset: st.offset, chainProvenance: st.chainProvenance,
    seqMono: st.seqMono, archived: st.archived, park: st.park, refused: st.refused, stopped: st.stopped, lastStatus: st.lastStatus, lastState: st.lastState, pending: st.pending, ownerInputs: [...st.ownerInputs], ownerStopEventSeq: st.ownerStopEventSeq ?? 0, ownerOrderSeq: st.ownerOrderSeq ?? 0, ownerStopSeq: st.ownerStopSeq ?? 0, ownerResumeSeq: st.ownerResumeSeq ?? 0,
  };
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const pairs = (v) => Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && isObj(p[1]));

/** saveFold's inverse. Throws on anything saveFold cannot have written (the entry is then folded from 0). */
export function loadFold(o) {
  if (!isObj(o) || !isObj(o.created) || !isObj(o.meta) || typeof o.status !== 'string' || !Number.isSafeInteger(o.offset) || o.offset <= 0) throw new Error('bad fold state');
  if (!pairs(o.perms) || !pairs(o.tools)) throw new Error('bad fold maps');
  const st = newFold();
  if (o.created.wakeVersion && !o.wake?.wakeVersion) throw new Error('bad wake fold');
  if ((Object.hasOwn(o.created, 'wakeVersion') || Object.hasOwn(o.created, 'wakeOrigins')) && !o.wake) throw new Error('bad wake fold');
  if (o.wake) st.wake = o.wake.wakeVersion ? wakeRecord(o.wake) : mergeWakeFields(o.wake);
  if (o.wakeClosed !== undefined) st.wakeClosed = o.wakeClosed;
  st.created = o.created;
  st.lastSeq = o.lastSeq;
  st.lastTs = o.lastTs;
  st.lastActivityTs = o.lastActivityTs;
  st.status = o.status;
  if (o.ahead !== undefined) st.ahead = o.ahead;
  if (!Number.isSafeInteger(o.turns) || o.turns < 0) throw new Error('bad fold turns');
  st.turns = o.turns;
  st.usage = o.usage ?? null;
  st.perms = new Map(o.perms);
  st.tools = new Map(o.tools);
  st.meta = o.meta;
  if (o.sessionId !== undefined) st.sessionId = o.sessionId;
  if (o.offered !== undefined) st.offered = o.offered;
  if (typeof o.compactSupported === 'boolean') st.compactSupported = o.compactSupported;
  st.archivedAt = o.archivedAt ?? null;
  st.exit = o.exit ?? null;
  st.offset = o.offset;
  // The spec fields (idea-307) are never defaulted: a state saved before them (or a damaged one) lacks or mangles one, and the
  // resume paths decide park/resume/lost/cut from them, so the entry is folded from 0 instead. FOLD_VERSION already drops an
  // index from older fold code wholesale; this is the per-entry backstop. A missing key reads as undefined, which fails here.
  if (typeof o.seqMono !== 'boolean' || typeof o.archived !== 'boolean') throw new Error('bad spec fold');
  if (!Array.isArray(o.pending) || !o.pending.every((p) => isObj(p) && typeof p.text === 'string' && (p.seq === undefined || Number.isSafeInteger(p.seq)) && (p.own === undefined || p.own === true) && (p.resume === undefined || p.resume === true) && (p.serverPing === undefined || p.serverPing === true) && (p.compactManaged === undefined || p.compactManaged === true) && (p.compactSessionId === undefined || typeof p.compactSessionId === 'string') && (p.senderId === undefined || typeof p.senderId === 'string') && (p.origin === undefined || typeof p.origin === 'string'))) throw new Error('bad spec fold');
  for (const k of ['park', 'refused', 'stopped', 'lastStatus']) if (o[k] !== null && !isObj(o[k])) throw new Error('bad spec fold');
  if (o.lastStatus !== null && o.lastStatus.seq !== undefined && !Number.isSafeInteger(o.lastStatus.seq)) throw new Error('bad spec fold');
  if (o.park !== null && (typeof o.park.prompt !== 'boolean' || (o.park.resendRules !== undefined && typeof o.park.resendRules !== 'boolean') || (o.park.resendPrimer !== undefined && o.park.resendPrimer !== true))) throw new Error('bad spec fold');
  if (o.lastState !== null && typeof o.lastState !== 'string') throw new Error('bad spec fold'); // a non-string status already fails o.status
  if (!isObj(o.chainProvenance) ||
      (o.chainProvenance.createdRespawnOf !== null && typeof o.chainProvenance.createdRespawnOf !== 'string') ||
      typeof o.chainProvenance.respawnOfMalformed !== 'boolean' ||
      typeof o.chainProvenance.respawnOfMutated !== 'boolean' ||
      typeof o.chainProvenance.createdRespawnedAs !== 'boolean' ||
      typeof o.chainProvenance.respawnedAsMutated !== 'boolean' ||
      (o.chainProvenance.lastRespawnedAs !== null && typeof o.chainProvenance.lastRespawnedAs !== 'string') ||
      typeof o.chainProvenance.targetStampSeen !== 'boolean') throw new Error('bad provenance fold');
  st.chainProvenance = { ...o.chainProvenance };
  st.seqMono = o.seqMono;
  st.archived = o.archived;
  st.park = o.park;
  st.refused = o.refused;
  st.stopped = o.stopped;
  st.lastStatus = o.lastStatus;
  st.lastState = o.lastState;
  st.pending = o.pending;
  if (!pairs(o.ownerInputs) || !o.ownerInputs.every(([seq, input]) =>
    Number.isSafeInteger(seq) && typeof input.text === 'string' && typeof input.team === 'string' && typeof input.lane === 'string' && typeof input.undelivered === 'boolean')) throw new Error('bad owner input fold');
  st.ownerInputs = new Map(o.ownerInputs);
  if (!Number.isSafeInteger(o.ownerStopEventSeq) || o.ownerStopEventSeq < 0) throw new Error('bad spec fold');
  st.ownerStopEventSeq = o.ownerStopEventSeq;
  if (!Number.isSafeInteger(o.ownerOrderSeq) || o.ownerOrderSeq < 0) throw new Error('bad spec fold');
  if (!Number.isSafeInteger(o.ownerStopSeq) || o.ownerStopSeq < 0) throw new Error('bad spec fold');
  if (!Number.isSafeInteger(o.ownerResumeSeq) || o.ownerResumeSeq < 0) throw new Error('bad spec fold');
  st.ownerOrderSeq = o.ownerOrderSeq;
  st.ownerStopSeq = o.ownerStopSeq;
  st.ownerResumeSeq = o.ownerResumeSeq;
  return st;
}

/** Hash of everything that decides what a fold computes: a change to any of it drops every saved state once. */
export const FOLD_VERSION = (() => {
  const h = createHash('sha256').update(`v${INDEX_VERSION}\n${newFold}\n${newSpecFold}\n${foldEvent}\n${saveFold}\n${loadFold}\n`);
  h.update(String(foldWake) + String(mergeWakeFields) + String(wakeRecord));
  try { h.update(fs.readFileSync(fileURLToPath(new URL('./open-tools.mjs', import.meta.url)))); } catch { h.update(String(Math.random())); } // unreadable: never trust an old index
  return h.digest('base64').slice(0, 24);
})();

// ---- entries ----

const sha = (buf) => createHash('sha256').update(buf).digest('base64');
const b64 = (buf) => buf.toString('base64');
/** An entry (or a fold stat: { mtimeMs, statAt } / { mtimeMs, at }) whose mtime was within RACY_MS of the stat that recorded it. */
export const racy = (e) => !(typeof e.statAt === 'number' && e.mtimeMs < e.statAt - RACY_MS);

function preadExact(fd, pos, len) {
  const buf = Buffer.alloc(len);
  let n = 0;
  while (n < len) {
    const r = fs.readSync(fd, buf, n, len - n, pos + n);
    if (r <= 0) break;
    n += r;
  }
  return n === len ? buf : null;
}

/**
 * Where the fold of `file` (stat `st`) may start from entry `e`: { state, offset, ix, trusted } or null (fold from 0).
 * trusted: the log is unchanged since the entry's fold (nothing to read, not even the probes).
 */
export function seedFromEntry(file, e, st) {
  if (!isObj(e) || !Number.isSafeInteger(e.offset) || e.offset <= 0 || typeof e.size !== 'number' || e.size < e.offset || typeof e.mtimeMs !== 'number') return null;
  let trusted = false;
  if (st.size === e.size && st.mtimeMs === e.mtimeMs && !racy(e)) trusted = true;
  else if (!(st.size > e.size)) return null; // shrunk, same-size rewrite, or racy: from 0
  if (!trusted) {
    if (!Number.isSafeInteger(e.headLen) || e.headLen <= 0 || e.headLen > e.offset || e.headLen > LEGACY_HEAD_MAX || typeof e.head !== 'string' || typeof e.tail !== 'string') return null;
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch { return null; }
    try {
      const head = preadExact(fd, 0, e.headLen);
      const tailLen = Math.min(PROBE, e.offset);
      const tail = preadExact(fd, e.offset - tailLen, tailLen);
      if (!head || !tail || sha(head) !== e.head || b64(tail) !== e.tail) return null;
    } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  let state;
  try { state = loadFold(e.state); } catch { return null; }
  if (state.offset !== e.offset) return null;
  const ix = isObj(e.ix) && Number.isSafeInteger(e.ix.count) && Array.isArray(e.ix.offs) && e.ix.offs.every(Number.isSafeInteger) && e.ix.offs.length === Math.ceil(e.ix.count / 64) ? e.ix : null;
  return { state, offset: e.offset, ix, trusted };
}

/**
 * Head/tail probes for a fold ending at `offset`, read through `pread(pos, len)` (a Buffer of exactly len bytes, or null), or
 * null (unreadable, or shorter than the fold: never resumed). Runner._fold takes them on the fd its fold read the log through
 * (LogStore.readFrom's atEnd), so they pin the very bytes the state was folded from and a save needs no open per log.
 */
export function probeWith(pread, offset) {
  if (!(offset > 0)) return null;
  const first = pread(0, Math.min(offset, HEAD_MAX));
  if (!first) return null;
  const headLen = first.indexOf(10) + 1 || first.length; // the first line with its newline, or its first HEAD_MAX bytes
  const tailLen = Math.min(PROBE, offset);
  const tail = pread(offset - tailLen, tailLen);
  if (!tail) return null;
  return { headLen, head: sha(first.subarray(0, headLen)), tail: b64(tail) };
}

/** probeWith on `file` (its own open): for a fold whose read did not take the probes. */
export function probe(file, offset) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try { return probeWith((pos, len) => preadExact(fd, pos, len), offset); } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

// ---- the file ----

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

/**
 * readFoldIndex with the reason an index was dropped (idea-328: the 11-18 boot of 83f29842 read a 15MB index in 91ms and kept
 * none of it, and nothing said why). { entries, discardReason } where discardReason is null (the file was used, even with no
 * entries) or one of: 'missing' (no file), 'unreadable' (a read error), 'malformed' (not JSON: a torn or foreign file),
 * 'index-version' (another INDEX_VERSION), 'fold-version' (fold code changed since the save: { foldWas, foldNow } too),
 * 'shape' (JSON, but not an index). Transient win32 errors retried, bounded.
 */
export function readFoldIndexInfo(file, { sleep = sleepSync } = {}) {
  const drop = (discardReason, extra) => ({ entries: new Map(), discardReason, ...extra });
  let text;
  for (let i = 0; ; i++) {
    try { text = fs.readFileSync(file, 'utf8'); break; } catch (e) {
      if (e?.code === 'ENOENT') return drop('missing');
      if (i >= 4 || !TRANSIENT.includes(e?.code)) return drop('unreadable');
      sleep(10 * (i + 1));
    }
  }
  let o;
  try { o = JSON.parse(text); } catch { return drop('malformed'); }
  if (!isObj(o)) return drop('shape');
  if (o.v !== INDEX_VERSION) return drop('index-version');
  if (o.fold !== FOLD_VERSION) return drop('fold-version', { foldWas: typeof o.fold === 'string' ? o.fold.slice(0, 32) : null, foldNow: FOLD_VERSION });
  if (!isObj(o.entries)) return drop('shape');
  return { entries: new Map(Object.entries(o.entries)), discardReason: null };
}

/** Entries by id, or an empty map (missing, unreadable, another version, any malformed byte). Transient win32 errors retried, bounded. */
export function readFoldIndex(file, opts) { return readFoldIndexInfo(file, opts).entries; }

/** Layout: a header line `{"v":1,"fold":"…","entries":{`, one `"id":{…},` line per entry, then `}}`. Still one JSON value. */
export function serializeFoldIndex(entries) {
  const out = [`${JSON.stringify({ v: INDEX_VERSION, fold: FOLD_VERSION }).slice(0, -1)},"entries":{`];
  const ids = [...entries.keys()];
  for (let i = 0; i < ids.length; i++) out.push(`${JSON.stringify(ids[i])}:${JSON.stringify(entries.get(ids[i]))}${i < ids.length - 1 ? ',' : ''}`);
  out.push('}}');
  return out.join('\n');
}

/**
 * Atomic replace under <file>.lock. Never waits for the lock: held by a live writer (or not creatable) means "skipped" (the
 * index is only a cache; that writer's snapshot is as valid as ours). Returns 'written' | 'busy' | 'failed'.
 */
export function writeFoldIndex(file, data, { sleep = sleepSync } = {}) {
  const lockFile = `${file}.lock`;
  const token = randomUUID();
  let got;
  try { got = acquireStartLock(lockFile, { staleMs: LOCK_STALE_MS, body: { token } }); } catch { got = false; }
  if (!got) return 'busy';
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return 'written'; } catch (e) {
        if (i >= 5 || !TRANSIENT.includes(e?.code)) throw e;
        sleep(10 * (i + 1));
      }
    }
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    return 'failed';
  } finally {
    try { if (readLock(lockFile)?.token === token) fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ }
  }
}
