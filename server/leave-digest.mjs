import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { capLabel, projectBudget, studioBudgetLabel, trackedCap } from "./desk-budget.mjs";
import { briefRootFor } from "./brief-path.mjs";
import { isLiveAgent, normalizeRoleLabel, resolveAgentIdentity } from "./identity.mjs";
import { linesFromEnd } from "./log-tail.mjs";
import { PLAN_PATH_RE, planPathInText } from "./plan-log.mjs";
import { proposalBuildAuthState, proposalHasAuthorizedPromise, readLaneProposals } from "./proposals.mjs";
import * as allocator from "./studio-allocator.mjs";
import { quietHoursActive, quietHoursSwitchedOff, readQuietHoursConfig } from "./quiet-hours.mjs";
import { readSchedulerState, same } from "./studio-scheduler.mjs";
import { directionOf, readTeamsConfig, vibesquadHome } from "./teams-file.mjs";

const slug = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const clean = value => value.replace(/\*\*|~~|\x60/g, "").trim();
const lower = value => String(value ?? "").toLowerCase();
const finished = value => /^(?:✅|✓|✔|\[x\]|(?:done|complete[d]?|pass(?:ed)?|merged)\b)/i.test(clean(value));
const gateNames = [
  [/\b(?:UX|manual UX)\b/i, "UX"],
  [/\b(?:owner decision|owner approval|needs.you)\b/i, "Owner decision"],
  [/\b(?:suite|tests?)\b/i, "Suite"],
  [/\breview\b/i, "Review"],
];

async function readMarkdown(root, path) {
  try {
    const realRoot = await realpath(root);
    const file = await realpath(join(realRoot, path));
    const inside = relative(realRoot, file);
    if (isAbsolute(inside) || inside === ".." || inside.startsWith(".." + sep)) return "";
    const info = await stat(file);
    if (info.isFile() && info.size <= 512 * 1024) return await readFile(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  }
  return "";
}

function readBlocks(markdown) {
  const blockGates = new Map();
  let sectionBlock;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.match(/^#{2,6}\s+([\w.-]+)(?=[:\s]|$)/);
    if (heading) sectionBlock = lower(heading[1]);
    const gate = line.match(/^\s*[-*]\s+(?:next gate|gate)\s*[:·]\s*(.+)/i);
    if (sectionBlock && gate && !blockGates.has(sectionBlock)) blockGates.set(sectionBlock, clean(gate[1]));
  }
  let columns = [];
  const blocks = [];
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) {
      columns = [];
      continue;
    }
    const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim());
    const header = cells.map(cell => lower(clean(cell)));
    if (header.includes("block")) {
      columns = header;
      continue;
    }
    if (!columns.length || cells.every(cell => /^:?-+:?$/.test(cell))) continue;
    const block = clean(cells[columns.indexOf("block")] ?? "");
    const id = block.replace(/^(?:\[[ x]\]|[✅✓✔])\s*/i, "").match(/^[\w.-]+/)?.[0];
    if (!id) continue;
    const status = cells[columns.findIndex(column => column === "status" || column === "state")] ?? "";
    const gateIndex = columns.findIndex(column => /^(?:next |stop(?:ping)? )?gate$/.test(column));
    const checkIndex = columns.findIndex(column => /^done[- ]checks?$/.test(column));
    const gateText = clean(cells[gateIndex] ?? "") || blockGates.get(lower(id)) || clean(cells[checkIndex] ?? "");
    const matches = gateNames.map(([pattern, label]) => ({ at: gateText.search(pattern), label }))
      .filter(match => match.at >= 0).sort((a, b) => a.at - b.at);
    blocks.push({
      id, title: block, done: finished(status) || finished(block),
      nextGate: matches[0]?.label ?? (gateIndex >= 0 ? gateText || null : null),
    });
  }
  return blocks;
}

