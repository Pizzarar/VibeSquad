// @ts-expect-error The shared JS module has no declarations.
import { PROVIDERS, providerOfRouteName } from "../server/provider-registry.mjs";

/** The plugin's before("agent.create") sees only { config, env }, never labels: carry role and profile in env. */
export function spawnEnvFor(
  labels: Record<string, string> | undefined,
  provider?: string,
): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  const role = (labels?.role ?? "").trim();
  if (role === "lead" || role === "brainstorm" || role === "worker") env.VS_ROLE = role;
  const profile = (labels?.profile ?? "").trim();
  if (profile) env.VS_PROFILE = profile;
  // R1 fix r2b: the env twins of labels.stakes / labels["vs.route-override"] (server/route-override.mjs ROUTE_OVERRIDE_ENV); the hook reads the label first, then these.
  const stakes = (labels?.stakes ?? "").trim();
  if (stakes) env.VS_STAKES = stakes;
  const override = (labels?.["vs.route-override"] ?? "").trim();
  if (override) env.VS_ROUTE_OVERRIDE = override;
  if (labels?.["vs.profile-derived"]) env.VS_PROFILE_DERIVED = labels["vs.profile-derived"];
  if (labels?.["vs.override-reason"]) env.VS_OVERRIDE_REASON = labels["vs.override-reason"];
  if (labels?.["vs.override-auth-ref"]) env.VS_OVERRIDE_AUTH_REF = labels["vs.override-auth-ref"];
  const rawProvider = (provider ?? labels?.provider ?? "").trim().toLowerCase();
  const providerId = providerOfRouteName(rawProvider.split("/")[0]);
  if (PROVIDERS[providerId]?.commandHook === "drain") {
    env.CLAUDE_CODE_ENTRYPOINT = "Paseo";
  }
  return Object.keys(env).length ? env : undefined;
}
