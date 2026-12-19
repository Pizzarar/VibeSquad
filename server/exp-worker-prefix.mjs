// E4 (@per, PLAN_PER_E2_E4_ARMS_1219): worker prompt arm `vs.worker_prefix=full|core`.
// After the start date, only mechanical Implement spawns qualify. Archived and live roster
// labels persist assignment per work ID or branch. The hook may scan up to 10,000 roster entries.
// VS_WORKER_PREFIX_ARM accepts full, core, or alternate. A roster assignment takes precedence
// over full or core. Unset or unknown values disable the experiment and render the full prompt.

import { createHash } from "node:crypto";
import { legacyProfileRole } from "./legacy-profile-roles.mjs";
import { normalizeStakes } from "./stakes-ladder.mjs";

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
