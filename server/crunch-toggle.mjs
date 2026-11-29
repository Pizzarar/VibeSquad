// C2 (PLAN_CRUNCH_MODE) + L1 (PLAN_LANE_CRUNCH, idea-1339): live wake on effective Crunch flips per (Squad, lane).
// Rides the teams save handler (POST/PUT /__vibesquad/teams): diff effectiveCrunch(team, lane) before vs after save.
// OFF->ON: live Buddy and Lead of changed lanes get Crunch rules ("for this lane" when driven by lane.crunch, else
// "for this Squad") + "Pick your lean and go". ON->OFF: "Crunch mode is OFF: back to asking before scope calls.".
// A Squad flip leaves lanes with an explicit crunch flag alone. Idle agents get a normal prompt; busy agents (BUSY)
// get a steer (steerOnly, fallback on delivered:false). Asleep Squads (asleepTeamIds) are skipped; unchanged lanes
// and other Squads get nothing. The hub Buddy (role=brainstorm in the Squad's hub lane, RiffBot) is skipped: it keeps
// crunch rules via rolePack and a flip must not wake it (PLAN_INBOX_1126O O1); one skipped=hub-buddy metric line is
// logged instead. Never throws out of onTeamsSave. All I/O is injected for tests.

import { appendVsLogEntry } from "./brainstorm.mjs";
import { effectiveCrunch, findCrunchLane, laneCrunchFlag } from "./crunch-pure.mjs";
import { BUSY, effectiveAgentRole, isLiveAgent } from "./idle-lane-kick.mjs";
import { asleepTeamIds, readTeamsConfig, isHubLane } from "./identity.mjs";
import { CRUNCH_MODE_RULES, LANE_CRUNCH_MODE_RULES } from "./hooks/agent-duties.ts";

export const CRUNCH_ON_MESSAGE = `${CRUNCH_MODE_RULES}\n\nPick your lean and go`;
export const LANE_CRUNCH_ON_MESSAGE = `${LANE_CRUNCH_MODE_RULES}\n\nPick your lean and go`;
export const CRUNCH_OFF_MESSAGE = "Crunch mode is OFF: back to asking before scope calls.";

/** Squads whose vibeMode flipped between two teams arrays -> [{ teamId, from, to }]. Unchanged/absent Squads yield nothing. */
export function vibeModeChanges(prevTeams = [], nextTeams = []) {
  const prev = new Map();
  for (const t of Array.isArray(prevTeams) ? prevTeams : []) {
    if (t && typeof t.id === "string") prev.set(String(t.id).toLowerCase(), t.vibeMode === true);
  }
  const out = [];
  for (const t of Array.isArray(nextTeams) ? nextTeams : []) {
    if (!t || typeof t.id !== "string") continue;
    const id = String(t.id).toLowerCase();
    const to = t.vibeMode === true;
    const from = prev.get(id) ?? false;
    if (from !== to) out.push({ teamId: t.id, from, to });
  }
  return out;
}

/** Declared lanes whose effectiveCrunch flipped -> [{ teamId, laneId, from, to, fromLane }]. */
export function laneCrunchChanges(prevTeams = [], nextTeams = []) {
  const prevMap = new Map();
  for (const t of Array.isArray(prevTeams) ? prevTeams : []) {
    if (t && typeof t.id === "string") prevMap.set(String(t.id).toLowerCase(), t);
  }
  const out = [];
  for (const next of Array.isArray(nextTeams) ? nextTeams : []) {
    if (!next || typeof next.id !== "string") continue;
    const prev = prevMap.get(String(next.id).toLowerCase());
    const lanesByKey = new Map();
    for (const l of Array.isArray(prev?.lanes) ? prev.lanes : []) {
      if (l && typeof l.id === "string" && l.id.trim()) lanesByKey.set(l.id.trim().toLowerCase(), l.id.trim());
    }
    for (const l of Array.isArray(next.lanes) ? next.lanes : []) {
      if (l && typeof l.id === "string" && l.id.trim()) lanesByKey.set(l.id.trim().toLowerCase(), l.id.trim());
    }
    for (const laneId of lanesByKey.values()) {
      const from = effectiveCrunch(prev, laneId);
      const to = effectiveCrunch(next, laneId);
      if (from !== to) {
        out.push({ teamId: next.id, laneId, from, to, fromLane: laneCrunchFlag(next, laneId) === true });
      }
    }
  }
  return out;
}

