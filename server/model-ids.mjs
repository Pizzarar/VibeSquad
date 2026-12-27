// The Gemini model ids routing and pickers use (N1, 2026-11-21): ONE place to change when Google ships the next one.
// For temporary model pins, put workaround metadata on the registry row. A `// workaround:` comment
// here must start with its registry key or sit immediately above the corresponding constant.
//
// `agy models` ids carry the effort as a suffix (gemini-4-neon-{low,medium,high,xhigh}); profiles + ladders name the bare
// family id and pass the effort as thinkingOptionId, and runner/adapters/acp.mjs pickModel() picks the advertised variant.
// R1 (docs/PLAN_MODEL_REGISTRY_1212.md): every model id below is READ from the model rows in provider-registry.mjs (a leaf with no
// imports, so still cycle-free); change a model there. Exported names and values are unchanged.
import { AGY_CLAUDE_FAMILY as _AGY_FAMILY, OPENCODE_GO_POOL as _GO_POOL, OPENCODE_GO_PREFIX as _GO_PREFIX, OPENCODE_LLAMA_POOL as _LLAMA_POOL, OPENCODE_QWEN_POOL as _QWEN_POOL, modelIdByKey, modelRowByKey, modelRowOf, modelRows, modeRow, normalizeProviderFamily, registryRow, ROUTE_POOLS } from "./provider-registry.mjs";

/** Top/mid-tier Gemini (leads, Buddies, reviewers, implementers, Tier A). Was gemini-4-argon until N1. */
export const GEMINI_TOP_MODEL = modelIdByKey("GEMINI_TOP_MODEL");
/**
 * X2 (@per PLAN_PER_CRUNCH_1127, idea-1118): Gemini Carbon, the third Implement arm (exp6-arm.mjs ARMS.carbon). Not a ladder
 * rung: only a stakes=normal `Implement` pick of the carbon arm runs it. `agy models` (11-27) advertises
 * gemini-4-carbon-{low,medium,high} (no xhigh); acp pickModel maps the bare id to the -medium variant.
 */
export const GEMINI_CARBON_MODEL = modelIdByKey("GEMINI_CARBON_MODEL");
/**
 * Cheap-tier Gemini (scouts, pre-check, mechanical, digest). agy stopped listing gemini-3.8-flash (MODEL_CENSUS_1212).
 * Use the exact Helium medium variant. Hydrogen and Neon remain catalog fallbacks.
 */
export const GEMINI_CHEAP_MODEL = modelIdByKey("GEMINI_CHEAP_MODEL");
export const GEMINI_PRECHECK_MODEL = modelIdByKey("GEMINI_PRECHECK_MODEL");
/** Top/mid-tier DeepSeek on opencode (Work Order - DSP, Senior Reasoning - DSP). */
export const DEEPSEEK_TOP_MODEL = modelIdByKey("DEEPSEEK_TOP_MODEL");
/** Cheap-tier DeepSeek on opencode (mechanical stakes, cheap rung; Mechanical/Audit - DSF). R7 2026-11-25. */
export const DEEPSEEK_CHEAP_MODEL = modelIdByKey("DEEPSEEK_CHEAP_MODEL");

/** Replacements for stored model IDs. A model-only migration must stay on the profile's provider. */
export const RETIRED_MODEL_IDS = Object.freeze(
  Object.fromEntries(modelRows().flatMap((row) => {
    // A stored replacement can have a different routing role from the retired model.
    const target = row.storedReplacement ?? row.replacedBy;
    if (row.status !== "off" || !target || row.alsoIds) return [];
    const replacement = modelRowOf(target) ?? modelRowByKey(target);
    if (replacement.provider !== row.provider) return [];
    return [[row.id, replacement.routeId ?? replacement.id]];
  })),
);

/** agy dropped gemini-3.8-flash (MODEL_CENSUS_1212): exact stored ids (bare or with an effort suffix) that migrate to the cheap-tier constant. */
export const RETIRED_FLASH_MODEL_IDS = Object.freeze(
  modelRows().filter((r) => r.status === "off" && r.replacedBy === "GEMINI_CHEAP_MODEL").flatMap((r) => [r.id, ...(r.alsoIds ?? [])]),
);

/**
 * Replace a retired model id, preserving a provider qualifier and effort suffix. The migration is idempotent.
 */
