// One lane at a time. The local runner roster includes archived askers.
import { parseArgs } from "node:util";
import { listRunnerAgentsSync } from "../server/backend/index.mjs";
import { loadTeamsRegistry, resolveLaneQuery } from "../server/identity.mjs";
import { quoteLine, sweepRetiredDecisions } from "../server/decisions.mjs";

const { values: { team, lane, apply } } = parseArgs({
  options: { team: { type: "string" }, lane: { type: "string" }, apply: { type: "boolean", default: false } },
});
const teams = loadTeamsRegistry(undefined, { rewriteBom: false });
const match = team && lane && resolveLaneQuery(lane, teams, team);
if (!match || match.ambiguous || match.stale || match.team.id !== team) {
  throw new Error("Specify an active lane: node scripts/sweep-retired-decisions.mjs --team <squad-id> --lane @<code> [--apply]");
}
const { to, items } = await sweepRetiredDecisions({
  teamId: team, laneId: match.lane.id, teams, agents: listRunnerAgentsSync(), apply,
});
console.log(`${apply ? "Applied" : "Dry run"} · ${team}/${match.lane.id} · ${items.length} cards → ${to}`);
for (const item of items) console.log(`${item.id} from ${item.askerId} ${quoteLine(item.ask)}`);