/** Wake/steer live Buddies + Leads on an effective Crunch flip. All I/O injected (listAgents, send, log, asleepTeams) so tests use fakes. */
export function createCrunchToggle({
  rootDir,
  listAgents = async () => [],
  send = async () => {},
  asleepTeams = () => asleepTeamIds(readTeamsConfig(rootDir)),
  log = ({ teamId, laneId, text }) => appendVsLogEntry({ teamId, laneId, agent: "vibesquad-server", type: "metric", text }),
} = {}) {
  async function onTeamsSave(prevTeams, nextTeams) {
    try {
      const prevById = new Map();
      for (const t of Array.isArray(prevTeams) ? prevTeams : []) {
        if (t && typeof t.id === "string") prevById.set(String(t.id).toLowerCase(), t);
      }
      const changedTeams = [];
      for (const next of Array.isArray(nextTeams) ? nextTeams : []) {
        if (!next || typeof next.id !== "string") continue;
        const id = String(next.id).toLowerCase();
        const prev = prevById.get(id);
        const squadFlipped = (prev?.vibeMode === true) !== (next.vibeMode === true);
        const laneFlipped = laneCrunchChanges(prev ? [prev] : [], [next]).length > 0;
        if (squadFlipped || laneFlipped) changedTeams.push({ id, teamId: next.id, prev, next });
      }
      if (!changedTeams.length) return;
      const asleep = asleepTeams() ?? new Set();
      const wakeTeams = changedTeams.filter((c) => !asleep.has(c.id));
      if (!wakeTeams.length) return;
      const roster = ((await listAgents()) ?? []).filter((a) => a && isLiveAgent(a));
      const byTeam = new Map(); // lowercased team id -> [{ agent, role, laneId }]
      for (const a of roster) {
        const role = effectiveAgentRole(a);
        if (role !== "lead" && role !== "brainstorm") continue; // workers get nothing
        const team = String(a?.labels?.team ?? "").trim().toLowerCase();
        if (!team) continue;
        if (!byTeam.has(team)) byTeam.set(team, []);
        byTeam.get(team).push({ agent: a, role, laneId: String(a?.labels?.lane ?? "").trim() });
      }
      for (const ch of wakeTeams) {
        const teamObj = ch.next;
        const members = byTeam.get(ch.id) ?? [];
        for (const m of members) {
          const from = effectiveCrunch(ch.prev, m.laneId);
          const to = effectiveCrunch(teamObj, m.laneId);
          if (from === to) continue;
          if (m.role === "brainstorm") {
            const laneObj = findCrunchLane(teamObj, m.laneId) ?? { id: m.laneId };
            if (isHubLane(teamObj, laneObj)) {
              try {
                log({
                  teamId: ch.teamId,
                  laneId: m.laneId,
                  text: `crunch-${to ? "on" : "off"} team=${ch.teamId} lane=${m.laneId} agent=${m.agent.id} role=brainstorm skipped=hub-buddy`,
                });
              } catch (e) {
                console.warn(`[vibesquad] crunch-toggle: skip log for ${m.agent.id} failed: ${e?.message ?? e}`); // keep notifying the rest
              }
              continue;
            }
          }
          const busy = BUSY.has(String(m.agent.status ?? "").toLowerCase());
          const fromLane = laneCrunchFlag(teamObj, m.laneId) === true;
          const text = to ? (fromLane ? LANE_CRUNCH_ON_MESSAGE : CRUNCH_ON_MESSAGE) : CRUNCH_OFF_MESSAGE;
          try {
            let how = busy ? " steer" : "";
            const res = await send(m.agent.id, text, busy ? { steerOnly: true } : {});
            if (busy && res?.delivered === false) {
              // The turn ended between listAgents and send, so the steer was dropped: the agent is idle now, give it a normal prompt.
              await send(m.agent.id, text, {});
              how = " fallback";
            }
            log({
              teamId: ch.teamId,
              laneId: m.laneId,
              text: `crunch-${to ? "on" : "off"} team=${ch.teamId} lane=${m.laneId} agent=${m.agent.id} role=${m.role}${how}`,
            });
          } catch (e) {
            console.warn(`[vibesquad] crunch-toggle: send to ${m.agent.id} failed: ${e?.message ?? e}`); // keep notifying the rest
          }
        }
      }
    } catch (e) {
      console.warn(`[vibesquad] crunch-toggle: ${e?.message ?? e}`);
    }
  }
  return { onTeamsSave };
}
