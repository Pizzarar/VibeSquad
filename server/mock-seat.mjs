// @Dra M3b2: short-lived seat dispatch for mock riffs. Reuses the runner backend's createAgent / waitForFinish /
// fetchAgentTimeline (the primitives schedules.mjs uses to start a worker) and schedules.mjs's mid-tier Implement
// config. Dispatch is an injectable function: (prompt, {label}) => reply text.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { auditSpawnConfig } from "./schedules.mjs";
import { lastAssistantText } from "./mcp/tools.mjs";

export const SEAT_TIMEOUT_MS = 5 * 60 * 1000;
export class SeatError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Default dispatcher over a runner backend. `backend` is lazy so importing this module stays light. */
export function createSeatDispatch({ backend, home, timeoutMs = SEAT_TIMEOUT_MS, providerOptions = {} } = {}) {
  return async function dispatch(prompt, { label = "mock" } = {}) {
    const b = backend ?? (await import("./backend/index.mjs")).sharedRunnerBackend();
    const config = auditSpawnConfig(providerOptions);
    if (!config) throw new SeatError("SEAT_UNAVAILABLE", "No enabled Implement provider for a mock seat");
    // Scratch cwd: the seat answers in text only and has no reason to touch a repo.
    const cwd = path.join(home, "mock-seats", String(label).replace(/[^a-z0-9_-]/gi, "_").slice(0, 64));
    mkdirSync(cwd, { recursive: true });
    let agent;
    try {
      agent = await b.createAgent({ config: { ...config, cwd, title: "Mock seat" }, initialPrompt: prompt, labels: { role: "worker", profile: "Implement", mockSeat: "1" } });
    } catch (e) { throw new SeatError("SEAT_UNAVAILABLE", `Seat could not start: ${e?.message ?? e}`); }
    const id = agent?.id;
    if (!id) throw new SeatError("SEAT_UNAVAILABLE", "Seat did not return an id");
    try {
      const done = await b.waitForFinish(id, timeoutMs);
      if (done.status === "timeout") {
        await b.cancelAgent?.(id)?.catch?.(() => {});
        throw new SeatError("SEAT_TIMEOUT", `Seat did not finish in ${Math.round(timeoutMs / 1000)}s`);
      }
      if (done.status !== "idle") throw new SeatError("SEAT_FAILED", done.error || "Seat exited without a reply");
      return lastAssistantText(await b.fetchAgentTimeline(id, { direction: "tail", limit: 400 }), Infinity);
    } finally {
      try { await b.archiveAgent?.(id); } catch {}
    }
  };
}
