import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// Add data before the registry builds its frozen indexes. The same module
// instance reaches the router, review rule, limits reader and runner.
const fixture = registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/server/provider-registry.mjs")) return result;
    const source = String(result.source)
      .replace("export const MODEL_FAMILIES = deepFreeze({", `$&
        forge: { label: "Forge", routes: ["acme"], match: /^forge-/ },`)
      .replace("export const PROVIDERS = deepFreeze({", `$&
        acme: {
          family: "forge", label: "Acme", adapter: "acp", cli: "acme", turnCap: 7,
          modes: [["safe", "Safe", ""]],
          models: [{ id: "forge-one", family: "forge", pool: "acme", priceRef: "plan",
            retireDate: null, status: "active", source: "fixture", bestRoles: roles(["*", "mid", "medium"]) }],
        },`)
      .replace("export const ROUTE_POOLS = deepFreeze({", `$&
        "acme-extra": { runner: "acme", family: "forge", keys: ["acme/extra"] },`);
    return { ...result, source };
  },
});
const { PROVIDER_IDS, DEFAULT_TIER_LADDER } = await import("../server/provider-registry.mjs");
fixture.deregister();
const { legacyRouteMeta, roleSpawnProfile, roleSpawnConfig, runnerProviderOf } = await import("../server/spawn-route.mjs");
const { ROLE_TABLE, LEGACY_ROUTES, routeProviderFamily } = await import("../server/role-route.mjs");
const { usageFromLimits } = await import("../server/limits-read.mjs");
const { PROVIDER_DISPLAY_NAME } = await import("../server/spawn-reason.mjs");
const { providerFamily, DEFAULT_TURN_CAPS } = await import("../runner/runner.mjs");
const dir = mkdtempSync(join(tmpdir(), "router-registry-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const profilesPath = join(dir, "empty.json");
const ladder = DEFAULT_TIER_LADDER;
const pools = Object.keys(ladder);

test("a new active registry family spawns, reviews, spills in both directions and reports pool usage", () => {
  const spawn = roleSpawnConfig("implement", { profilesPath, prefer: "acme" });
  assert.equal(spawn.spawnCfg.provider, "acme");
  assert.equal(spawn.spawnCfg.model, "forge-one");
  assert.equal(spawn.spawnCfg.modeId, "safe");
  const caps = pools.filter(id => id !== "acme");
  const via = roleSpawnProfile("review", { profilesPath, ladder, caps, writerFamilies: ["codex"] });
  assert.equal(via.route.provider, "acme");
  assert.equal(via.route.reason, "failover");
  assert.equal(via.reviewWaits, undefined);
  const own = roleSpawnProfile("review", { profilesPath, ladder, writerFamilies: ["forge"] });
  assert.ok(own.profile);
  assert.ok(!own.route.walk.includes("acme"));
  for (const pressure of [{ caps: ["acme"] }, { softCaps: ["acme"] }]) {
    const out = roleSpawnProfile("implement", { profilesPath, ladder, prefer: "acme", ...pressure });
    assert.notEqual(out.route.provider, "acme");
    assert.deepEqual(out.route.skipped, ["acme"]);
  }
  assert.equal(providerFamily("acme"), "forge");
  assert.equal(DEFAULT_TURN_CAPS.forge, 7);
  assert.equal(PROVIDER_DISPLAY_NAME.acme, "Acme");
  assert.equal(PROVIDER_DISPLAY_NAME.codex, "Codex");
  assert.equal(usageFromLimits([{ provider: "acme/extra", usedPct: 51, at: new Date().toISOString() }])[0].id, "acme-extra");
});

test("disabling each runner excludes it and its hosted pools even from all-capped walks", () => {
  for (const id of PROVIDER_IDS) {
    const path = join(dir, id + ".json");
    writeFileSync(path, JSON.stringify({ providers: { disabled: [id] } }));
    for (const role of Object.keys(ROLE_TABLE)) {
      for (const stakes of ["normal", "mechanical", "tierA-invariant", "tierA-security"]) {
        for (const caps of [[], pools]) {
          const hit = roleSpawnProfile(role, { profilesPath: path, ladder, prefer: id, stakes, caps });
          if (!hit?.route) continue;
          assert.notEqual(hit.profile.provider, id);
          assert.ok(hit.route.walk.every(p => runnerProviderOf(p) !== id), JSON.stringify(hit.route));
          if (id === "claude") assert.ok(!hit.route.walk.includes("agy-claude"));
        }
      }
    }
    for (const name of Object.keys(LEGACY_ROUTES)) {
      const { route } = legacyRouteMeta(name, { profilesPath: path, stakesLadder: {} });
      assert.ok(route.walk.every(p => runnerProviderOf(p) !== id), name);
    }
    const fallback = roleSpawnConfig("implement", { profilesPath: path, prefer: id });
    assert.ok(fallback);
    assert.notEqual(fallback.spawnCfg.provider, id);
  }
});

test("an entirely disabled independent chain still allows an eligible Tier A cross-line review", () => {
  const path = join(dir, "cross.json");
  writeFileSync(path, JSON.stringify({ providers: { disabled: PROVIDER_IDS.filter(p => p !== "claude") } }));
  const options = { profilesPath: path, ladder, writerFamilies: ["claude"], stakes: "tierA-invariant" };
  const wait = roleSpawnProfile("review", options);
  assert.equal(wait.reviewWaits.kind, "disabled");
  assert.equal(wait.profile, null);
  const cross = roleSpawnProfile("review", {
    ...options, crossLines: { claude: { models: ["sonnet"], modelsKnown: true, records: [["sonnet"]] } },
  });
  assert.equal(cross.route.crossLine.reviewer, "opus");
  assert.equal(cross.route.crossLine.mode, "cross");
});

test("model-only GPT override is explicit and keeps the review pin when capped", () => {
  assert.equal(routeProviderFamily("claude-sonnet-5-5-low"), "agy-claude");
  const override = { model: "gpt-6.2-sol" };
  const active = roleSpawnProfile("review", { profilesPath, ladder, override });
  assert.equal(active.route.provider, "codex");
  assert.equal(active.route.reason, "explicit");
  const hit = roleSpawnProfile("review", { profilesPath, ladder, override, caps: ["codex"] });
  assert.equal(hit.route.provider, "codex");
  assert.equal(hit.route.model, override.model);
  assert.equal(hit.override.refused, true);
});

test("P2 routing code does not branch on literal providers", () => {
  for (const file of ["server/role-route", "server/spawn-route", "server/stakes-ladder", "server/route-override",
    "server/spawn-reason", "server/limits-read", "runner/measure", "runner/runner"]) {
    let code = readFileSync(new URL("../" + file + ".mjs", import.meta.url), "utf8");
    if (file === "runner/runner") {
      code = ["providerFamily", "turnCapsFromEnv", "familyTurnCaps"].map(name =>
        code.match(new RegExp("function " + name + "[^]*?\\n}"))[0]).join("\n");
    }
    assert.doesNotMatch(code, /[!=]==?\s*["'](?:claude|gemini|codex|opencode|agy|antigravity(?:-cli)?)["']/, file);
  }
});
