// E4 (@per, PLAN_PER_E2_E4_ARMS_1219): worker prompt arm `vs.worker_prefix=full|core`.
// After the start date, only mechanical Implement spawns qualify. Archived and live roster
// labels persist assignment per work ID or branch. The hook may scan up to 10,000 roster entries.
// VS_WORKER_PREFIX_ARM accepts full, core, or alternate. A roster assignment takes precedence
// over full or core. Unset or unknown values disable the experiment and render the full prompt.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { legacyProfileRole } from "./legacy-profile-roles.mjs";
import { normalizeStakes } from "./stakes-ladder.mjs";
import { vibesquadHome } from "./user-settings.mjs";

export const WORKER_PREFIX_LABEL = "vs.worker_prefix";
export const WORKER_PREFIX_UNIT_LABEL = "vs.worker_prefix_unit";
const START = Date.parse("2027-01-02T00:00:00Z");
const isArm = (value) => value === "full" || value === "core";

export function workerPrefixUnit({ mode, role, profile, stakes, team, lane, workId, branch, now = Date.now() }) {
  if (!isArm(mode) && mode !== "alternate") return "";
  if (now < START || role !== "worker" || normalizeStakes(stakes) !== "mechanical") return "";
  if (String(legacyProfileRole(profile)?.role || profile).trim().toLowerCase() !== "implement") return "";
  if (!team || !lane || !(workId || branch)) return "";
  return JSON.stringify([team, lane, workId ? "work" : "branch", workId || branch]);
}

export function decideWorkerPrefix(mode, unit, agents) {
  if ((!isArm(mode) && mode !== "alternate") || !unit) return "";
  for (const agent of agents) {
    const labels = agent.labels ?? {};
    if (labels[WORKER_PREFIX_TRIAL_LABEL] !== undefined) continue; // owner trial units never influence the formal cohort
    if (labels[WORKER_PREFIX_UNIT_LABEL] === unit && isArm(labels[WORKER_PREFIX_LABEL])) {
      return labels[WORKER_PREFIX_LABEL];
    }
  }
  if (isArm(mode)) return mode;
  // Stable assignment even when two spawns occur before either label is visible.
  return createHash("sha256").update(unit).digest()[0] % 2 ? "core" : "full";
}

const CORE_RULE = /^- (?:R(?:0|1|2\/R7|4|6|8|10|11|12|13|17|19)\b|Attribution \(Community Accolades\):|Process:)/;

export function coreWorkerRules(layer) {
  return layer.split("\n").filter((line, index) => index === 0 || CORE_RULE.test(line)).join("\n");
}

// Owner-only trial switch (E4 follow-up, idea-2894). Bypasses ONLY the START date gate so the owner can try the
// core worker prefix by hand. Default OFF. Trial spawns carry vs.worker_prefix_trial=owner (+ _trial_unit) and never
// the formal cohort labels above, so enrollment and E1/usage counts stay clean. Eligibility is the arm's:
// mechanical-stakes Implement workers only; everything else keeps the full prompt.
// Owner command (owner shell only, refused from any agent shell and by the server for non-owner callers):
//   vs worker-prefix-trial on|off|status
// Switching OFF affects NEW spawns only: the trial is decided for fresh spawns (prompt not yet composed by the hook).
// A carried / re-entered / retried request is hands-off for the trial path (no relabel, restore or re-stamp), and a unit
// already started in trial keeps its core prompt and sticky trial labels for its lifetime (until respawn). Trial-labelled
// requests and roster records are ignored by formal assignment, so a trial unit never enters the formal cohort.
// State lives in <VIBESQUAD_HOME>/worker-prefix-trial.json, written only by the owner-checked runner route.
export const WORKER_PREFIX_TRIAL_LABEL = "vs.worker_prefix_trial";
export const WORKER_PREFIX_TRIAL_UNIT_LABEL = "vs.worker_prefix_trial_unit";
export const WORKER_PREFIX_TRIAL_VALUE = "owner";

export const workerPrefixTrialFile = () => join(vibesquadHome(), "worker-prefix-trial.json");

export function readWorkerPrefixTrial(file = workerPrefixTrialFile()) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))?.enabled === true;
  } catch {
    return false; // missing or corrupt fails closed: OFF
  }
}

export function writeWorkerPrefixTrial(enabled, file = workerPrefixTrialFile()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ enabled: enabled === true, at: new Date().toISOString() }) + "\n");
  renameSync(tmp, file);
  return enabled === true;
}

// Same eligibility as the arm, date gate bypassed. Returns the unit key or "".
export function workerPrefixTrialUnit(args) {
  return workerPrefixUnit({ ...args, mode: "core", now: START });
}

// Runner-route handler: owner callers only.
export function ownerWorkerPrefixTrial(method, { caller, body }) {
  const refuse = (message, status) => { throw Object.assign(new Error(message), { status }); };
  if (caller?.kind !== "owner") refuse("Owner only", 403);
  if (method === "GET") return { enabled: readWorkerPrefixTrial() };
  if (method !== "POST") refuse("Method not allowed", 405);
  if (typeof body?.enabled !== "boolean") refuse("Give enabled: true|false", 400);
  return { enabled: writeWorkerPrefixTrial(body.enabled) };
}
