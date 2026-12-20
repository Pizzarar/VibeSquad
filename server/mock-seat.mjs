// @Dra M3b2: short-lived seat dispatch for mock riffs. Reuses the runner backend's createAgent / waitForFinish /
// fetchAgentTimeline (the same primitives schedules.mjs uses to start a worker). Dispatch is an injectable function:
// (prompt, {label, signal}) => reply text.
// @Dra M3b fix H1: the seat prompt embeds untrusted mock HTML, so the seat is TEXT-ONLY: label vs.tools=none makes the
// claude adapter pass `--tools ""` (no built-in tools), --strict-mcp-config with no MCP config (no vibesquad MCP) and
// --permission-mode dontAsk, and the runner gives it no VS_AGENT_TOKEN (runner/adapters/claude.mjs isTextOnlyAgent,
// runner/runner.mjs agentEnv). Only Claude has that mode, so the seat is pinned to the Claude Implement rung; a provider
// without it refuses the agent (runner.mjs requireTextOnlySupport) instead of starting it with tools.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TEXT_ONLY_LABEL } from "../runner/adapters/claude.mjs";
import { SEAT_OWNER_READ, isSeatTranscript } from "../runner/seat-transcript.mjs";
import { roleRungs } from "./headroom-spill.mjs";
import { lastAssistantText } from "./mcp/tools.mjs";
import { readRoutingModes } from "./provider-failover.mjs";
import { DEFAULT_TIER_LADDER, PROVIDERS, PROVIDER_IDS, ROLE_PROVIDER_CHAINS } from "./provider-registry.mjs";
import { ROLE_TABLE } from "./role-route.mjs";
import { runnerProviderOf } from "./spawn-route.mjs";

export const SEAT_TIMEOUT_MS = 5 * 60 * 1000;
export const SEAT_PROVIDER = PROVIDER_IDS.find((id) => PROVIDERS[id]?.textOnlySeat === true) ?? null;
export const SEAT_MODE = "dontAsk";
export const SEAT_LABELS = Object.freeze({ role: "worker", profile: "Implement", mockSeat: "1", [TEXT_ONLY_LABEL]: "none" });
export class SeatError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** The Claude mid Implement rung, text-only. null when no Claude rung is enabled (the seat is then unavailable). */
export function seatSpawnConfig(providerOptions) {
  const routingModes = readRoutingModes(providerOptions);
  for (const pool of ROLE_PROVIDER_CHAINS.implement) {
    if (runnerProviderOf(pool) !== SEAT_PROVIDER) continue;
    const [rung] = roleRungs(pool, "mid", "implement", DEFAULT_TIER_LADDER[pool]?.mid, { routingModes });
    if (!rung) continue;
    return {
      provider: SEAT_PROVIDER,
      model: rung.model,
      modeId: SEAT_MODE,
      thinkingOptionId: rung.effort ?? ROLE_TABLE.implement.modes[SEAT_PROVIDER]?.effort,
      featureValues: PROVIDERS[SEAT_PROVIDER]?.featureValues,
    };
  }
  return null;
}

const abortError = () => new SeatError("SEAT_TIMEOUT", "Seat was cancelled");

// @Dra seat fix M2: seats pending scrub. A seat's raw transcript (owner HTML / spec + reply) lives in the runner log until the
// archive rewrites it, so every seat this server starts must end archived even when the request around it fails. The id is
// written to a ledger the moment the runner returns it (RunnerBackend.createAgent onCreated, before any follow-up read that
// can fail) and leaves the ledger only after an archive (= scrub) succeeds. recoverStrandedSeats() retries the ledger and
// archives any unarchived seat on the roster that no dispatch of this process holds (a create whose answer never arrived);
// it runs before every dispatch and once at server start (serve.mjs).
const inFlight = new Set(); // seat ids a dispatch of this process still owns
let creating = 0; // creates whose id is not known yet: the roster sweep waits for them
// @Dra seat fix4 M3: bumped when a create starts. The roster sweep reads it before and after its listAgents() await: a create
// that began meanwhile can be on the roster it got back before its id reached inFlight, so that roster decides nothing.
let createGen = 0;
const ledgerFile = (home) => path.join(home, "mock-seats", "pending-scrub.json");
export function readSeatLedger(home) {
  try {
    const ids = JSON.parse(readFileSync(ledgerFile(home), "utf8"))?.ids;
    return new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === "string" && x) : []);
  } catch { return new Set(); }
}
function writeSeatLedger(home, ids) {
  const f = ledgerFile(home);
  mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ids: [...ids] }), { mode: 0o600 });
  renameSync(tmp, f);
}
const ledgerAdd = (home, id) => { const s = readSeatLedger(home); s.add(id); writeSeatLedger(home, s); };
const ledgerDrop = (home, id) => { const s = readSeatLedger(home); if (s.delete(id)) writeSeatLedger(home, s); };
const gone = (e) => e?.status === 404 || /no such agent/i.test(String(e?.message ?? e));

