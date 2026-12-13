// Workflow stamp at dispatch (PLAN_PER_POST03 P1, idea-223): every spawn carries a `wf` label naming its workflow arm, so
// @usage can attribute units from the run record (runner `created` event meta.labels.wf) without merge-subject `[wf:]` tags.
// The arm vocabulary matches the pilot tags already in git history: sonnet / opus / haiku / fable (Claude tiers),
// gemini / flash / carbon (Antigravity), dsp / dsf (DeepSeek pro / flash via opencode).

import { canonicalFamily, familyOfProviderModel, lineageOfModel, MODEL_FAMILIES, modelLineOf,
  poolOfKey, providerOfRouteName } from "./provider-registry.mjs";

/** Label key carrying the workflow arm. Not protected or stripped by the runner, so a caller may set it (override wins). */
export const WF_LABEL = "wf";
/** Env twin of the label, for spawn paths that cannot pass labels. */
export const WF_ENV = "VS_WF";

const MAX_LEN = 40;

/** A caller-supplied arm, normalised (lowercase, [a-z0-9+._-] only, capped). "" when nothing usable. */
export function normalizeWfLabel(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\[?wf:/, "")
    .replace(/\]$/, "")
    .replace(/[^a-z0-9+._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, MAX_LEN);
}

function familyOf(provider, model) {
  const key = String(provider ?? "").trim().toLowerCase();
  if (!key) return "";
  const name = key.split("/")[0];
  const route = poolOfKey(key) || providerOfRouteName(name) || name;
  return familyOfProviderModel(route, model) || familyOfProviderModel(route) || canonicalFamily(name)
    || Object.entries(MODEL_FAMILIES).find(([, f]) => f.workflow?.providerAlias?.test(name))?.[0]
    || name;
}

/** Default arm from the resolved provider and model, falling back to the profile and model lineage. */
export function deriveWfArm({ provider, model, profile } = {}) {
  const profName = String(profile?.name ?? "").trim().toLowerCase();
  const m = (String(model ?? "").trim() || String(profile?.model ?? "").trim()).toLowerCase();
  const family = familyOf(provider, m) || familyOf(profile?.provider, m) || lineageOfModel(m);
  if (!family && /^(lead|brainstorm) - sonnet$/.test(profName)) return "sonnet";
  const workflow = MODEL_FAMILIES[family]?.workflow;
  const line = modelLineOf(family, m);
  const arm = workflow?.arms.find(([label, pattern]) => label === line || pattern.test(m || profName));
  return arm?.[0] ?? workflow?.defaultArm ?? (normalizeWfLabel(family) || "unknown");
}

const ARM_WF_FROM = Object.assign({ carbon: "carbon" },
  ...Object.values(MODEL_FAMILIES).map(f => f.workflow?.overrides));

/** The `wf` label for a spawn: the caller's label, else its VS_WF env, else the derived arm (refined by a `vs.arm` pick). */
export function resolveWfLabel({ labels, env, provider, model, profile } = {}) {
  const given = normalizeWfLabel(labels?.[WF_LABEL]) || normalizeWfLabel(env?.[WF_ENV]);
  if (given) return given;
  const derived = deriveWfArm({ provider, model, profile });
  const arm = normalizeWfLabel(labels?.["vs.arm"]);
  return arm && ARM_WF_FROM[arm] === derived ? arm : derived;
}
