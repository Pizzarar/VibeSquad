// One Chat W1. One writer per lane, including the standalone restart process.
// seq is allocated before I/O. A positive receipt commits just that proposal.
// The runner's input event is the receipt if the sender dies before commit.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { withSavedReply } from "./context-chips.mjs";
import { withFileLock } from "./file-lock.mjs";
import { effectiveAgentRole, findTeamInRegistry, isLiveAgent, isRemovedLane } from "./identity.mjs";
import { isClientMsgId } from "../runner/runner.mjs";

const lower = v => String(v ?? "").trim().toLowerCase();
const home = base => base || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");

// Never slug a label. Resolve aliases inside the named team, then use exact
// registered ids (including leading/trailing hyphens) for every path and CAS.
export function replyLane(agent, teams) {
  const labels = agent?.labels;
  const team = findTeamInRegistry(labels?.team, teams);
  const lanes = team?.lanes ?? [];
  const hint = lower(labels?.lane || labels?.lead);
  const lane = hint ? lanes.find(l => lower(l.id) === hint)
    ?? lanes.find(l => l.aliases?.some(a => lower(a) === hint))
    : lanes.length === 1 ? lanes[0] : null;
  if (!lane || isRemovedLane(lane)) return null;
  return { teamId: team.id, laneId: lane.id };
}

function laneKey({ teamId, laneId }) {
  const parts = [lower(teamId), lower(laneId)];
  if (!parts.every(p => /^[a-z0-9_-]+$/.test(p))) throw new Error("Invalid reply lane");
  return parts.join(".");
}

export function liveReplyLead(agent, scope, teams) {
  const lane = replyLane(agent, teams);
  return !!lane && laneKey(lane) === laneKey(scope) && isLiveAgent(agent) && effectiveAgentRole(agent) === "lead";
}

const fileFor = scope => join(home(scope.baseHome), "owner-replies", laneKey(scope) + ".json");
const emptyState = () => ({ gen: randomUUID(), seq: 0, targets: [] });
const validSeq = seq => Number.isSafeInteger(seq) && seq >= 0;
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
const validTarget = t => validId(t?.id)
  && [t.block, t.chips, t.adopted].every(v => v === undefined || typeof v === "string")
  && [t.ack, t.seen, t.rejected].every(v => v === undefined || validSeq(v));
const validReply = reply => validSeq(reply?.seq) && validId(reply.agentId)
  && typeof reply.text === "string" && (reply.holder === undefined || validId(reply.holder))
  && (reply.clientMsgId === undefined || (typeof reply.clientMsgId === "string" && reply.clientMsgId.length > 0 && reply.clientMsgId.length <= 200))
  && (reply.ledgerSourceMsgId === undefined || (typeof reply.ledgerSourceMsgId === "string" && reply.ledgerSourceMsgId.length > 0 && reply.ledgerSourceMsgId.length <= 200));

function validState(state) {
  if (!validSeq(state?.seq) || !Array.isArray(state.targets) || !state.targets.every(validTarget)) return false;
  if (state.gen !== undefined && (typeof state.gen !== "string" || !/^[a-f0-9-]{36}$/.test(state.gen))) return false;
  if (state.reply !== undefined && !validReply(state.reply)) return false;
  const p = state.pending;
  return p === undefined || (validId(p?.id) && typeof p.nonce === "string" && p.nonce.length > 0
    && validSeq(p.offset) && validTarget(p.target) && p.target.id === p.id
    && (p.reply === undefined || validReply(p.reply)));
}

function read(file, laneLock) {
  let contents;
  try { contents = readFileSync(file, "utf8"); }
  catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  try {
    const state = JSON.parse(contents);
    if (validState(state)) return state;
  } catch (err) { if (!(err instanceof SyntaxError)) throw err; }

  // Admission only holds the input lock. The lane writer owns quarantine.
  if (laneLock) {
    laneLock.assertOwned();
    const corrupt = file + ".corrupt-" + Date.now() + "-" + randomUUID();
    renameSync(file, corrupt);
    console.warn(`[owner-replies] Quarantined invalid reply store at ${corrupt}`);
  }
  return null;
}

function inputLog(scope, id) {
  if (!validId(id)) throw new Error("Invalid reply target");
  return join(home(scope.baseHome), "runner", "agents", id + ".jsonl");
}