/** Archive (and so scrub) one seat; true when it is archived or no longer exists. Drops it from the ledger then. */
async function scrubSeat(b, home, id) {
  try { await b.archiveAgent(id); } catch (e) {
    if (!gone(e)) { console.warn(`[vibesquad] mock seat ${id}: archive failed, kept for retry (${e?.code ?? "error"})`); return false; }
  }
  try { ledgerDrop(home, id); } catch { /* ledger unwritable: the next pass archives it again (idempotent) */ }
  return true;
}

/** One recovery pass: { done (ids scrubbed), listed (the roster sweep ran), pending (ledger ids this process does not hold) }. */
async function recoveryPass({ backend, home } = {}) {
  const done = [];
  let listed = false;
  try {
    const b = backend ?? (await import("./backend/index.mjs")).sharedRunnerBackend();
    for (const id of readSeatLedger(home)) if (!inFlight.has(id) && (await scrubSeat(b, home, id))) done.push(id);
    if (creating === 0 && typeof b.listAgents === "function") {
      const gen = createGen;
      let agents = [];
      try { agents = (await b.listAgents()) ?? []; listed = true; } catch { /* runner down: the ledger pass above is all we can do */ }
      // M3: admission moved while the roster was read (a create started, finished or is still waiting on its id): an unheld seat
      // on it may be that live riff, so this pass archives nothing from it (the ledger keeps what is really stranded, and the
      // next pass / dispatch sweeps again). No create can start between this check and the archive decisions below without
      // bumping createGen first, and a seat it creates is not on this roster.
      if (creating !== 0 || createGen !== gen) { agents = []; listed = false; }
      for (const a of agents) {
        if (!a?.id || a.archivedAt || inFlight.has(a.id) || !isSeatTranscript(a) || done.includes(a.id)) continue;
        try { ledgerAdd(home, a.id); } catch { /* still archive it now */ }
        if (await scrubSeat(b, home, a.id)) done.push(a.id);
      }
    }
  } catch (e) { console.warn(`[vibesquad] mock seat recovery: ${e?.message ?? e}`); }
  const pending = [...readSeatLedger(home)].filter((id) => !inFlight.has(id)).length;
  return { done, listed, pending };
}

/** Retry every seat pending scrub, then archive unarchived seats nobody holds. Never throws; returns the ids it scrubbed. */
export async function recoverStrandedSeats(opts = {}) {
  return (await recoveryPass(opts)).done;
}

/**
 * @Dra seat fix M2: the server-start recovery (serve.mjs). A seat stranded by a crash or a restart mid-riff would otherwise
 * keep its raw transcript until the next dispatch, which may never come. Runs after `firstDelayMs` and retries every
 * `retryDelayMs` (up to `maxTries` attempts in all) until a pass has read the roster and left nothing pending scrub. Never
 * throws; resolves { ok, tries, scrubbed }.
 */
export function scheduleSeatRecovery({
  backend, home, firstDelayMs = 20_000, retryDelayMs = 60_000, maxTries = 5,
  setTimer = (fn, ms) => setTimeout(fn, ms).unref?.(), warn = (text) => console.warn(text),
} = {}) {
  return new Promise((resolve) => {
    let tries = 0;
    const scrubbed = [];
    const attempt = async () => {
      tries += 1;
      const r = await recoveryPass({ backend, home });
      scrubbed.push(...r.done);
      if (r.listed && r.pending === 0) return resolve({ ok: true, tries, scrubbed });
      if (tries < maxTries) return void setTimer(attempt, retryDelayMs);
      warn(`[vibesquad] mock seat recovery gave up after ${tries} tries: ${r.listed ? `${r.pending} seat(s) still pending scrub` : "runner roster unreadable"}`);
      resolve({ ok: false, tries, scrubbed });
    };
    setTimer(attempt, firstDelayMs);
  });
}

