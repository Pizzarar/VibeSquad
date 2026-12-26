import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { applyRunEvent, createFixOfferAccumulator } from "../scripts/audit-owner-stamps.mjs";
import { auditTrust, createCommsCollector, readLogs } from "../scripts/audit-trust.mjs";
import { auditW1Scorecard, foldFrictionAgent, FRICTION_EVENT_TYPES, readFrictionAgents } from "../scripts/w1-scorecard.mjs";

const MINUTE = 60_000;
const FAST_EXPORT_TYPE_RE = /"type"\s*:\s*"(?:created|meta|archive|unarchive|cancel|exit|error|status|session|model|tool_call|turn_done|output|input|usage)"|"versionId"\s*:/;
const FAST_TOOL_CALL_RE = /"type"\s*:\s*"tool"/;
const FAST_PHASE_CALL_RE = /"phase"\s*:\s*"call"/;
const FAST_TS_RE = /"ts"\s*:\s*(\d+(?:\.\d+)?)/;
const COMMS_EXTRA_TYPES = new Set(["created", "output", "session", "model", "tool_call", "turn_done"]);

function scanExportAgents(home, { since, until, now }) {
  const agentDir = join(home, "runner", "agents");
  const archivedDir = join(home, "runner", "agents-archive");
  const hasAgentDir = existsSync(agentDir);
  const trustWindow = { since: since ?? -Infinity, until: until ?? now + 1 };
  const w1Window = { since: since ?? -Infinity, until: until ?? now + 1 };
  const w1CommsWindow = { since: since === undefined ? -Infinity : since - 60 * MINUTE, until: w1Window.until };
  const runs = [];
  const trustComms = createCommsCollector({ includeOutputs: false });
  const w1Comms = createCommsCollector({ includeOutputs: true, compactEvidence: true });
  const fixOfferAcc = createFixOfferAccumulator({ since: w1Window.since, until: w1Window.until - 1 });
  const frictionAgents = [];
  const deskAgents = [];
  let lastOwnerBeforeWindow = -Infinity;
  const seenFiles = new Set();

  if (hasAgentDir) {
    for (const file of readdirSync(agentDir)) {
      if (!file.endsWith(".jsonl")) continue;
      seenFiles.add(file);
      const id = file.slice(0, -6);
      const run = { id, outputs: 0, maxCtx: 0, inputs: [] };
      const extra = [];
      const frictionEvents = [];
      let createdMeta = {};
      const content = readFileSync(join(agentDir, file), "utf8");
      for (const line of content.split("\n")) {
        if (!line) continue;
        const isToolCall = FAST_TOOL_CALL_RE.test(line) && FAST_PHASE_CALL_RE.test(line);
        if (!isToolCall && !FAST_EXPORT_TYPE_RE.test(line)) {
          const tm = FAST_TS_RE.exec(line);
          if (tm) run.endTs = Math.max(run.endTs || 0, Number(tm[1]));
          continue;
        }
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        applyRunEvent(run, e);
        if (e.type === "created") createdMeta = e.meta || {};
        else if (e.type === "output") fixOfferAcc.addOutput(id, createdMeta, e);
        if (e.type !== "input" && (COMMS_EXTRA_TYPES.has(e.type) || e.versionId || (e.type === "tool" && e.phase === "call"))) {
          extra.push(e);
        }
        if (FRICTION_EVENT_TYPES.has(e.type) || (e.type === "input" && e.owner === true)) {
          frictionEvents.push(e);
        }
      }
      if (run.ts) {
        runs.push(run);
        trustComms.addRun(run, extra, trustWindow);
        w1Comms.addRun(run, extra, w1CommsWindow);
      }
      const fr = foldFrictionAgent(id, frictionEvents, false, w1Window);
      if (fr.lastOwnerBeforeWindow > lastOwnerBeforeWindow) lastOwnerBeforeWindow = fr.lastOwnerBeforeWindow;
      if (fr.agent) frictionAgents.push(fr.agent);
      if (fr.deskAgent) deskAgents.push(fr.deskAgent);
    }
  }

  const archived = readFrictionAgents(home, w1Window, { archivedOnly: true, skipFiles: seenFiles });
  if (archived.lastOwnerBeforeWindow > lastOwnerBeforeWindow) lastOwnerBeforeWindow = archived.lastOwnerBeforeWindow;
  if (archived.agents?.length) frictionAgents.push(...archived.agents);
  if (archived.deskAgents?.length) deskAgents.push(...archived.deskAgents);

  const friction = {
    agents: hasAgentDir || existsSync(archivedDir) ? frictionAgents : undefined,
    deskAgents,
    lastOwnerBeforeWindow,
  };
  return {
    runs,
    trustComms: trustComms.finish(),
    w1Comms: w1Comms.finish(),
    friction,
    fixOffers: hasAgentDir ? fixOfferAcc.finish().total : undefined,
  };
}

const logs = readLogs(workerData.home);
const scanned = scanExportAgents(workerData.home, workerData);
const options = { ...workerData, runs: scanned.runs, logs, cachedOnly: true };
const trust = await auditTrust({ ...options, comms: scanned.trustComms, includeSamples: true });
const w1 = await auditW1Scorecard({
  ...options,
  comms: scanned.w1Comms,
  friction: scanned.friction,
  fixOffers: scanned.fixOffers,
});
parentPort.postMessage({ trust, w1 });
