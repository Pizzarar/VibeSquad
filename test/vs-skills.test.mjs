import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { injectedPrefix } from "../server/hooks/agent-duties.ts";
import { formatSkillIndex, getSkill, listSkills, preflightSkill } from "../server/vs-skills.mjs";

const name = "conference-critique";
const preferredModel = "grok-sub/grok-4.7";

test("built-in recipe is discovered and overrides use frontmatter name, home last", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "vs-skill-repo-"));
  const vibesquadHome = mkdtempSync(join(tmpdir(), "vs-skill-home-"));
  const opts = { repoRoot, vibesquadHome };
  assert.match(getSkill(name, opts).body, /vs:conference/);
  for (const [dir, body] of [[join(repoRoot, ".vibesquad", "skills"), "repo"], [join(vibesquadHome, "skills"), "home"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "different-filename.md"),
      `---\nname: ${name}\ntrigger: Override\ncapabilities: conference-seats, future\n---\n${body}\n`);
    assert.equal(getSkill(name, opts).body, body);
    assert.deepEqual(listSkills(opts).map(skill => skill.name), [name]);
  }
  assert.deepEqual(getSkill(name, opts).capabilities, ["conference-seats", "future"]);
  assert.equal(getSkill("../missing", opts), null);
});

test("symlinked skills directory or ancestor pointing outside its root is skipped", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "vs-skill-sym-repo-"));
  const vibesquadHome = mkdtempSync(join(tmpdir(), "vs-skill-sym-home-"));
  const outside = mkdtempSync(join(tmpdir(), "vs-skill-outside-"));
  writeFileSync(join(outside, "evil.md"),
    "---\nname: evil-skill\ntrigger: Escaped\n---\nevil body\n");

  mkdirSync(join(repoRoot, ".vibesquad"), { recursive: true });
  symlinkSync(outside, join(repoRoot, ".vibesquad", "skills"), "dir");
  symlinkSync(outside, join(vibesquadHome, "skills"), "dir");

  const skills = listSkills({ repoRoot, vibesquadHome });
  assert.equal(skills.some(skill => skill.name === "evil-skill"), false);
  assert.deepEqual(skills.map(skill => skill.name), [name]);
});

test("live Conference eligibility controls the preferred and fallback order", async () => {
  const skill = getSkill(name);
  const base = {
    platform: "linux", disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true,
    usageProviders: [], guestCliVersion: () => "codex-cli 0.177.3",
  };
  for (const [opts, reason] of [
    [base, undefined],
    [{ ...base, cappedProviders: ["grok-sub"] }, "capped"],
    [{ ...base, disabledProviders: ["grok-sub"] }, "disabled"],
  ]) {
    const check = (await preflightSkill(skill, opts))["conference-seats"];
    assert.equal(check.preferred.model, preferredModel);
    assert.equal(check.preferred.available, !reason);
    assert.equal(check.preferred.reason, reason);
    assert.ok(check.fallbackSeats.length);
    assert.ok(check.recommendedSeats.every(seat => seat.available));
    assert.equal(check.recommendedSeats[0].model, reason ? check.fallbackSeats[0].model : preferredModel);
    assert.ok(check.fallbackSeats.every(seat => seat.model !== preferredModel));
  }
  const off = (await preflightSkill(skill, {
    providers: { example: { models: [{ id: preferredModel, pool: skill.preferred, status: "off" }] } },
  }))["conference-seats"];
  assert.deepEqual(off.preferred, { provider: "example", model: preferredModel, available: false, reason: "off" });
  const none = (await preflightSkill(skill, { providers: {} }))["conference-seats"];
  assert.equal(none.available, false);
  assert.deepEqual(none.recommendedSeats, []);
});

test("CLI lists and shows the recipe with live preflight in one invocation", (t) => {
  function cli(...args) {
    const start = performance.now();
    const result = spawnSync(process.execPath, ["cli/vs.mjs", "skill", ...args], {
      encoding: "utf8", timeout: 5_000,
    });
    t.diagnostic(`vs skill ${args.join(" ")}: ${(performance.now() - start).toFixed(1)} ms`);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const [skill] = cli("list", "--json");
  assert.equal(skill.name, name);
  assert.equal(skill.body, undefined);
  const show = cli("show", name, "--json");
  assert.match(show.body, /vs:conference/);
  assert.equal(show.preflight["conference-seats"].preferred.model, preferredModel);
  assert.equal(cli("show", name, "--no-check", "--json").preflight, null);
});

test("lead and Buddy get only the compact index, within 250 UTF-8 bytes including separators", () => {
  const index = formatSkillIndex(listSkills());
  assert.match(index, /conference-critique .*\[conference-seats\]/);
  assert.ok(Buffer.byteLength("\n\n" + index) < 250);
  for (const role of ["lead", "brainstorm"]) {
    const prefix = injectedPrefix(role, process.cwd());
    assert.ok(prefix.includes(index));
    assert.ok(!prefix.includes(getSkill(name).body));
  }
  assert.ok(!injectedPrefix("worker", process.cwd()).includes(index));
  const crowded = listSkills().concat(Array.from({ length: 20 }, (_, i) => ({
    name: `extra-${i}`, trigger: "🌐".repeat(30), capabilities: [],
  })));
  assert.ok(Buffer.byteLength("\n\n" + formatSkillIndex(crowded)) < 250);
  assert.match(formatSkillIndex(crowded), /vs skill list/);
});