export function migrateModelId(model) {
  if (typeof model !== "string") return model;
  // exact-id match (optionally "provider/"-prefixed), not the generic suffix regex: "gemini-3.8-flash-low" must not become "<cheap>-low"
  const bare = model.trim().toLowerCase().replace(/^[^/]+\//, "");
  if (RETIRED_FLASH_MODEL_IDS.includes(bare)) return model.trim().toLowerCase().includes("/") ? `${model.trim().split("/")[0]}/${GEMINI_CHEAP_MODEL}` : GEMINI_CHEAP_MODEL;
  const m = /^((?:[^/]+\/)?)(.+?)(-(?:minimal|low|medium|high|xhigh|max))?$/i.exec(model.trim());
  if (!m) return model;
  const [, prefix, base, suffix = ""] = m;
  // A registered namespaced model has its own replacement rules, even when it is watch-only.
  const qualified = prefix && registryRow(`${prefix}${base}`);
  if (qualified) {
    const next = RETIRED_MODEL_IDS[qualified.id];
    return next ? `${next}${suffix}` : model;
  }
  const next = RETIRED_MODEL_IDS[base.toLowerCase()];
  return next ? `${prefix}${next}${suffix}` : model;
}

/** Migrate a retired request only when its active replacement runs on the same provider. */
export function migrateProviderModelId(provider, model) {
  const family = normalizeProviderFamily(provider);
  const runner = ROUTE_POOLS[family]?.runner ?? family;
  const row = modeRow(model);
  if (row?.status !== "off" || row.provider !== runner) return model;
  const migrated = migrateModelId(model);
  const replacement = modeRow(migrated);
  if (replacement?.status !== "active" || replacement.provider !== runner) return model;
  // A routing qualifier is not part of the advertised ID. Keep native namespaces (e.g. OpenCode).
  const slash = migrated.indexOf("/");
  return slash > 0 && normalizeProviderFamily(migrated.slice(0, slash)) === runner &&
    !modelRowOf(migrated) ? migrated.slice(slash + 1) : migrated;
}

// R10 (@per, 2026-11-25): Claude served through the Antigravity CLI (agy) is its own quota family, "agy-claude". The
// runner provider stays antigravity-cli; the model id names the effort as a suffix (agy has no bare claude ids, no
// Haiku, no xhigh/max — R9 spike). The family has its own cap key and pool rows (antigravity-cli/claude-gpt).
/** Routing family id for Claude on agy. Never "claude" (direct) and never "antigravity-cli" (Gemini). */
export const AGY_CLAUDE_FAMILY = _AGY_FAMILY;
/** Top-rung Claude on agy (exact advertised id; effort is the suffix). */
export const AGY_CLAUDE_TOP_MODEL = modelIdByKey("AGY_CLAUDE_TOP_MODEL");
/** Mid-rung Claude on agy (exact advertised id; effort is the suffix). */
export const AGY_CLAUDE_MID_MODEL = modelIdByKey("AGY_CLAUDE_MID_MODEL");
/** A suffixed agy Claude id ("claude-sonnet-5-5-medium"). Direct-claude ids never carry an effort suffix. */
export { AGY_CLAUDE_SUFFIXED_RE } from "./provider-registry.mjs";

/** True for a Claude id agy can serve (opus/sonnet; agy has no Haiku). Pair it with the provider before deciding a family. */
export function isAgyClaudeModel(model) {
  return typeof model === "string" && /^claude-(?:opus|sonnet)-/i.test(model.trim());
}

// B6 (docs/PLAN_MODEL_AGNOSTIC_1211.md): Qwen + Llama run on the opencode runner, hosted (mid rung, the existing opencode
// account) or on a local OpenAI-compatible server (cheap rung, Ollama: no spend). Ids are opencode "provider/model" ids,
// unverified live (Open item: no live spend until the owner answers; set the real ids from `opencode models` then).
/** Route pool (registry ROUTE_POOLS) for Qwen on opencode: its own ladder slots and cap key. */
export const OPENCODE_QWEN_POOL = _QWEN_POOL;
/** Route pool (registry ROUTE_POOLS) for Llama on opencode. */
export const OPENCODE_LLAMA_POOL = _LLAMA_POOL;
/** Route pool (registry ROUTE_POOLS) for the OpenCode Go subscription: models named `opencode-go/<model>`; its own cap key. */
export const OPENCODE_GO_POOL = _GO_POOL;
/** The model-id prefix that routes a run to the Go pool. */
export const OPENCODE_GO_PREFIX = _GO_PREFIX;
/** Mid-rung hosted Qwen on opencode. */
export const QWEN_MID_MODEL = modelIdByKey("QWEN_MID_MODEL");
/** Cheap-rung local Qwen (Ollama through opencode's OpenAI-compatible provider). */
export const QWEN_LOCAL_MODEL = modelIdByKey("QWEN_LOCAL_MODEL");
/** Mid-rung hosted Llama on opencode. */
export const LLAMA_MID_MODEL = modelIdByKey("LLAMA_MID_MODEL");
/** Cheap-rung local Llama (Ollama). */
export const LLAMA_LOCAL_MODEL = modelIdByKey("LLAMA_LOCAL_MODEL");
