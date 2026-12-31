import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const hour = 3600_000;
const since = "2026-12-10T00:00:00.000Z";
const task = "fixture-drift";
const key = "GEMINI_CHEAP_MODEL";
const marker = { for: task, since };

// Inject a temporary pin into the registry before lookup and routing indexes are built.
const fixture = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/server/provider-registry.mjs")) return result;
    const rowKey = `key: "${key}",`;
    const source = String(result.source);
    assert.ok(source.includes(rowKey));
    return { ...result, source: source.replace(rowKey, `${rowKey} workaround: ${JSON.stringify(marker)},`) };
  },
});
const { modelRowByKey, validateModelRegistry } = await import("../server/provider-registry.mjs");
fixture.deregister();
const { readDriftState, runDriftCheck } = await import("../server/model-drift.mjs");
const { roleSpawnConfig, routeMetricText } = await import("../server/spawn-route.mjs");

const row = modelRowByKey(key);
const stateKey = `${key}|workaround-ttl`;

function scenario(t) {
  const dir = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "workaround-ttl-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "drift.json");
  const logged = [];
  const now = (age) => Date.parse(since) + age * hour;
  return {
    dir, file, logged,
    tick: (age, rows = [row]) => runDriftCheck({
      file, rows, researchDir: dir, now: now(age),
      probe: async () => { throw new Error("catalog unavailable"); },
      log: (entry) => logged.push(entry),
      queueResearch: async () => assert.fail("TTL alerts should reuse existing research"),
    }),
    routeLine: (age) => {
      const { spawnCfg } = roleSpawnConfig("pre-check", {
        profilesPath: path.join(dir, "profiles.json"),
        override: { provider: row.provider, model: row.routeId },
      });
      assert.equal(spawnCfg.model, row.routeId);
      return routeMetricText({ model: spawnCfg.model, reason: "default" }, { now: now(age) });
    },
  };
}

test("TTL alerts once per temporary pin, with a matching route log only after 48h", async (t) => {
  const s = scenario(t);
  for (const age of [47, 48]) {
    assert.deepEqual((await s.tick(age)).raised, []);
    assert.doesNotMatch(s.routeLine(age), /workaround-overdue/);
  }
  assert.equal((await s.tick(49)).raised.length, 1);
  assert.equal(s.logged[0].type, "blocker");
  assert.equal(s.logged[0].do, "extend 48h");
  assert.deepEqual(Object.keys(readDriftState(s.file).raised), [stateKey]);
  assert.deepEqual(readDriftState(s.file).off, {});
  assert.match(s.routeLine(49), / workaround-overdue$/);
  assert.deepEqual((await s.tick(50)).raised, []);
  assert.equal(s.logged.length, 1);

  const extended = { ...row, workaround: { ...marker, since: new Date(Date.parse(since) + 50 * hour).toISOString() } };
  assert.deepEqual((await s.tick(51, [extended])).raised, []);
  assert.equal((await s.tick(99, [extended])).raised.length, 1);
});

test("TTL alert leans toward the replacement named for its workaround", async (t) => {
  const s = scenario(t);
  fs.writeFileSync(path.join(s.dir, "MODEL_RESEARCH_1213.md"), [
    "- Workaround `unrelated-drift` → `unrelated-model`",
    `- Workaround \`${task}\` → \`vendor/researched-model\``,
  ].join("\n"));
  assert.equal((await s.tick(49)).raised[0].do, "swap to vendor/researched-model");
});

test("registry validator rejects malformed markers and unmarked model-ids comments", () => {
  const modelIdsSource = fs.readFileSync(new URL("../server/model-ids.mjs", import.meta.url), "utf8")
    .replace(`export const ${key} =`, `// workaround: temporary pin\nexport const ${key} =`);
  const run = (rows) => validateModelRegistry({ rows, modelIdsSource, priceFor: () => true, ladder: {}, chains: {}, tiers: {} });
  assert.deepEqual(run([row]), []);
  const { workaround, ...unmarked } = row;
  assert.match(run([unmarked]).join("\n"), /model-ids\.mjs:\d+: workaround comment needs a matching registry marker/);
  for (const bad of [undefined, null, [], { ...workaround, for: " " }, { ...workaround, since: "2026-12-10" }, { ...workaround, since: "2026-02-30T00:00:00Z" }]) {
    assert.match(run([{ ...row, workaround: bad }]).join("\n"), /valid ISO since timestamp/);
  }
});
