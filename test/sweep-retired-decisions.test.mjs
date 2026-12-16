import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { collectOpenDecisions, logItemId, sweepRetiredDecisions } from "../server/decisions.mjs";

test("F4b: lane sweep defaults to preview, applies once, never closes or rewrites the log", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-decision-sweep-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const teams = [{ id: "site", lanes: [{ id: "desk", code: "desk" }, { id: "other" }] }];
  const registry = join(homeDir, "teams.json");
  writeFileSync(registry, JSON.stringify({ teams }));
  const folder = join(homeDir, "teams", "site");
  const runner = join(homeDir, "runner", "agents");
  mkdirSync(folder, { recursive: true });
  mkdirSync(runner, { recursive: true });
  const ts = new Date().toISOString();
  const agents = ["lead", "former-lead", "worker", "former-brainstorm"].map((role) => ({
    id: "rn-" + role, labels: { role, lane: "desk", team: "site" },
  }));
  for (const a of agents) {
    const created = { type: "created", seq: 0, ts: Date.now(), provider: "claude", cwd: homeDir, meta: { labels: a.labels } };
    writeFileSync(join(runner, a.id + ".jsonl"), JSON.stringify(created) + "\n");
  }
  const ask = { type: "needs-you", ts, agent: "rn-former-lead", lane: "desk", text: "Old lead?" };
  const closed = { ...ask, text: "Already closed?" };
  const entries = [ask, { ...ask, agent: "rn-former-brainstorm", text: "Old Buddy?" },
    { ...ask, agent: "rn-worker", text: "Worker?" }, { ...ask, agent: "rn-missing", text: "Unknown?" },
    { ...ask, lane: "other", text: "Other?" }, closed, { ...ask, type: "decision", closes: [logItemId("site", closed)] }];
  const original = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const log = join(folder, "log.jsonl");
  writeFileSync(log, original);
  const run = (...args) => execFileSync(process.execPath,
    [join(import.meta.dirname, "../scripts/sweep-retired-decisions.mjs"), "--team", "site", "--lane", "@desk", ...args],
    { encoding: "utf8", env: { ...process.env, VIBESQUAD_HOME: homeDir, VIBESQUAD_TEAMS_FILE: registry } });
  assert.match(run(), /Dry run.*2 cards/);
  const owners = join(folder, "decision-owners.json");
  assert.equal(existsSync(owners), false);
  assert.match(run("--apply"), /Applied.*2 cards/);
  const saved = readFileSync(owners, "utf8");
  assert.match(run("--apply"), /Applied.*0 cards/);
  assert.equal(readFileSync(owners, "utf8"), saved);
  assert.equal(readFileSync(log, "utf8"), original);
  const open = await collectOpenDecisions({ teams, agents, homeDir });
  assert.deepEqual(open.map((i) => i.askerId).sort(), ["rn-former-lead", "rn-lead", "rn-lead", "rn-missing", "rn-worker"]);
  for (const roster of [agents.slice(1), [...agents, { ...agents[0], id: "rn-conflict" }]]) {
    await assert.rejects(sweepRetiredDecisions({ teams, agents: roster, teamId: "site", laneId: "desk", homeDir, apply: true }), /one live lead/);
  }
});

test("F4b: a second transfer keeps the original id and honors only authorized closes", async (t) => {
  const homeDir = mkdtempSync(join(tmpdir(), "vs-decision-chain-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const teamId = "site";
  const laneId = "desk";
  const teams = [{ id: teamId, lanes: [{ id: laneId }] }];
  const agent = (id, role, lane = laneId) => ({ id, labels: { team: teamId, lane, role } });
  const first = agent("rn-first", "lead");
  const second = agent("rn-second", "lead");
  const retired = { ...agent("rn-retired", "worker"), archivedAt: new Date().toISOString() };
  const agents = [retired, first, agent("rn-other", "lead", "other")];
  const scope = { teamId, laneId, teams, agents, homeDir, apply: true };
  const ask = { agent: retired.id, lane: laneId, type: "needs-you", ts: new Date().toISOString(), text: "Keep?" };
  const id = logItemId(teamId, ask);
  const dir = join(homeDir, "teams", teamId);
  mkdirSync(dir, { recursive: true });
  const entries = [ask];
  const save = () => writeFileSync(join(dir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  save();
  await sweepRetiredDecisions(scope);
  first.labels.role = "former-lead";
  agents.push(second);
  const next = await sweepRetiredDecisions(scope);
  assert.equal(next.items[0].askerId, first.id);
  const close = (agent) => ({ ...ask, agent, type: "decision", closes: [id] });
  entries.push(close(retired.id), close("rn-other"));
  save();
  const open = await collectOpenDecisions(scope);
  assert.deepEqual(open.map((i) => [i.id, i.askerId]), [[id, second.id]]);
  entries.push(close(second.id));
  save();
  assert.deepEqual(await collectOpenDecisions(scope), []);
});
