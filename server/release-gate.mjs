// R10 gate (model-agnostic-ops B4): shared by server/release.mjs, scripts/sign-windows.mjs and runner/rule-gates.mjs. No imports: the release
// script's test fixtures copy server/ alone.
/** The lane whose agents may run release / publish / signing scripts (R10: the Release Desk does it, nobody else). */
export const RELEASE_LANE = 'release-desk';

/**
 * R10: refused for any VibeSquad agent (VS_AGENT_ID is set by the runner for every provider) outside the Release Desk lane.
 * The owner's own shell carries no VS_AGENT_ID and passes. Called at the top of server/release.mjs and scripts/sign-windows.mjs.
 */
export function releaseRefusal(env = process.env, script = 'this script') {
  if (!env?.VS_AGENT_ID) return null;
  if (String(env.VS_LANE ?? '').trim().toLowerCase() === RELEASE_LANE) return null;
  return `vs rule-gate R10: refused: ${script} is a release/publish/signing script, and only the Release Desk (lane ${RELEASE_LANE}) or the owner runs it. ` +
    'Send `vs log handoff "release <project> <stable|beta> <commit|branch>" -> Release Desk` plus a message to the Release Desk Buddy (`vs who brainstorm --lane release-desk`) with the change list and credits.';
}
