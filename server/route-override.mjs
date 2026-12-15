// H1 (PLAN_PER_ROLES_LADDER_1125 R1 fix, idea-974): the label that carries a caller's own provider/model on a role-name
// spawn from spawn_worker (server/mcp/tools.mjs) to the spawn hook (server/hooks/agent-duties.ts). Kept light: tools.mjs
// loads it eagerly and must stay instant on `initialize` / `tools/list`. Routing itself: spawn-route.mjs roleSpawnProfile.
import { routeProviderFamily } from "./stakes-ladder.mjs";
import { lineageOfModel, PROVIDERS, ROUTE_POOLS } from "./provider-registry.mjs";
import { AGY_CLAUDE_FAMILY, isAgyClaudeModel } from "./model-ids.mjs";

/**
 * Label spawn_worker stamps on a role-name spawn whose caller passed its own provider and/or model (H1, idea-974):
 * `provider=<p> model=<m>` (either part optional). The spawn hook routes the role with those values as `explicit`
 * instead of throwing them away. spawn_worker writes its own for direct pins and forwards label-only Review attempts for authorization; the app's New Agent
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
 * caller explicitly pinned `provider` and/or `model`. Label-only Review attempts also require authorization.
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

export const OVERRIDE_REASON = "vs.override-reason";
export const OVERRIDE_AUTH_REF = "vs.override-auth-ref";
export const REVIEW_OVERRIDE_UNAUTHORIZED = "REVIEW_OVERRIDE_UNAUTHORIZED";

const field = value => typeof value === "string" ? value.trim() : "";

// Identity is supplied out of band by the runner backend. Neither parent labels,
// role claims nor the presence/absence of credentials in a spawn body confer authority.
export async function reviewOverrideGrant({ caller, team, reason, ref, authorizeDecision }) {
  const why = field(reason);
  const reference = field(ref);
  const owner = caller?.kind === "owner";
  const sameTeam = caller?.kind === "agent" && caller.id && team && caller.team === team;
  const id = owner ? "owner" : caller?.id || "unknown";
  let auth = "";
  if (owner) auth = "owner";
  else if (sameTeam && caller.role === "lead" && caller.overlord === true) auth = "overlord";
  else if (sameTeam && reference && why && await authorizeDecision?.(reference, id)) auth = "decision";
  const cause = !why ? "missing-reason" : auth ? "" : reference ? "invalid-decision" : "missing-auth";
  return { caller: id, reason: why, auth, ref: auth === "decision" ? reference : "", cause };
}

export function reviewOverrideMetric(grant, provider, model) {
  const { caller, reason, auth, ref, cause } = grant;
  const outcome = cause ? "refused" : "authorized";
  // Keep scorecard tokens unambiguous even when a free-form reason quotes another metric.
  const value = v => JSON.stringify(String(v || "-")).replaceAll("=", "\\u003d");
  return [
    `review-override-${outcome} review-override=${outcome} caller=${caller}`,
    cause ? `cause=${cause}` : `auth=${auth}${ref ? " ref=" + ref : ""}`,
    `provider=${value(provider)} model=${value(model)} reason=${value(reason)}`,
  ].join(" ");
}

export function reviewOverrideRefusal(cause) {
  return Object.assign(new Error(
    `${REVIEW_OVERRIDE_UNAUTHORIZED} (${cause}): omit Review pins or supply overrideReason and owner/Overlord authorization or overrideAuthRef (ISO timestamp of a Squad owner/Overlord decision within 15 minutes: review-override-auth caller=<agent-id> lane=<lane-id>).`,
  ), { code: REVIEW_OVERRIDE_UNAUTHORIZED, status: 403, spawnRefused: true });
}