/** Default dispatcher over a runner backend. `backend` is lazy so importing this module stays light. */
export function createSeatDispatch({ backend, home, timeoutMs = SEAT_TIMEOUT_MS, providerOptions = {} } = {}) {
  return async function dispatch(prompt, { label = "mock", signal } = {}) {
    // @Dra seat fix4 M4: the signal is carried through admission: checked at every setup step, passed to createAgent (rechecked
    // there right before the POST that starts Claude), and the abort handler is installed before the create, so an abort while
    // the create is in flight cancels and scrubs the seat as soon as its id is known.
    if (signal?.aborted) throw abortError();
    const b = backend ?? (await import("./backend/index.mjs")).sharedRunnerBackend();
    const config = seatSpawnConfig(providerOptions);
    if (!config) throw new SeatError("SEAT_UNAVAILABLE", "No enabled Claude Implement rung for a text-only mock seat");
    await recoverStrandedSeats({ backend: b, home });
    if (signal?.aborted) throw abortError();
    // Scratch cwd: the seat has no tools, so it never touches it; the CLI still needs a working directory.
    const cwd = path.join(home, "mock-seats", String(label).replace(/[^a-z0-9_-]/gi, "_").slice(0, 64));
    mkdirSync(cwd, { recursive: true });
    let id;
    const admit = (sid) => {
      if (!sid || id) return;
      id = sid;
      inFlight.add(sid);
      try { ledgerAdd(home, sid); } catch (e) { console.warn(`[vibesquad] mock seat ${sid}: ledger write failed (${e?.code ?? "error"})`); }
    };
    // L4: the route's outer timeout aborts `signal`; that cancels the seat (once its id is known) and the finally archives it.
    let onAbort;
    const aborted = new Promise((_, rej) => {
      onAbort = () => rej(abortError());
      if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    let agent;
    creating += 1;
    createGen += 1;
    try {
      if (signal?.aborted) throw abortError();
      // H1: the prompt rides in seatPrompt, admitted only by a runner with the seat security capability (RunnerBackend.createAgent).
      agent = await b.createAgent({ config: { ...config, cwd, title: "Mock seat" }, seatPrompt: prompt, onCreated: admit, labels: { ...SEAT_LABELS }, signal });
      admit(agent?.id);
    } catch (e) {
      signal?.removeEventListener("abort", onAbort);
      if (id) { await scrubSeat(b, home, id); inFlight.delete(id); } // started, then a follow-up read failed or was cancelled: archive (the runner's archive cancels an open turn)
      if (signal?.aborted) throw abortError();
      throw new SeatError("SEAT_UNAVAILABLE", `Seat could not start: ${e?.message ?? e}`);
    } finally { creating -= 1; }
    if (!id) { signal?.removeEventListener("abort", onAbort); throw new SeatError("SEAT_UNAVAILABLE", "Seat did not return an id"); }
    const cancel = async () => { try { await b.cancelAgent?.(id); } catch { /* archive below still stops it */ } };
    try {
      let done;
      try { done = await Promise.race([b.waitForFinish(id, timeoutMs), aborted]); }
      catch (e) { await cancel(); throw e; }
      if (done.status === "timeout") { await cancel(); throw new SeatError("SEAT_TIMEOUT", `Seat did not finish in ${Math.round(timeoutMs / 1000)}s`); }
      // M1: a fixed message: the seat's own error text is owner-only transcript and must not reach cap records or metrics.
      if (done.status !== "idle") throw new SeatError("SEAT_FAILED", "Seat exited without a reply");
      if (signal?.aborted) { await cancel(); throw abortError(); }
      // @Dra M3b fix5 H1: the owner read: RunnerBackend.fetchAgentTimeline stubs a seat for every caller without SEAT_OWNER_READ.
      return lastAssistantText(await b.fetchAgentTimeline(id, { direction: "tail", limit: 400, seatOwner: SEAT_OWNER_READ }), Infinity);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      // M2: one immediate retry; a seat still unscrubbed stays in the ledger for the next dispatch / server start.
      if (!(await scrubSeat(b, home, id))) await scrubSeat(b, home, id);
      inFlight.delete(id);
    }
  };
}