async function received(scope, pending) {
  const path = inputLog(scope, pending.id);
  if (!statSync(path, { throwIfNoEntry: false })) return false;
  // Only inspect events after the intent was prepared, even on long-running leads.
  const stream = createReadStream(path, { start: pending.offset });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.includes(pending.nonce)) continue;
      let event;
      try { event = JSON.parse(line); }
      catch { continue; } // The runner cannot replay a torn input line.
      if (event?.type === "input" && event.pilotReceipt === pending.nonce) return true;
    }
    return false;
  } finally { stream.destroy(); }
}

function matches(state, ticket, id) {
  return state.seq === ticket.seq && state.pending?.nonce === ticket.nonce && state.pending?.id === id;
}

// Short admission lock shared with settlement. A timed-out POST cannot
// arrive after recovery has decided it failed. Never wait on network here.
export function admitPilotInput(scope, ticket, id, accept) {
  const file = fileFor(scope);
  return withFileLock(file + ".input", async lock => {
    const state = read(file);
    if (!state || !matches(state, ticket, id) || await received(scope, state.pending)) {
      throw new Error("Stale pilot delivery");
    }
    lock.assertOwned();
    return accept(ticket.nonce);
  }, lockOptions);
}

const digest = text => createHash("sha256").update(text).digest("hex");
const accepted = r => !r?.redirectedTo && r?.ok !== false && r?.delivered !== false
  && (r?.ok === true || r?.delivered === true || typeof r?.queued === "boolean");

// A fresh successor receives its first reply in the create prompt. Serialize
// that choice separately: owner chat must stay open throughout the spawn.
const lockOptions = { timeoutMs: 60000, staleMs: Infinity };
export function withPilotSpawn(scope, run) {
  return withFileLock(fileFor(scope) + ".spawn", run, lockOptions);
}

const replySourceId = (gen, seq) => (gen ? `r:${gen}:${seq}` : `r:${seq}`);
const clientSourceId = (clientMsgId) => `c:${clientMsgId}`;

// seq orders all sends. Each target records its last positive ack, the reply
// it has seen, and any adoption waiting for an accepted chat or restart.
// pending holds a proposed change until runner acceptance is known.
export function withReplyLane(scope, run) {
  const file = fileFor(scope);
  return withFileLock(file, async lock => {
    let state = read(file, lock) ?? emptyState();
    const write = () => {
      lock.assertOwned();
      const tmp = file + "." + randomUUID() + ".tmp";
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, file);
    };
    const replaceTarget = target => {
      state.targets = state.targets.filter(t => t.id !== target.id).concat(target);
    };
    const settle = (ticket, ok) => withFileLock(file + ".input", async () => {
      const current = read(file, lock);
      if (!current) {
        state = emptyState();
        return false;
      }
      if (!matches(current, ticket, ticket.id)) throw new Error("Stale pilot acknowledgement");
      const p = current.pending;
      const delivered = ok || await received(scope, p);
      if (delivered) {
        replaceTarget(p.target);
        if (p.reply) state.reply = p.reply;
      }
      delete state.pending;
      write();
      return delivered;
    }, lockOptions);
    if (state.pending) await settle({ ...state.pending, seq: state.seq }, false);

    const targetFor = id => state.targets.find(t => t.id === id) ?? { id };
    // Move ownership even when the original prompt already contained the
    // reply. The next handoff can then be recovered from just its immediate
    // predecessor. Never replace a newer chat to the successor.
    function transfer(from, to) {
      const r = state.reply;
      if (!r || (r.holder ?? r.agentId) !== from) return;
      r.holder = to;
      write();
    }
    // A create with a lost HTTP response still left the sequence in the
    // successor's labels, alongside vs.handoff-from, on the original create.
    function savedFor(agent, { restore = false } = {}) {
      const r = state.reply;
      const from = agent.labels?.["vs.handoff-from"];
      const t = targetFor(agent.id);
      if (!r || ![agent.id, from].includes(r.holder ?? r.agentId)) return null;
      // Existing stores keep their numeric labels until they are rebuilt.
      const sequenceLabel = state.gen ? `${state.gen}:${r.seq}` : String(r.seq);
      if (!restore && (t.seen === r.seq || agent.labels?.["vs.reply-seq"] === sequenceLabel)) return null;
      return { ...r, sequenceLabel };
    }
    async function deliver({ agent, kind, chips, reply, text, send, clientMsgId }) {
      const id = agent.id;
      const prev = targetFor(id);
      const target = { ...prev };
      const from = agent.labels?.["vs.handoff-from"];
      const chat = kind === "chat";
      const rawClientMsgId = typeof clientMsgId === "string" ? clientMsgId.trim() : "";
      const msgId = isClientMsgId(rawClientMsgId) ? rawClientMsgId : undefined;
      if (kind === "adopt" && prev.adopted === from) return;
      // A failed adoption is carried on the next chat/resume only. Retrying
      // the handoff itself must never send the block again.
      const block = kind === "reject" ? chips : prev.block ?? chips;
      const hash = digest(block);
      const unchanged = prev.chips === hash;
      if (kind === "adopt") {
        target.adopted = from;
        if (unchanged && !reply) {
          // Owner chat won the race. Seal this adoption even if a later
          // evaluator rebuilds different chips after the log changes.
          replaceTarget(target);
          write();
          return;
        }
        replaceTarget({ ...target, block });
      }
      const seq = ++state.seq;
      const replySourceMsgId = replySourceId(state.gen, seq);
      const sourceMsgId = msgId ? clientSourceId(msgId) : replySourceMsgId;
      if (kind !== "reject") delete target.block;
      target.ack = seq;
      target.chips = hash;
      if (reply) target.seen = reply.seq;
      if (kind === "reject" && reply) target.rejected = reply.seq;
      const offset = statSync(inputLog(scope, id), { throwIfNoEntry: false })?.size ?? 0;
      const nonce = randomUUID();
      state.pending = { id, nonce, offset, target,
        ...(chat ? { reply: { seq, agentId: id, text: text.slice(0, 2000), ...(msgId ? { clientMsgId: msgId } : {}) } } : {}) };
      write();
      const ticket = { teamId: scope.teamId, laneId: scope.laneId, seq, nonce };
      const context = withSavedReply(block, reply);
      const message = chat ? (unchanged && !reply ? text : context + "\n\n" + text) : (text ?? "") + context;
      let result;
      try { result = await send(message, { pilotDelivery: ticket }); }
      catch (err) {
        if (await settle({ ...ticket, id }, false)) return { ok: true, seq, sourceMsgId, replySourceMsgId };
        throw err;
      }
      const ok = await settle({ ...ticket, id }, accepted(result));
      return { ok, seq, sourceMsgId, replySourceMsgId };
    }
    return run({ savedFor, transfer, deliver, targetFor, reply: state.reply });
  }, lockOptions);
}

