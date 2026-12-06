// O5: who may restart a lane's Buddy through `vs buddy restart` / the restart_buddy tool (docs/PLAN_OVERLORD_OPS_ROUTING.md).
// Shared by the tool layer and the /__vibesquad/brainstorm-restart route so a direct HTTP call carrying a callerId is re-checked.
// Grants (nothing else): (1) the owner (no callerId, handled by callers), (2) that lane's own live lead,
// (3) the Squad's hub lead (Overlord) for any lane in the SAME Squad, (4) idea-1592: the Squad's live hub Buddy (RiffBot) may START the
// first Buddy of a Buddy-less lane in the SAME Squad (opts.isFirstStart === true only); it may never restart or archive an existing Buddy.
// Identity is always the caller's runner record, never env or args.
import { effectiveAgentRole, findLaneInRegistry, findTeamInRegistry, isHubLane, isLiveAgent } from "./identity.mjs";

const clean = (v) => String(v ?? "").trim();

/**
 * Throws a 403-tagged Error unless `caller` (a runner record) may restart `target`'s Buddy. Returns the grant that applied.
 * opts.isFirstStart: the caller asks to START a lane's first Buddy (no existing Buddy is touched). Only then may a live hub Buddy pass
 * ("hub-buddy-start"); the default (false) keeps every restart strictly lead-only. Callers must set it only for a start-brainstorm request.
 */
export function assertBuddyRestartAllowed(caller, target, teams, opts = {}) {
  const forbid = (why) => Object.assign(new Error(`buddy restart: forbidden: ${why}`), { status: 403 });
  if (!caller) throw forbid("caller not found");
  if (!isLiveAgent(caller)) throw forbid("only a live lead (or the owner) may restart a Buddy");
  const role = effectiveAgentRole(caller);
  const hubBuddyStart = opts?.isFirstStart === true && role === "brainstorm";
  if (role !== "lead" && !hubBuddyStart) throw forbid("only a live lead (or the owner) may restart a Buddy");
  const callerTeam = findTeamInRegistry(clean(caller.labels?.team), teams);
  // Pass the team so a shared @<code> handle resolves inside the caller's own Squad first.
  const callerLane = findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams, callerTeam?.id);
  if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) throw forbid("caller team/lane is not in the team registry");
  const targetTeam = findTeamInRegistry(clean(target?.labels?.team), teams);
  const targetLane = findLaneInRegistry(clean(target?.labels?.lane || target?.labels?.lead), teams, targetTeam?.id);
  if (!targetLane || !targetTeam || targetLane.team.id !== targetTeam.id) throw forbid("target Buddy team/lane is not in the team registry");
  if (targetTeam.id !== callerTeam.id) throw forbid("target lane is in another Squad");
  if (hubBuddyStart) {
    if (isHubLane(callerTeam, callerLane.lane)) return "hub-buddy-start";
    throw forbid("only the Squad's hub Buddy may start a lane's first Buddy (a lane Buddy may not)");
  }
  if (targetLane.lane.id === callerLane.lane.id) return "lane-lead";
  if (isHubLane(callerTeam, callerLane.lane)) return "overlord";
  throw forbid("a lead may only restart its own lane's Buddy (the Squad's Overlord may restart any lane in its Squad)");
}
