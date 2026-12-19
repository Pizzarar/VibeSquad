import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { commandStory } from "../cli/story.mjs";
import { loadStudioIndex } from "../server/storybook/adapters/studio.mjs";
import { runChecks } from "../server/storybook/checks/index.mjs";
import {
  actionsFor, applyAction, buildPathModel, describeBlocker, describeStep, findPath, flagLedger, initialState,
  parseFlagPreset, PathError, resolveStart,
} from "../server/storybook/path.mjs";
import { studioRequest } from "../server/storybook/studio-api.mjs";

const fixtureStudio = fileURLToPath(new URL("./fixtures/story/studio/", import.meta.url));
const sources = {
  fixture: await loadStudioIndex({ repo: "test/fixtures/story", squad: "b7-fixture", localWorktree: true }),
  sample: await loadStudioIndex({ repo: "godot/sample", squad: "b7-sample", localWorktree: true }),
};
const LIT = "quest.light_beacon#lit";
const code = (expected) => (error) => error instanceof PathError && error.code === expected;

// A copy of the index with gameStart replaced (or removed when undefined) and extra dialogues cloned from dlg.arrival.
function variant(index, { gameStart, extraDialogues = [] } = {}) {
  const copy = structuredClone(index);
  const studio = copy.records.find((record) => record.kind === "studio");
  if (gameStart === undefined) delete studio.data.gameStart;
  else studio.data.gameStart = gameStart;
  for (const id of extraDialogues) {
    copy.symbols[id] = { ...structuredClone(copy.symbols["dlg.arrival"]), id };
    copy.symbols[id + "#start"] = { ...structuredClone(copy.symbols["dlg.arrival#aside"]), id: id + "#start", parent: id };
  }
  return copy;
}

