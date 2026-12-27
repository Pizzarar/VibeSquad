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

/** The runner spawn body for a team spawn (spawnTeamAgent in src/paseo.ts). Pure: test/spawn-route-hook.test.mjs feeds the
 * real Lead successor request to the spawn hook through it (idea-3109 r17 H4). */
export function runnerSpawnRequest(req: {
  provider: string; model?: string; cwd?: string; title?: string; modeId?: string; thinkingOptionId?: string | null;
  systemPrompt?: string; prompt?: string; labels?: Record<string, string>;
}) {
  return {
    config: {
      provider: req.provider,
      model: req.model,
      cwd: req.cwd,
      title: req.title,
      modeId: req.modeId,
      ...(req.thinkingOptionId ? { thinkingOptionId: req.thinkingOptionId } : {}),
      ...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
    },
    initialPrompt: req.prompt || undefined,
    ...(req.prompt ? { owner: true } : {}),
    labels: req.labels,
    env: spawnEnvFor(req.labels), // role/profile/stakes/route-override twins: the spawn hook may see only {config, env}
  };
}
