// H1 (PLAN_PER_ROLES_LADDER_1125 R1 fix, idea-974): the label that carries a caller's own provider/model on a role-name
// spawn from spawn_worker (server/mcp/tools.mjs) to the spawn hook (server/hooks/agent-duties.ts). Kept light: tools.mjs
// loads it eagerly and must stay instant on `initialize` / `tools/list`. Routing itself: spawn-route.mjs roleSpawnProfile.
import { routeProviderFamily } from "./stakes-ladder.mjs";
import { lineageOfModel, PROVIDERS, ROUTE_POOLS } from "./provider-registry.mjs";
import { AGY_CLAUDE_FAMILY, isAgyClaudeModel } from "./model-ids.mjs";

/**
 * Label spawn_worker stamps on a role-name spawn whose caller passed its own provider and/or model (H1, idea-974):
 * `provider=<p> model=<m>` (either part optional). The spawn hook routes the role with those values as `explicit`
 * instead of throwing them away. spawn_worker strips a caller-supplied one and writes its own; the app's New Agent
 * create path sets it (with the env twin below) for a role spawn with a picked provider/model. Dropped on an upstream
 * respawn (agent-duties.ts RESPAWN_DROPPED_LABELS): that one moves to the alternate provider on purpose.
 */
export const ROUTE_OVERRIDE_LABEL = "vs.route-override";

/**
 * Env twin of ROUTE_OVERRIDE_LABEL (same value). Paseo hands before("agent.create") only {config, env}, never the
 * spawn's labels (src/spawn-env.ts), so every spawn path that sets the label sets this too, as VS_PROFILE / VS_STAKES
 * carry profile + stakes. The hook reads the label first, then this.
 */
export const ROUTE_OVERRIDE_ENV = "VS_ROUTE_OVERRIDE";

/**
 * idea-1414: marks a legacy review profile spawn (`Review - Sonnet`, `Review - Gemini`, `UX Reviewer - Opus`) where the
 * caller explicitly pinned `provider` and/or `model` (legacy names never carry ROUTE_OVERRIDE_LABEL). Stripped if forged.
 */
export const PROVIDER_PIN_LABEL = "vs.provider-pin";
export const PROVIDER_PIN_ENV = "VS_PROVIDER_PIN";

/**
 * Compare the model's lineage with the provider or pool's registry family.
 * Unknown model ids and OpenCode's vendor/model ids are allowed.
 */
export function isForeignModel(provider, model) {
  const m = String(model ?? "").trim();
  const prov = routeProviderFamily(provider);
  const lineage = lineageOfModel(m);
  const family = PROVIDERS[prov]?.family || ROUTE_POOLS[prov]?.family;
  if (!lineage || !family) return false;
  // R10: Antigravity serves Claude Opus and Sonnet through its Claude pool.
  if (prov === AGY_CLAUDE_FAMILY) return !isAgyClaudeModel(m);
  if (prov === ROUTE_POOLS[AGY_CLAUDE_FAMILY].runner && isAgyClaudeModel(m)) return false;
  if (PROVIDERS[prov]?.vendorModelIds && m.includes("/")) return false;
  return lineage !== family;
}

/** `{provider, model}` -> the ROUTE_OVERRIDE_LABEL value ("" when neither is given). Values never hold spaces. */
export function routeOverrideLabel({ provider, model } = {}) {
  const p = String(provider ?? "").trim();
  const m = String(model ?? "").trim();
  return [p && !/\s/.test(p) ? `provider=${p}` : "", m && !/\s/.test(m) ? `model=${m}` : ""].filter(Boolean).join(" ");
}

/** ROUTE_OVERRIDE_LABEL value -> `{provider, model}` (blank parts ""), or null when it names neither. */
export function parseRouteOverride(raw) {
  const out = { provider: "", model: "" };
  for (const part of String(raw ?? "").trim().split(/\s+/)) {
    const m = /^(provider|model)=(\S+)$/.exec(part);
    if (m) out[m[1]] = m[2];
  }
  return out.provider || out.model ? out : null;
}
