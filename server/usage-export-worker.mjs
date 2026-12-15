import { existsSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { loadRuns } from "../scripts/audit-owner-stamps.mjs";
import { auditTrust } from "../scripts/audit-trust.mjs";
import { auditW1Scorecard } from "../scripts/w1-scorecard.mjs";

const agentDir = join(workerData.home, "runner", "agents");
const runs = existsSync(agentDir) ? loadRuns(agentDir) : [];
const options = { ...workerData, runs, cachedOnly: true };
const trust = await auditTrust({ ...options, includeSamples: true });
const w1 = await auditW1Scorecard(options);
parentPort.postMessage({ trust, w1 });