for (const [name, index] of Object.entries(sources)) {
  describe(`path model on ${name}`, () => {
    test("the 12 planted findings still hold", async () => {
      const findings = await runChecks(index, { id: "studio" });
      assert.deepEqual([...new Set(findings.map((finding) => finding.rule))].sort(),
        Array.from({ length: 12 }, (_, i) => "NAR" + String(i + 1).padStart(3, "0")));
      assert.equal(findings.length, 12);
    });

    test("by default the oil-gated outcome is locked and the lock names beacon.has_oil", () => {
      const result = findPath(index, { to: LIT });
      assert.equal(result.found, false);
      assert.deepEqual(result.start, { id: "dlg.arrival#start", node: "dlg.arrival#start", source: "gameStart" });
      assert.deepEqual(result.blockers, [{ kind: "flag", flag: "beacon.has_oil", ref: "has_oil", need: true, have: false }]);
      assert.equal(describeBlocker(result.blockers[0]), "needs beacon.has_oil = true (now false)");
      // The new workshop choice is locked the same way, and names the same flag.
      const node = findPath(index, { to: "dlg.workshop#lit" });
      assert.equal(node.found, false);
      assert.deepEqual(node.blockers.map(describeBlocker), ["needs beacon.has_oil = true (now false)"]);
    });

    test("bare and qualified true presets unlock quest.light_beacon#lit with the same shortest path", () => {
      const bare = findPath(index, { to: LIT, flags: "has_oil=true" });
      const qualified = findPath(index, { to: LIT, flags: "beacon.has_oil=true" });
      const object = findPath(index, { to: LIT, flags: { has_oil: true } });
      assert.equal(bare.found, true);
      assert.deepEqual(bare, qualified);
      assert.deepEqual(bare, object);
      assert.deepEqual(bare.preset, { "beacon.has_oil": true });
      assert.deepEqual(bare.needs, { "beacon.has_oil": true });
      assert.deepEqual(bare.steps.map(describeStep), [
        'dlg.arrival#start: choose "Take me to the workshop." → dlg.workshop#start',
        "complete quest.light_beacon#lit",
      ]);
      const lit = findPath(index, { to: "dlg.workshop#lit", flags: "has_oil=true" });
      assert.deepEqual(lit.steps.map(describeStep), [
        'dlg.arrival#start: choose "Take me to the workshop." → dlg.workshop#start',
        'dlg.workshop#start: choose "Light the beacon." → dlg.workshop#lit',
      ]);
    });

    test("a prerequisite cycle terminates and is named", () => {
      const result = findPath(index, { to: "quest.repair_lens#repaired" });
      assert.equal(result.found, false);
      assert.deepEqual(result.blockers, [{
        kind: "quest", quest: "quest.calibrate_lens", ref: "quest.calibrate_lens", need: "completed",
        cycle: ["quest.calibrate_lens", "quest.repair_lens", "quest.calibrate_lens"],
      }]);
      assert.match(describeBlocker(result.blockers[0]), /prerequisite cycle quest\.calibrate_lens → quest\.repair_lens → quest\.calibrate_lens/);
    });

    test("a missing target names what references it; flags and entities are not targets", () => {
      assert.throws(() => findPath(index, { to: "dlg.log#missing" }), (error) => code("missing-target")(error) &&
        error.message === "Unknown path target dlg.log#missing. It is referenced by dlg.workshop#start but does not exist." &&
        error.referencedBy.length === 1);
      assert.throws(() => findPath(index, { to: "quest.nowhere" }), code("missing-target"));
      assert.throws(() => findPath(index, { to: "beacon.has_oil" }), code("bad-target"));
      assert.throws(() => findPath(index, {}), code("bad-target"));
    });

    test("start: explicit --from wins, a broken gameStart fails, an ambiguous start forces a choice", () => {
      assert.deepEqual(findPath(index, { to: LIT, from: "dlg.workshop", flags: "has_oil=true" }).steps.map(describeStep),
        ["complete quest.light_beacon#lit"]);
      assert.throws(() => findPath(index, { to: LIT, from: "npc.ada" }), code("bad-start"));
      assert.throws(() => findPath(index, { to: LIT, from: "dlg.nowhere" }), code("bad-start"));
      assert.throws(() => findPath(variant(index, { gameStart: "dlg.nowhere#start" }), { to: LIT }),
        (error) => code("bad-start")(error) && /gameStart dlg\.nowhere#start/.test(error.message));
      // Without gameStart the single un-entered dialogue start is inferred.
      assert.equal(resolveStart(buildPathModel(variant(index))).source, "inferred");
      const ambiguous = variant(index, { extraDialogues: ["dlg.prologue"] });
      assert.throws(() => findPath(ambiguous, { to: LIT }),
        (error) => code("ambiguous-start")(error) && error.candidates.join() === "dlg.arrival#start,dlg.prologue#start");
      assert.equal(findPath(ambiguous, { to: LIT, from: "dlg.arrival", flags: "has_oil=true" }).found, true);
    });

    test("presets are type-checked", () => {
      assert.deepEqual(parseFlagPreset(index, "tide_level=-2, inspected_bench=false"),
        { "beacon.tide_level": -2, "beacon.inspected_bench": false });
      assert.deepEqual(parseFlagPreset(index, ""), {});
      for (const [preset, expected] of [
        ["has_oil=yes", "bad-flag-value"], ["tide_level=1.5", "bad-flag-value"], ["tide_level=true", "bad-flag-value"],
        [{ has_oil: 1 }, "bad-flag-value"], [{ tide_level: 2 ** 60 }, "bad-flag-value"],
        ["has_oil", "bad-flag-preset"], ["=true", "bad-flag-preset"], ["has_oil=true,beacon.has_oil=false", "bad-flag-preset"],
        ["nope=true", "unknown-flag"], ["other.has_oil=true", "unknown-flag"],
      ]) assert.throws(() => parseFlagPreset(index, preset), code(expected), JSON.stringify(preset));
      const twoNamespaces = structuredClone(index);
      twoNamespaces.flags["harbor.has_oil"] = { ...twoNamespaces.flags["beacon.has_oil"], id: "harbor.has_oil" };
      assert.throws(() => parseFlagPreset(twoNamespaces, "has_oil=true"), code("ambiguous-flag"));
      assert.deepEqual(parseFlagPreset(twoNamespaces, "harbor.has_oil=true"), { "harbor.has_oil": true });
    });

    test("the flag ledger lists every flag sorted, with setters and readers", () => {
      const ledger = flagLedger(index);
      assert.deepEqual(ledger.map((row) => row.id), ["beacon.has_oil", "beacon.inspected_bench", "beacon.tide_level"]);
      const oil = ledger[0];
      assert.equal(oil.type, "bool");
      assert.equal(oil.default, false);
      assert.deepEqual(oil.sets, []);
      assert.deepEqual(oil.reads.map((edge) => edge.source.id).sort(), ["dlg.workshop#start", "quest.light_beacon"]);
      assert.deepEqual(ledger[1].sets.map((edge) => edge.source.id), ["dlg.workshop#start"]);
      assert.deepEqual(flagLedger(index, "has_oil"), [oil]);
      assert.deepEqual(flagLedger(index, "beacon.has_oil"), [oil]);
      assert.throws(() => flagLedger(index, "nope"), code("unknown-flag"));
    });

    test("the simulator shows locked choices with the missing flag and walks the found path", () => {
      const model = buildPathModel(index);
      const start = resolveStart(model);
      let state = initialState(model, start);
      const workshop = actionsFor(model, state).find((action) => action.to === "dlg.workshop#start");
      state = applyAction(model, state, workshop);
      assert.ok(state.active.includes("quest.light_beacon"));
      const light = actionsFor(model, state).find((action) => action.text === "Light the beacon.");
      assert.equal(light.available, false);
      assert.deepEqual(light.missing, [{ kind: "flag", flag: "beacon.has_oil", ref: "has_oil", need: true, have: false }]);
      assert.throws(() => applyAction(model, state, light), (error) => code("locked")(error) && /beacon\.has_oil = true/.test(error.message));
      const broken = actionsFor(model, state).find((action) => action.ref === "dlg.log#missing");
      assert.equal(broken.broken, true);
      assert.throws(() => applyAction(model, state, broken), /dlg\.log#missing does not exist/);
      // With the preset the same choice opens.
      let oiled = initialState(model, start, parseFlagPreset(index, "has_oil=true"));
      oiled = applyAction(model, oiled, actionsFor(model, oiled).find((action) => action.to === "dlg.workshop#start"));
      const open = actionsFor(model, oiled).find((action) => action.text === "Light the beacon.");
      assert.equal(open.available, true);
      assert.equal(applyAction(model, oiled, open).node, "dlg.workshop#lit");
    });

    test("the search limit stops a run and marks it limited", () => {
      const result = findPath(index, { to: LIT, limit: 2 });
      assert.equal(result.found, false);
      assert.equal(result.limited, true);
    });
  });
}

test("vs story path --json equals GET /path JSON (minus seq)", async (t) => {
  const repo = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "b7-parity-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", repo]);
  fs.cpSync(fixtureStudio, path.join(repo, "studio"), { recursive: true });
  const key = path.basename(repo).toLowerCase();
  async function cli(args) {
    let stdout = "";
    const status = await commandStory(["path", ...args, "--json"], { cwd: repo, out: (value) => { stdout += value; }, err: () => {} });
    return { status, body: JSON.parse(stdout) };
  }
  async function api(params) {
    try {
      const { seq, ...body } = await studioRequest({
        key, action: "path", query: new URLSearchParams(params), resolve: async () => ({ repoPath: repo }),
        read: async () => ({}), signal: new AbortController().signal,
      });
      assert.equal(typeof seq, "string");
      return body;
    } catch (error) {
      return { error: error.message, code: error.pathCode, status: error.status };
    }
  }
  const cases = [
    [["--to", LIT], { to: LIT }, 1],
    [["--to", LIT, "--flags", "has_oil=true"], { to: LIT, flags: "has_oil=true" }, 0],
    [["--to", LIT, "--flags", "beacon.has_oil=true", "--from", "dlg.workshop"], { to: LIT, flags: "beacon.has_oil=true", from: "dlg.workshop" }, 0],
    [["--to", "quest.repair_lens#repaired"], { to: "quest.repair_lens#repaired" }, 1],
  ];
  for (const [args, params, status] of cases) {
    const fromCli = await cli(args);
    assert.equal(fromCli.status, status, args.join(" "));
    assert.deepEqual(await api(params), fromCli.body, args.join(" "));
  }
  for (const [args, params] of [[["--to", "dlg.log#missing"], { to: "dlg.log#missing" }], [["--to", LIT, "--flags", "has_oil=1"], { to: LIT, flags: "has_oil=1" }]]) {
    const fromCli = await cli(args);
    assert.equal(fromCli.status, 1);
    assert.deepEqual(await api(params), { ...fromCli.body, status: 400 });
  }
});
