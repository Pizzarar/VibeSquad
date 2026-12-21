// Single reader of the VS_TRY_COMPOSE flag (docs/PLAN_TRY_FIRST_1221.md, A1). Default OFF: only "1"/"true"/"on"/"yes" enable it.
// Every compose entry point (try-compose.mjs, later A4's API/CLI) must go through this helper, never read the env directly.
export function tryComposeEnabled(env = process.env) {
  return /^(1|true|on|yes)$/i.test(String(env?.VS_TRY_COMPOSE ?? "").trim());
}