/**
 * Record the ledger sourceMsgId actually used for a settled reply (e.g. a collision key `c:#<hash>`)
 * so restart/handoff reconciliation replays against the exact ledger row.
 */
export function recordReplySourceMsgId(scope, seq, sourceMsgId) {
  if (!Number.isSafeInteger(seq) || typeof sourceMsgId !== "string" || !sourceMsgId.trim() || sourceMsgId.trim().length > 200) {
    return Promise.resolve(false);
  }
  const cleanId = sourceMsgId.trim();
  const file = fileFor(scope);
  return withFileLock(file, async lock => {
    const state = read(file, lock);
    if (!state?.reply || state.reply.seq !== seq) return false;
    if (state.reply.ledgerSourceMsgId === cleanId) return true;
    state.reply = { ...state.reply, ledgerSourceMsgId: cleanId };
    lock.assertOwned();
    const tmp = file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  }, lockOptions);
}

/**
 * Read-only snapshot of a lane's W1 reply receipt store (never quarantines or mutates).
 * Returns null when no store exists or the store is invalid.
 */
export function readReplyReceipt(scope) {
  if (!scope || typeof scope !== "object") return null;
  let file;
  try { file = fileFor(scope); } catch { return null; }
  const state = read(file, null);
  if (!state) return null;
  const sourceIdFor = (r) => (
    r.ledgerSourceMsgId
      || (r.clientMsgId ? clientSourceId(r.clientMsgId) : replySourceId(state.gen, r.seq))
  );
  return {
    gen: state.gen ?? null,
    seq: state.seq,
    reply: state.reply
      ? {
          ...state.reply,
          sourceMsgId: sourceIdFor(state.reply),
          replySourceMsgId: replySourceId(state.gen, state.reply.seq),
        }
      : null,
    pending: state.pending
      ? {
          id: state.pending.id,
          nonce: state.pending.nonce,
          offset: state.pending.offset,
          hasReply: Boolean(state.pending.reply),
          reply: state.pending.reply
            ? {
                ...state.pending.reply,
                sourceMsgId: sourceIdFor(state.pending.reply),
                replySourceMsgId: replySourceId(state.gen, state.pending.reply.seq),
              }
            : null,
        }
      : null,
    targets: structuredClone(state.targets),
  };
}