async function planLog(file) {
  const lanes = new Map();
  let count = 0;
  try {
    for await (const line of linesFromEnd(file)) {
      if (++count > 20_000) break;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || !["handoff", "done"].includes(entry.type)) continue;
      const path = entry.plan || planPathInText(entry.text);
      if (!PLAN_PATH_RE.test(path)) continue;
      const lane = lower(entry.lane);
      if (!lanes.has(lane)) lanes.set(lane, []);
      lanes.get(lane).push({ ...entry, path });
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return lanes;
}

async function activePlans(root, leadRoots, lane, entries) {
  const brief = await readMarkdown(root, "docs/brainstorm/" + lane + ".md");
  const inFlight = brief.match(/^#{2,6}\s+In flight[^\n]*\n([\s\S]*?)(?=^#{2,6}\s|(?![\s\S]))/im)?.[1] ?? "";
  const notes = inFlight.split(/\r?\n/);
  const paths = new Set([...entries.filter(entry => entry.type === "handoff").map(entry => entry.path),
    ...notes.filter(note => !/\b(?:parked|superseded|plan complete)\b/i.test(note))
      .flatMap(note => note.match(/docs\/PLAN_[\w.-]+\.md\b/gi) ?? [])]);
  const plans = [];
  for (const path of paths) {
    const records = entries.filter(entry => entry.path === path);
    const completion = records.find(entry => entry.type === "handoff" || entry.pass === true || /\bPASS\b/.test(entry.text));
    if (completion?.type === "done" && /\b(?:whole plan|plan)\s+(?:is\s+)?(?:complete|passed|merged)\b/i.test(completion.text)) continue;
    const planName = path.slice(5, -3);
    const matchedNotes = notes.filter(note => planPathInText(note) === path || note.includes(planName));
    if (matchedNotes.some(note => /\b(?:whole plan|plan)\s+(?:is\s+)?complete\b/i.test(note))) continue;
    let markdown = "";
    for (const dir of [...new Set([...leadRoots, root])]) {
      markdown = await readMarkdown(dir, path);
      if (markdown) break;
    }
    const evidence = [
      ...records.filter(entry => entry.type === "done" && (entry.pass === true || /\bPASS\b/.test(entry.text))).map(entry => entry.text),
      ...matchedNotes.filter(note => /\bPASS\b|✅/.test(note)),
    ].map(text => String(text ?? "").replace(path, "").replace(planName, ""));
    const table = readBlocks(markdown);
    const completedWords = new Set(evidence.flatMap(text => lower(text).match(/[\w.-]+/g) ?? []));
    const blocks = table.filter(block => !block.done && !completedWords.has(lower(block.id)))
      .map(({ id, title, nextGate }) => ({ id, title, nextGate }));
    if (!blocks.length && (completion?.type === "done" || table.length)) continue;
    plans.push({ path, title: clean(markdown.match(/^#\s+(.+)$/m)?.[1] ?? planName), blocks });
  }
  return plans;
}

export async function readLeaveDigest({ project, rootDir, homeDir, backend, env }) {
  const teams = readTeamsConfig(rootDir).teams;
  const selected = teams.filter(team => !project || lower(team.id) === lower(project));
  if (!selected.length) return { projects: [], studioBudget: null };
  const agents = await backend.listAgents();
  const leads = agents.flatMap(agent => {
    if (!isLiveAgent(agent) || normalizeRoleLabel(agent) !== "lead") return [];
    const identity = resolveAgentIdentity(agent, { teams });
    return identity.isOrphan ? [] : [{ agent, ...identity }];
  });
  const state = readSchedulerState({ rootDir, homeDir });
  const home = homeDir || vibesquadHome();
  const work = Object.values(state.work ?? {});
  const { config } = readQuietHoursConfig({ file: join(home, "settings.json") });
  const quietHours = config && {
    start: config.start, end: config.end,
    reason: quietHoursSwitchedOff() || config.start === config.end ? "disabled" : quietHoursActive(config).reason,
  };
  const projects = await Promise.all(selected.map(async team => {
    const direction = directionOf(team);
    const key = team.id.toLowerCase();
    const projectHeld = direction.hold || (Object.hasOwn(state.projects ?? {}, key) && state.projects[key].held);
    const projectWork = work.filter(item => same(item.project, team.id));
    const entries = slug.test(team.id) ? await planLog(join(home, "teams", team.id, "log.jsonl")) : new Map();
    const lanes = await Promise.all((team.lanes ?? []).filter(lane => lane.state !== "removed" && slug.test(lane.id)).map(async lane => {
      const live = leads.filter(lead => lead.teamId === team.id && lead.laneId === lane.id);
      const laneWork = projectWork.filter(item => same(item.lane, lane.id));
      const proposals = readLaneProposals(team.id, lane.id, rootDir).proposals.flatMap(proposal => {
        const authorizationState = proposalBuildAuthState(proposal);
        if (authorizationState !== "authorized" || !proposalHasAuthorizedPromise(proposal)) return []; // no terms (old proposal) is never "Authorized"
        const { id, title, promise } = proposal;
        const promiseWork = laneWork.filter(item => item.promiseRef === "proposal:" + id);
        const active = promiseWork.some(item => item.state === "active");
        return [{
          id, title, authorizationState, promise: promise ?? null,
          running: active && !projectHeld,
          held: promiseWork.some(item => item.state === "held") || Boolean(active && projectHeld),
        }];
      });
      const plans = live.length ? await activePlans(briefRootFor(team.id, lane.id, rootDir),
        live.map(({ agent }) => agent.cwd).filter(dir => dir && isAbsolute(dir)), lane.id, entries.get(lower(lane.id)) ?? []) : [];
      return { id: lane.id, name: lane.name || lane.id, plans, proposals, leads: live.map(({ agent }) => ({
        id: agent.id, name: agent.title || agent.name || agent.id,
      })) };
    }));
    const budget = projectBudget(state, team.id, { env });
    const promiseCaps = lanes.flatMap(lane => lane.proposals.flatMap(proposal => {
      const limit = trackedCap(proposal.promise?.spendingLimit);
      return limit ? [{ laneId: lane.id, proposalId: proposal.id, title: proposal.title, limit, label: capLabel(limit) }] : [];
    }));
    const spendCap = budget.cap ?? (promiseCaps.length ? promiseCaps : null);
    const spendLabel = Array.isArray(spendCap) ? spendCap.map(cap => cap.title + " · " + cap.label).join("; ")
      : budget.capLabel ?? "no cap tracked yet";
    return { id: team.id, name: team.name || team.id, direction,
      keepBuilding: config?.exemptSquads.includes(key) ?? null, spendCap, spendLabel,
      budgetTracked: Boolean(spendCap || budget.spend),
      spend: budget.spend, recordedSpendLabel: budget.spendLabel,
      lanes: lanes.filter(lane => lane.leads.length || lane.proposals.length) };
  }));
  return { projects, quietHours, autonomyLive: allocator.AUTONOMY_LIVE === true, studioBudget: studioBudgetLabel(state, { env }) };
}
