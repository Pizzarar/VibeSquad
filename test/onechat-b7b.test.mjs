import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Runner } from "../runner/runner.mjs";
import { LogStore } from "../runner/log.mjs";
import { createServer } from "../runner/server.mjs";
import { RunnerHttpError } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { runnerPaseoFacade } from "../server/backend/runner-hooks.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { handleRunnerApi } from "../server/runner-api.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { createLeadHandoffCoordinator, isPilotLead, resolveTeamAndLane, sendPilotChat } from "../server/lead-handoff.mjs";
import { withReplyLane } from "../server/owner-replies.mjs";
import { reprimePilotLeads } from "../scripts/restart-runtime.mjs";

function setup(t) {
  const baseHome = mkdtempSync(join(tmpdir(), "b7b-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = baseHome;
  t.after(() => { process.env.VIBESQUAD_HOME = oldHome; });
  const cfg = { teams: [{ id: "site", name: "Site", lanes: [
    { id: "mod", aliases: ["plugin"], controller: "one-chat" }, { id: "-mod-" },
  ] }, { id: "sibling", lanes: [{ id: "mod", controller: "one-chat" }] }] };
  const flip = controller => {
    cfg.teams[0].lanes[0].controller = controller;
    writeFileSync(join(baseHome, "teams.json"), JSON.stringify(cfg));
  };
  flip("one-chat");
  const profilesPath = join(baseHome, "profiles.json");
  seedDefaultPack(profilesPath);
  const opts = { rootDir: baseHome, baseHome };
  const scope = { teamId: "site", laneId: "mod", baseHome };
  // Exclude the timing metrics emitted by handoff from these fixed chip snapshots.
  const lead = { createdAt: "2099-01-01T00:00:00Z", id: "rn-old", title: "★ MOD ord1", status: "idle", cwd: baseHome, provider: "claude", model: "claude-opus-5-5",
    labels: { team: "site", lane: "mod", role: "lead", ord: "1", profile: "Lead" } };
  const successor = { ...lead, id: "rn-new", title: "★ MOD ord2",
    labels: { ...lead.labels, ord: "2", "vs.handoff-from": lead.id } };
  const roster = [lead];
  const sent = [];
  const listAgents = async () => roster;
  const getAgent = async id => roster.find(a => a.id === id);
  const send = async (id, text, options) => { sent.push({ id, text, options }); return { ok: true }; };
  const chat = (agent, text, post = send) => sendPilotChat(agent, listAgents, text,
    (message, options) => post(agent.id, message, options), opts);
  const coord = overrides => createLeadHandoffCoordinator({
    ...opts, profilesPath, listAgents, getAgent, sendMessage: send, appendLog() {}, deleteHeartbeat() {},
    setLabels: async (id, labels) => Object.assign((await getAgent(id)).labels, labels),
    createAgent: async p => {
      Object.assign(successor, { labels: p.labels, prompt: p.prompt });
      roster.push(successor);
      return successor;
    },
    ...overrides,
  });
  const restart = async (agent, post = send) => {
    const d = { httpCall: async (_url, { method, body }) => {
      if (method === "GET") return { status: 200, body: agent };
      return { status: 202, body: await post(agent.id, body.text, body) };
    } };
    const result = { resumedAgents: [{ id: agent.id, ok: true }], resumeFailed: [] };
    await reprimePilotLeads({ runner: { port: 1, token: "test" } }, d, result, () => {}, roster, opts);
    return result.reprimed;
  };
  return { opts, scope, lead, successor, roster, sent, send, chat, coord, restart, flip, listAgents, getAgent };
}

test("B7b lane key preserves hyphens, team, aliases and accepted owner input only", async t => {
  const { lead, scope, opts, sent, send, roster, listAgents } = setup(t);
  const pilot = { ...lead, labels: { ...lead.labels, team: "SITE", lane: "PLUGIN" } };
  const classic = { ...lead, id: "rn-classic", labels: { ...lead.labels, lane: "-mod-" } };
  roster.push(classic);
  assert.equal(resolveTeamAndLane(classic, opts.rootDir).laneId, "-mod-");
  assert.equal(isPilotLead(classic, opts), false);
  assert.equal(isPilotLead(pilot, opts), true);
  let receipt = { ok: false };
  const post = async (a, text, caller = { kind: "owner" }) => handleRunnerApi(
    { method: "POST", url: "/__vibesquad/runner/agents/" + a.id + "/input" }, {}, {
      readBody: async () => ({ text }), caller, sendJson: (_, status) => status,
      backend: { fetchAgent: async () => ({ agent: a }), listAgents, sendAgentPrompt: async (...args) => {
        await send(...args); return receipt;
      } },
    });
  assert.equal(await post(pilot, "refused"), 503);
  receipt = { ok: true, queued: true };
  assert.equal(await post(pilot, "accepted"), 200);
  await post(pilot, "agent", { kind: "agent", id: "rn-other" });
  await post(classic, "private");
  assert.equal(sent.at(-1).text, "private");
  assert.equal(await withReplyLane(scope, l => l.reply.text), "accepted");
  for (const other of [{ laneId: "-mod-" }, { teamId: "sibling" }]) {
    assert.equal(await withReplyLane({ ...scope, ...other }, l => l.reply), undefined);
  }
});

test("B7b does not save an undelivered owner reply", async t => {
  const { lead, scope, chat } = setup(t);
  assert.equal((await chat(lead, "undelivered", async () => ({ queued: false, undelivered: true }))).ok, false);
  assert.equal(await withReplyLane(scope, l => l.reply), undefined);
});

test("B7b takeover leaves earlier and late owner input on the predecessor", async t => {
  const { lead, successor, coord, chat, sent, restart } = setup(t);
  await chat(lead, "before spawn");
  await coord().triggerSelfHandoff(lead);
  assert.doesNotMatch(successor.prompt, /before spawn/);
  await chat(lead, "after spawn");
  const confirm = coord();
  assert.equal((await confirm.confirmTakeover(successor.id)).confirmed, true);
  await confirm.confirmTakeover(successor.id);
  assert.equal(await restart(successor), undefined);
  assert.equal(sent.filter(s => s.id === successor.id).length, 0);
  assert.deepEqual(sent.filter(s => s.id === lead.id).map(s => s.text.split("\n").at(-1)), ["before spawn", "after spawn"]);
});

test("B7b no reply replay on adoption of a freshly spawned successor or handoff retry", async t => {
  const { lead, successor, coord, chat, sent, restart } = setup(t);
  await chat(lead, "prompt only");
  await coord().triggerSelfHandoff(lead);
  assert.doesNotMatch(successor.prompt, /prompt only/);
  await coord().triggerSelfHandoff(lead);
  await coord().triggerSelfHandoff(lead);
  await restart(successor);
  assert.equal(sent.filter(s => s.id === successor.id && s.text.includes("prompt only")).length, 0);
});

test("B7b retired successor during retirement write receives no delta", async t => {
  const { lead, successor, coord, chat, sent } = setup(t);
  const coordinator = coord({ setLabels: async (id, labels) => {
    if (labels.role === "former-lead") successor.labels.role = "former-lead";
  } });
  await coordinator.triggerSelfHandoff(lead);
  await chat(lead, "private delta");
  assert.equal((await coordinator.confirmTakeover(successor.id)).confirmed, true);
  assert.equal(sent.filter(s => s.id === successor.id).length, 0);
});

test("B7b two independent evaluators and owner chat share one adoption receipt", async t => {
  const { lead, successor, roster, coord, sent, chat, send } = setup(t);
  roster.push(successor);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  await chat(lead, "adopt me");
  const first = coord({ sendMessage: async (...args) => {
    entered.resolve(); await release.promise; return send(...args);
  } }).triggerSelfHandoff(lead);
  await entered.promise;
  const second = coord().triggerSelfHandoff(lead);
  const owner = chat(successor, "next instruction");
  release.resolve();
  await Promise.all([first, second, owner]);
  await coord().triggerSelfHandoff(lead);
  const messages = sent.filter(s => s.id === successor.id);
  assert.equal(messages.length, 2);
  assert.equal(messages[1].text, "next instruction");
  assert.match(messages[0].text, /Context chips/);
  assert.doesNotMatch(messages[0].text, /adopt me/);
  assert.ok(messages[1].options.pilotDelivery.seq > messages[0].options.pilotDelivery.seq);
});

test("B7b failed adoption is claimed by chat, never re-pended by a retry", async t => {
  const { lead, successor, roster, coord, sent, chat, scope } = setup(t);
  roster.push(successor);
  await chat(lead, "saved answer");
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = coord({ sendMessage: async () => {
    entered.resolve(); await release.promise; return { ok: false };
  } }).triggerSelfHandoff(lead);
  await entered.promise;
  const owner = chat(successor, "new answer");
  release.resolve();
  await Promise.all([first, owner]);
  await coord().triggerSelfHandoff(lead);
  await chat(successor, "more");
  assert.match(sent[1].text, /Context chips[\s\S]*new answer/);
  assert.doesNotMatch(sent[1].text, /saved answer/);
  assert.equal(sent[2].text, "more");
  assert.equal(sent.length, 3);
  assert.equal(await withReplyLane(scope, l => l.targetFor(successor.id).block), undefined);
});

test("B7b restart CAS serializes a newer chat and never stamps its reply as primed", async t => {
  const { lead, successor, roster, chat, send, sent, restart, coord } = setup(t);
  roster.push(successor);
  await chat(lead, "A-old");
  assert.equal(await restart(lead), undefined);
  await coord({ sendMessage: async () => ({ ok: false }) }).triggerSelfHandoff(lead);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = restart(successor, async (...args) => {
    entered.resolve(); await release.promise; return send(...args);
  });
  await entered.promise;
  const newer = chat(successor, "B-new");
  release.resolve();
  await Promise.all([first, newer]);
  await Promise.all([restart(successor), restart(successor)]);
  assert.deepEqual(sent.map(s => s.options.pilotDelivery.seq), [1, 3, 4]);
  assert.match(sent[1].text, /Context chips/);
  assert.doesNotMatch(sent[1].text, /A-old/);
  assert.doesNotMatch(sent[2].text, /A-old/);
  assert.match(sent[2].text, /B-new/);
});

test("B7b Reject re-primes context with no active work and retries only a refusal", async t => {
  const { opts, lead, listAgents, getAgent, chat, sent, flip, send } = setup(t);
  let attempt = 0;
  const kick = createIdleLaneKick({ ...opts, listAgents, freshAgent: getAgent,
    openNeedsYou: () => false, armedOwners: () => new Set(), openWork: () => [],
    send: (...args) => ++attempt === 1 ? { delivered: false } : send(...args) });
  await chat(lead, "restore answer");
  await kick.tick();
  flip("classic");
  await kick.tick();
  await kick.tick();
  await kick.tick();
  assert.equal(attempt, 2);
  assert.match(sent.at(-1).text, /Classic control restored/);
  assert.doesNotMatch(sent.at(-1).text, /restore answer/);
});

test("B7b actual runner admission fences stale tickets, lost response still acks a queued input", async t => {
  const { lead, chat, scope } = setup(t);
  const store = new LogStore(join(scope.baseHome, "runner", "agents"));
  const runner = Object.assign(Object.create(Runner.prototype), {
    store, live: new Map(), queue: [{ id: lead.id, family: "claude", kind: "send", text: "", owner: true }],
    status: () => ({ id: lead.id, status: "queued", meta: lead.labels }),
  });
  const server = createServer(runner, { hash: "test" });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  let replay;
  const post = async (path, body) => fetch("http://127.0.0.1:" + server.address().port + path,
    { method: "POST", body: JSON.stringify(body) });
  const backend = new RunnerBackend({ client: { request: async (_, path, body) => {
    replay = () => post(path, body);
    const response = await replay();
    assert.equal(response.status, 202, await response.text());
    throw new Error("lost response");
  } } });
  const facade = runnerPaseoFacade(backend);
  const accepted = await chat(lead, "sent once", (id, text, opts) => facade.agents.ref(id).send(text, opts));
  assert.equal(accepted.ok, true);
  assert.equal((await replay()).status, 400);
  const events = store.read(lead.id);
  assert.equal(events.length, 1);
  assert.ok(events[0].pilotReceipt);
  assert.equal(await withReplyLane(scope, l => l.reply.text), "sent once");
});

for (const receipt of ["complete", "missing", "torn"]) {
  test("B7b restart after sender death with a " + receipt + " runner receipt", async t => {
    const { lead, successor, roster, chat, scope, restart, sent, coord } = setup(t);
    roster.push(successor);
    await chat(lead, "interrupted");
    await coord({ sendMessage: async () => ({ ok: false }) }).triggerSelfHandoff(lead);
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { appendFileSync } from "node:fs";
      import { withReplyLane } from "./server/owner-replies.mjs";
      import { LogStore } from "./runner/log.mjs";
      const agent = ${JSON.stringify(successor)};
      const scope = ${JSON.stringify(scope)};
      const dir = scope.baseHome + "/runner/agents";
      const store = new LogStore(dir);
      await withReplyLane(scope, lane => lane.deliver({
        kind: "restart", agent, chips: "# Context chips",
        send(text, opts) {
          const { nonce } = opts.pilotDelivery;
          if ("${receipt}" === "complete") store.append(agent.id, "input", { text, pilotReceipt: nonce });
          if ("${receipt}" === "torn") appendFileSync(dir + "/" + agent.id + ".jsonl",
            '{"type":"input","pilotReceipt":"' + nonce + '","te');
          process.exit(42);
        }
      }));
    `], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 42, child.stderr);
    await restart(successor);
    await restart(successor);
    assert.equal(sent.length, receipt === "complete" ? 1 : 2);
    assert.equal(await withReplyLane(scope, l => l.targetFor(successor.id).ack), receipt === "complete" ? 3 : 4);
  });
}

for (const [kind, damaged] of [["torn JSON", '{"seq":'], ["invalid shape", '{"seq":1,"targets":[null]}']]) {
  test("B7c quarantines a damaged store and still spawns a successor with " + kind, async t => {
    const { lead, successor, coord, chat, scope } = setup(t);
    await chat(lead, "before damage");
    const dir = join(scope.baseHome, "owner-replies");
    const name = "site.mod.json";
    writeFileSync(join(dir, name), damaged);
    const handoff = await coord().triggerSelfHandoff(lead);
    assert.equal(handoff.successorId, successor.id);
    assert.doesNotMatch(successor.prompt, /before damage/);
    assert.equal((await chat(successor, "after recovery")).ok, true);
    const quarantined = readdirSync(dir).filter(file => file.startsWith(name + ".corrupt-"));
    assert.equal(quarantined.length, 1);
    assert.equal(readFileSync(join(dir, quarantined[0]), "utf8"), damaged);
    assert.equal(await withReplyLane(scope, lane => lane.reply.text), "after recovery");
  });
}

for (const legacy of [false, true]) {
  test("B7c a rebuilt store can reuse a sequence without replaying owner messages (legacy=" + legacy + ")", async t => {
    const { lead, successor, coord, chat, scope, restart, sent } = setup(t);
    await chat(lead, "old generation");
    const file = join(scope.baseHome, "owner-replies", "site.mod.json");
    if (legacy) {
      const state = JSON.parse(readFileSync(file, "utf8"));
      delete state.gen;
      writeFileSync(file, JSON.stringify(state));
    }
    await coord().triggerSelfHandoff(lead);
    assert.doesNotMatch(successor.prompt, /old generation/);
    assert.equal(successor.labels["vs.reply-seq"], undefined);
    assert.equal(await restart(successor), undefined);
    rmSync(file);
    assert.equal((await chat(lead, "fresh generation")).seq, 1);
    await restart(successor);
    await restart(successor);
    const deliveries = sent.filter(s => s.id === successor.id);
    assert.deepEqual(deliveries, []);
    assert.equal((await chat(successor, "explicit message")).ok, true);
    assert.doesNotMatch(sent.at(-1).text, /fresh generation/);
  });
}

test("B7b chat winning before adoption precludes a later retry even when the block changes", async t => {
  const { lead, successor, roster, coord, chat, sent } = setup(t);
  roster.push(successor);
  await chat(successor, "chat first");
  await coord().triggerSelfHandoff(lead);
  successor.createdAt = lead.createdAt = "2020-01-01T00:00:00Z";
  await coord().triggerSelfHandoff(lead);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Context chips/);
});

test("B7b second handoff and interrupted create keep owner input on the original lead", async t => {
  const { lead, successor, roster, coord, chat, sent, restart, scope } = setup(t);
  await chat(lead, "keep it");
  await coord().triggerSelfHandoff(lead, { retireImmediately: true });
  assert.equal(await withReplyLane(scope, lane => lane.reply.agentId), lead.id);
  const third = { ...successor, title: "★ MOD ord3", id: "rn-third" };
  const createAgent = async p => {
    third.labels = p.labels;
    third.prompt = p.prompt;
    roster.push(third);
    throw new Error("create timeout");
  };
  await assert.rejects(coord({ createAgent }).triggerSelfHandoff(successor), /create timeout/);
  assert.doesNotMatch(third.prompt, /keep it/);
  await coord().triggerSelfHandoff(successor, { retireImmediately: true });
  await restart(third);
  assert.equal(sent.filter(s => s.id === third.id && s.text.includes("keep it")).length, 0);
  assert.equal(await withReplyLane(scope, lane => lane.reply.agentId), lead.id);
});

test("B7b two fresh evaluators create one prompt while owner chat stays open", async t => {
  const { lead, successor, coord, chat, sent, roster } = setup(t);
  await chat(lead, "snapshot");
  const prompts = [];
  const createAgent = async p => {
    prompts.push(p.prompt);
    await chat(lead, "during create");
    successor.labels = p.labels;
    roster.push(successor);
    return successor;
  };
  const results = await Promise.all([1, 2].map(() => coord({ createAgent }).triggerSelfHandoff(lead)));
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0], /snapshot/);
  assert.ok(results.every(r => r.successorId === successor.id));
  await coord().confirmTakeover(successor.id);
  const deliveries = sent.filter(s => s.id === successor.id);
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0].text, /Context chips/);
  assert.doesNotMatch(deliveries[0].text, /during create|snapshot/);
  assert.match(sent.findLast(entry => entry.id === lead.id).text, /during create/);
});

test("B7b raw restart roster resolves labels, keeps the cap and ignores a retired lead", async t => {
  const { lead, successor, chat, sent, opts, coord, roster } = setup(t);
  await chat(lead, "owner text " + "x".repeat(7000));
  roster.push(successor);
  await coord({ sendMessage: async () => ({ ok: false }) }).triggerSelfHandoff(lead);
  const raw = { id: successor.id, status: "lost", resumable: true,
    meta: { ...successor.labels, labels: { "vs.handoff-from": lead.id } } };
  const result = { resumedAgents: [{ id: successor.id, ok: true }], resumeFailed: [] };
  const det = { runner: { port: 1, token: "test" } };
  let role = "former-lead";
  const d = { httpCall: async (_, { method, body }) => {
    if (method === "GET") return { status: 200, body: { ...raw, status: "running", meta: { ...raw.meta, role } } };
    sent.push(body);
    return { status: 202, body: { ok: true } };
  } };
  await reprimePilotLeads(det, d, result, () => {}, [raw], opts);
  assert.equal(sent.length, 1);
  role = "lead";
  await reprimePilotLeads(det, d, result, () => {}, [raw], opts);
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /Context chips/);
  assert.doesNotMatch(sent[1].text, /owner text/);
  assert.ok(sent[1].text.slice(sent[1].text.indexOf("# Context chips")).length <= 6000);
});

test("One Chat passes a runner resend conflict through the pilot route", async t => {
  const { lead, opts, scope, listAgents } = setup(t);
  const rejected = Object.assign(new RunnerHttpError(409, "Coordinator changed"), { code: "OWNER_RESEND_CONFLICT" });
  const body = { text: "Try again", resendOwnerInput: { agentId: "rn-previous", seq: 5 } };
  const post = error => handleRunnerApi(
    { method: "POST", url: "/__vibesquad/runner/agents/" + lead.id + "/input" }, {}, {
      ...opts, homeDir: opts.baseHome, caller: { kind: "owner" }, readBody: async () => body,
      sendJson: (_, status, response) => ({ status, response }),
      backend: {
        fetchAgent: async () => ({ agent: lead }), listAgents,
        sendAgentPrompt: async () => { throw error; },
      },
    });
  const result = await post(rejected);
  assert.equal(result.status, 409);
  assert.equal(result.response.code, "OWNER_RESEND_CONFLICT");
  assert.match(result.response.error, /Coordinator changed/);
  assert.equal((await post(Object.assign(new RunnerHttpError(409, "Other conflict"), { code: "INTERNAL_CODE" }))).response.code, undefined);
  assert.equal(await withReplyLane(scope, lane => lane.reply), undefined);
});
