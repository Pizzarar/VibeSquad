// @Dra M3b2: short-lived seat dispatch for mock riffs. Reuses the runner backend's createAgent / waitForFinish /
// fetchAgentTimeline (the same primitives schedules.mjs uses to start a worker). Dispatch is an injectable function:
// (prompt, {label, signal}) => reply text.
// @Dra M3b fix H1: the seat prompt embeds untrusted mock HTML, so the seat is TEXT-ONLY: label vs.tools=none makes the
// claude adapter pass `--tools ""` (no built-in tools), --strict-mcp-config with no MCP config (no vibesquad MCP) and
// --permission-mode dontAsk, and the runner gives it no VS_AGENT_TOKEN (runner/adapters/claude.mjs isTextOnlyAgent,
// runner/runner.mjs agentEnv). Only Claude has that mode, so the seat is pinned to the Claude Implement rung; a provider
// without it refuses the agent (runner.mjs requireTextOnlySupport) instead of starting it with tools.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { TEXT_ONLY_LABEL } from "../runner/adapters/claude.mjs";
import { SEAT_OWNER_READ } from "../runner/seat-transcript.mjs";
import { roleRungs } from "./headroom-spill.mjs";
import { lastAssistantText } from "./mcp/tools.mjs";
import { readRoutingModes } from "./provider-failover.mjs";
import { DEFAULT_TIER_LADDER, PROVIDERS, ROLE_PROVIDER_CHAINS } from "./provider-registry.mjs";
import { ROLE_TABLE } from "./role-route.mjs";
import { runnerProviderOf } from "./spawn-route.mjs";

export const SEAT_TIMEOUT_MS = 5 * 60 * 1000;
export const SEAT_PROVIDER = "claude";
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

/** Default dispatcher over a runner backend. `backend` is lazy so importing this module stays light. */
export function createSeatDispatch({ backend, home, timeoutMs = SEAT_TIMEOUT_MS, providerOptions = {} } = {}) {
  return async function dispatch(prompt, { label = "mock", signal } = {}) {
    if (signal?.aborted) throw abortError();
    const b = backend ?? (await import("./backend/index.mjs")).sharedRunnerBackend();
    const config = seatSpawnConfig(providerOptions);
    if (!config) throw new SeatError("SEAT_UNAVAILABLE", "No enabled Claude Implement rung for a text-only mock seat");
    // Scratch cwd: the seat has no tools, so it never touches it; the CLI still needs a working directory.
    const cwd = path.join(home, "mock-seats", String(label).replace(/[^a-z0-9_-]/gi, "_").slice(0, 64));
    mkdirSync(cwd, { recursive: true });
    let agent;
    try {
      agent = await b.createAgent({ config: { ...config, cwd, title: "Mock seat" }, initialPrompt: prompt, labels: { ...SEAT_LABELS } });
    } catch (e) { throw new SeatError("SEAT_UNAVAILABLE", `Seat could not start: ${e?.message ?? e}`); }
    const id = agent?.id;
    if (!id) throw new SeatError("SEAT_UNAVAILABLE", "Seat did not return an id");
    const cancel = async () => { try { await b.cancelAgent?.(id); } catch { /* archive below still stops it */ } };
    let onAbort;
    try {
      // L4: the route's outer timeout aborts `signal`; that cancels the seat here and the finally archives it.
      const aborted = new Promise((_, rej) => {
        onAbort = () => rej(abortError());
        if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
      });
      aborted.catch(() => {});
      let done;
      try { done = await Promise.race([b.waitForFinish(id, timeoutMs), aborted]); }
      catch (e) { await cancel(); throw e; }
      if (done.status === "timeout") { await cancel(); throw new SeatError("SEAT_TIMEOUT", `Seat did not finish in ${Math.round(timeoutMs / 1000)}s`); }
      if (done.status !== "idle") throw new SeatError("SEAT_FAILED", done.error || "Seat exited without a reply");
      if (signal?.aborted) { await cancel(); throw abortError(); }
      // @Dra M3b fix5 H1: the owner read: RunnerBackend.fetchAgentTimeline stubs a seat for every caller without SEAT_OWNER_READ.
      return lastAssistantText(await b.fetchAgentTimeline(id, { direction: "tail", limit: 400, seatOwner: SEAT_OWNER_READ }), Infinity);
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      try { await b.archiveAgent?.(id); } catch {}
    }
  };
}
