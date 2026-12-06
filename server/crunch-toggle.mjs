// C2 (PLAN_CRUNCH_MODE) + L1 (PLAN_LANE_CRUNCH, idea-1339) + idea-1463 (Option C wake trim): live wake on effective
// Crunch flips per (Squad, lane). Rides the teams save handler (POST/PUT /__vibesquad/teams, /api/teams): diff
// effectiveCrunch(team, lane) before vs after save.
// - OFF->ON: idle Buddy/Lead get Crunch rules ("for this lane" when driven by lane.crunch, else "for this Squad") +
//   "Pick your lean and go" iff their lane has open work per laneOpenWork; otherwise skipped=no-open-work is logged.
//   Busy agents (BUSY) get a steer (steerOnly; fallback prompt on delivered:false only when the lane has open work).
// - ON->OFF: idle Buddy/Lead get no prompt (logged as skipped=idle; next turn picks up dropped rules via agent-duties).
//   Busy agents get a steer (steerOnly) with no fallback prompt on delivered:false.
// A Squad flip leaves lanes with an explicit crunch flag alone. Asleep Squads (asleepTeamIds) are skipped; unchanged
// lanes and other Squads get nothing. The hub Buddy (role=brainstorm in the Squad's hub lane, RiffBot) is skipped
// (skipped=hub-buddy). Never throws out of onTeamsSave. All I/O is injected for tests.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { effectiveCrunch, findCrunchLane, laneCrunchFlag } from "./crunch-pure.mjs";
import { BUSY, effectiveAgentRole, isLiveAgent, laneOpenWork } from "./idle-lane-kick.mjs";
import { asleepTeamIds, readTeamsConfig, isHubLane } from "./identity.mjs";
import { isForbiddenRealHome } from "./test-guard.mjs";
import { CRUNCH_MODE_RULES, LANE_CRUNCH_MODE_RULES } from "./hooks/agent-duties.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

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

/** Wake/steer live Buddies + Leads on an effective Crunch flip. All I/O injected (listAgents, send, log, asleepTeams, openWork) so tests use fakes. */
export function createCrunchToggle({
  rootDir = REPO_ROOT,
  baseHome,
  now = () => Date.now(),
  listAgents = async () => [],
  send = async () => {},
  asleepTeams = () => asleepTeamIds(readTeamsConfig(rootDir)),
  openWork = (teamId, laneId) => {
    const home = baseHome || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    if (isForbiddenRealHome(home)) return [];
    return laneOpenWork({ teamId, laneId, rootDir, baseHome: home, nowMs: now() });
  },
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
      const workByLane = new Map();
      const hasOpenWork = async (teamId, laneId) => {
        const key = `${teamId}\0${laneId}`.toLowerCase();
        if (workByLane.has(key)) return workByLane.get(key);
        const items = await openWork(teamId, laneId);
        const open = Array.isArray(items) && items.length > 0;
        workByLane.set(key, open);
        return open;
      };
      for (const ch of wakeTeams) {
        const teamObj = ch.next;
        const members = byTeam.get(ch.id) ?? [];
        for (const m of members) {
          const from = effectiveCrunch(ch.prev, m.laneId);
          const to = effectiveCrunch(teamObj, m.laneId);
          if (from === to) continue;
          const laneObj = findCrunchLane(teamObj, m.laneId);
          if (m.role === "brainstorm" && isHubLane(teamObj, laneObj ?? { id: m.laneId })) {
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
          const busy = BUSY.has(String(m.agent.status ?? "").toLowerCase());
          const canonicalLaneId = laneObj?.id ?? m.laneId;
          if (!to && !busy) {
            try {
              log({
                teamId: ch.teamId,
                laneId: m.laneId,
                text: `crunch-off team=${ch.teamId} lane=${m.laneId} agent=${m.agent.id} role=${m.role} skipped=idle`,
              });
            } catch (e) {
              console.warn(`[vibesquad] crunch-toggle: skip log for ${m.agent.id} failed: ${e?.message ?? e}`); // keep notifying the rest
            }
            continue;
          }
          const fromLane = laneCrunchFlag(teamObj, m.laneId) === true;
          const text = to ? (fromLane ? LANE_CRUNCH_ON_MESSAGE : CRUNCH_ON_MESSAGE) : CRUNCH_OFF_MESSAGE;
          try {
            if (!busy) {
              if (!(await hasOpenWork(ch.teamId, canonicalLaneId))) {
                log({
                  teamId: ch.teamId,
                  laneId: m.laneId,
                  text: `crunch-on team=${ch.teamId} lane=${m.laneId} agent=${m.agent.id} role=${m.role} skipped=no-open-work`,
                });
                continue;
              }
              await send(m.agent.id, text, {});
              log({
                teamId: ch.teamId,
                laneId: m.laneId,
                text: `crunch-on team=${ch.teamId} lane=${m.laneId} agent=${m.agent.id} role=${m.role}`,
              });
              continue;
            }
            let how = " steer";
            const res = await send(m.agent.id, text, { steerOnly: true });
            if (res?.delivered === false) {
              // The turn ended between listAgents and send, so the steer was dropped: only Crunch ON with open work wakes an idle agent.
              if (to && (await hasOpenWork(ch.teamId, canonicalLaneId))) {
                await send(m.agent.id, text, {});
                how = " fallback";
              } else {
                how = to ? " skipped=no-open-work" : " skipped=idle";
              }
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
