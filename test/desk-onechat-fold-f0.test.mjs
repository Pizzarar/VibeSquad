import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── verbs, receipts and the armed store, with only the runner and the network faked ──
const FAKES = {
  "./paseo": `const S = globalThis.__f0;
    export const spawnTeamAgent = async (r) => { S.calls.push(["spawn", r]); if (S.spawnFails) throw new Error("no slot"); return { id: "new" }; };
    export const getPaseoState = () => ({ agents: S.agents });`,
  "./TeamActions": `export const buildName = (i) => ({ title: i.role + " " + (i.job || i.topic), labels: { team: i.team, lane: i.laneId, role: i.role, profile: i.profile, ord: i.ord, ...(i.role === "brainstorm" ? { topic: i.topic } : { job: i.job }) } });`,
  "./ui": "", // components only; it touches the document at load
  "./demoFlag": `export const DEMO = false;`,
};
const S = (globalThis.__f0 = { calls: [], agents: new Map() });
const dir = mkdtempSync(join(tmpdir(), "onechat-fold-f0-"));
const entry = join(ROOT, "test", "onechat-fold-f0-entry.js");
const bundle = await rolldown({
  input: entry, platform: "node", shimMissingExports: true,
  plugins: [{
    name: "fakes",
    resolveId(source) { if (source === entry) return entry; if (source in FAKES) return `\0fake:${source}`; if (source.endsWith(".css")) return "\0css"; },
    load(id) {
      if (id === "\0css") return "";
      if (id.startsWith("\0fake:")) return FAKES[id.slice(6)];
      if (id === entry) return `export * from "../src/oneChatVerbs.ts"; export * from "../src/oneChatReceipts.ts"; export * from "../src/oneChatPrefill.ts"; export { placeGuests } from "../src/councilAsk.ts";`;
    },
  }],
});
await bundle.write({ file: join(dir, "f0.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "f0.mjs")));
rmSync(dir, { recursive: true, force: true });
globalThis.window ??= new EventTarget(); // after the import, so browser-only setup in the bundle stays off

const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise(r => setTimeout(r, 1)); assert.ok(ok(), "settled"); };
const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
/** Runs one typed line. `routes` maps a path to its reply. */
function harness(routes = {}) {
  S.calls = []; S.agents = new Map(); S.spawnFails = false;
  const notes = [], posts = [], leads = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace("/__vibesquad/", "").split("?")[0];
    if (init?.body) posts.push([path, JSON.parse(init.body)]);
    if (!(path in routes)) return reply({ error: `no route ${path}` }, 404);
    return typeof routes[path] === "function" ? routes[path]() : reply(routes[path]);
  };
  const ctx = { teamId: "sq", laneId: "desk", cwd: "/w", note: (text, tone = "ok") => notes.push([tone, text]), replaceLead: p => leads.push(p) };
  return { notes, posts, leads, run: line => M.runOneChatVerb(M.parseOneChatVerb(line), ctx) };
}

test("only the four verbs parse, and only at the start of the message", () => {
  assert.deepEqual(M.parseOneChatVerb("/idea dark mode\nand tabs"), { verb: "idea", text: "dark mode\nand tabs" });
  assert.deepEqual(M.parseOneChatVerb("  /LOG you hi "), { verb: "log", text: "you hi" });
  assert.deepEqual(M.parseOneChatVerb("/spawn"), { verb: "spawn", text: "" });
  for (const other of ["/ideas x", "/compact", "see /idea x", "/log/file", "", "idea x"]) assert.equal(M.parseOneChatVerb(other), null, other);
});

test("/idea parks in the lane's inbox with the old dump payload", async () => {
  const h = harness({ inbox: { added: [{}], cards: [], summary: "parked 1 idea → Inbox" } });
  await h.run("/idea dark mode");
  assert.deepEqual(h.posts, [["inbox", { text: "dark mode", splitDump: true, defaultLaneId: "desk", teamId: "sq", source: "brainstorm-dump", laneId: "desk" }]]);
  assert.deepEqual(h.notes, [["ok", "parked 1 idea → Inbox"]]);
  const bad = harness();
  await assert.rejects(bad.run("/idea x"), /no route inbox/);
  assert.deepEqual(bad.notes, [], "no receipt for a failure");
  await assert.rejects(bad.run("/idea"), /Usage: \/idea <text>/);
  assert.equal(bad.posts.length, 1, "an empty verb posts nothing");
});

test("/log checks type and length before it posts", async () => {
  const h = harness({ log: { ts: "t" } });
  await assert.rejects(h.run("/log hello there"), /"hello" is not a log type.*needs-you/);
  await assert.rejects(h.run("/log decision"), /Add the text/);
  await assert.rejects(h.run(`/log you ${"x".repeat(241)}`), /241 characters.*240/);
  assert.deepEqual(h.posts, []);
  await h.run("/log Decision ship it");
  assert.deepEqual(h.posts, [["log", { team: "sq", type: "decision", text: "ship it" }]]);
});

test("/council sends only the question, frees the composer at once, then reports the end", async () => {
  const seat = (label, extra) => ({ provider: "p", model: label, family: "f", label, available: true, ...extra });
  let release;
  const h = harness({
    "council/seats": { ok: true, seats: [seat("Off", { available: false }), seat("Checking", { pending: true }), seat("Sol")] },
    "council/ask": () => new Promise(r => { release = () => r(reply({ ask: { askId: "a", status: "ok", text: "yes", ts: "t" } })); }),
  });
  await assert.rejects(h.run("/council why?"), /RiffBot isn't running/);
  S.agents.set("topic", { id: "topic", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm", topic: "x" } });
  S.agents.set("other", { id: "other", status: "idle", labels: { team: "zz", lane: "vibesquad", role: "brainstorm" } });
  await assert.rejects(h.run("/council why?"), /RiffBot isn't running/);
  S.agents.set("riff", { id: "riff", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm" } });
  await h.run("/council why?");
  assert.deepEqual(h.notes, [["ok", "Asking a second model: why?"]], "returned before the answer");
  await until(() => release);
  assert.deepEqual(h.posts, [["council/ask", { agentId: "riff", guest: { provider: "p", model: "Sol" }, packet: "Owner: why?", question: "why?", lane: "RiffBot" }]]);
  release();
  await until(() => h.notes.length === 2);
  assert.match(h.notes[1][1], /Sol answered/);
});

test("/council says so when no model can answer, and keeps the question in the receipt", async () => {
  const h = harness({ "council/seats": { ok: true, seats: [] } });
  S.agents.set("riff", { id: "riff", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm" } });
  await h.run("/council why?");
  await until(() => h.notes.length === 2);
  assert.deepEqual(h.notes[1], ["err", "Second model not reached: no second model is available right now. You asked: why?"]);
});

test("/spawn routes by role, gives a brainstorm a topic, and leaves lead to the dialog", async () => {
  const h = harness();
  S.agents.set("l", { id: "l", status: "idle", labels: { team: "sq", lane: "desk", role: "lead", ord: "7" } });
  await h.run("/spawn implement fix the header");
  const [, req] = S.calls[0];
  assert.equal(req.prompt, "fix the header");
  assert.equal(req.cwd, "/w");
  assert.deepEqual([req.labels.team, req.labels.lane, req.labels.role, req.labels.profile, req.labels.ord, req.labels.stakes], ["sq", "desk", "worker", "implement", "7", "normal"]);
  assert.match(h.notes[0][1], /^Started Implement in desk/);

  await h.run("/spawn UX review look at home");
  assert.equal(S.calls[1][1].labels.profile, "ux-review");
  assert.equal(S.calls[1][1].prompt, "look at home");

  await h.run("/spawn buddy sidebar ideas");
  assert.equal(S.calls[2][1].labels.topic, "sidebar ideas", "without a topic the lane's Buddy would be retired");

  assert.equal(await h.run("/spawn lead take over"), "keep");
  assert.deepEqual(h.leads, ["take over"]);
  await assert.rejects(h.run("/spawn wizard do magic"), /"wizard" is not a role.*implement/);
  await assert.rejects(h.run("/spawn buddy"), /Say what it should do/);
  assert.equal(S.calls.length, 3);
  S.spawnFails = true;
  await assert.rejects(h.run("/spawn implement x"), /no slot/);
  assert.equal(h.notes.length, 3, "no receipt for a failed spawn");
});

test("a registered UI answers its verb, even with no text, until it unregisters", async () => {
  const h = harness();
  const seen = [];
  const off = M.registerVerbUi("council", async text => { seen.push(text); return "keep"; });
  assert.equal(await h.run("/council"), "keep");
  assert.deepEqual(seen, [""]);
  const newer = M.registerVerbUi("council", async () => {});
  off();
  assert.equal(await h.run("/council"), undefined, "an old unregister leaves the newer UI");
  newer();
  await assert.rejects(h.run("/council"), /Usage/);
});

test("arming a chip or a recipient replaces the other", () => {
  const chip = { label: "Answering: x", payload: { send() {} } };
  M.setOneChatRecipient("a");
  M.setOneChatChip(chip);
  assert.deepEqual(M.getOneChatArmed(), { chip, recipient: null });
  M.setOneChatRecipient("b");
  assert.deepEqual(M.getOneChatArmed(), { chip: null, recipient: "b" });
  M.setOneChatChip(null);
  assert.equal(M.getOneChatArmed().recipient, "b", "clearing one leaves the other");
  M.setOneChatRecipient(null);
});

test("receipts stay with their chat, are capped, and are placed by time", () => {
  assert.equal(M.getOneChatReceipts("none"), M.getOneChatReceipts("none"), "stable empty list");
  for (let i = 0; i < 60; i++) M.addOneChatReceipt("c1", `r${i}`);
  const list = M.getOneChatReceipts("c1");
  assert.equal(list.length, 50);
  assert.equal(list.at(-1).text, "r59");
  assert.equal(M.getOneChatReceipts("c2").length, 0);
  const placed = M.placeGuests([1000, 3000], [{ id: "a", ts: new Date(2000).toISOString() }, { id: "b", ts: new Date(4000).toISOString() }]);
  assert.deepEqual([placed.before.map(b => b.map(r => r.id)), placed.tail.map(r => r.id)], [[[], ["a"]], ["b"]]);
});
