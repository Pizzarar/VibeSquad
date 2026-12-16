import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { validateAuditFinding } from "../server/registry/audit.mjs";
import { studioAdapter } from "../server/storybook/adapters/studio.mjs";
import { runAudit, runChecks } from "../server/storybook/checks/index.mjs";

async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "studio-narrative-"));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const repo = path.join(temp, "repo");
  execFileSync("git", ["init", "-q", repo]);
  await fs.cp(new URL("./fixtures/story/studio/", import.meta.url), path.join(repo, "studio"), { recursive: true });
  return { repo, squad: "fixture", home: path.join(temp, "vs") };
}

async function lint(options) {
  return runAudit(await studioAdapter.load(options), studioAdapter);
}

async function edit(options, file, update) {
  const target = path.join(options.repo, "studio", file);
  await fs.writeFile(target, update(await fs.readFile(target, "utf8")));
}

test("Studio findings match the planted violations exactly and use the shared audit shape", async (t) => {
  const options = await fixture(t);
  const index = await studioAdapter.load(options);
  const findings = await runChecks(index, studioAdapter);
  const manifest = parse(await fs.readFile(new URL("./fixtures/story/violations.yaml", import.meta.url), "utf8"));
  assert.deepEqual(
    findings.map((f) => [f.rule, f.location.file, f.subject.id]).sort(),
    manifest.violations.map((v) => [v.rule, v.file, v.subject]).sort(),
  );
  assert.deepEqual(await runAudit(index, studioAdapter, { findings }), findings);
  assert.equal(new Set(findings.map(({ id }) => id)).size, findings.length);
  for (const finding of findings) {
    assert.deepEqual(validateAuditFinding(finding), { ok: true, errors: [] });
    assert.equal(finding.dismissed, null);
    assert.equal(finding.confidence, "deterministic");
    assert.equal(finding.deepLink, "?" + new URLSearchParams({
      squad: "fixture", ws: "storybook", node: finding.subject.id,
    }));
  }
  assert.deepEqual(await lint(options), findings);
  await edit(options, "entities/loc/beacon.yaml", (yaml) => "# Extra comment\n" + yaml);
  await edit(options, "narrative/dialogue/arrival.yaml", (yaml) => "# New header\n" + yaml.replace("Mind the tide.", "Watch the tide."));
  assert.deepEqual(await lint(options), findings);
});

test("a valid dismissal attaches by ID and an invalid dismissal yields a schema finding", async (t) => {
  const options = await fixture(t);
  const initial = await lint(options);
  const finding = initial.find(({ rule }) => rule === "NAR001");
  const dismissal = { by: "reviewer", at: "2026-12-15T20:00:00Z", reason: "Intentional pause" };
  await fs.writeFile(path.join(options.repo, "studio/findings/dismissed", finding.id + ".yaml"),
    "schemaVersion: 1\n" + Object.entries(dismissal).map(([key, value]) => key + ": " + JSON.stringify(value)).join("\n"));
  assert.deepEqual(await lint(options), initial.map((f) => f.id === finding.id ? { ...f, dismissed: dismissal } : f));
  await edit(options, "findings/dismissed/" + finding.id + ".yaml", (yaml) => yaml.replace(dismissal.at, "2026-13-45T99:99:99Z"));
  const invalid = await lint(options);
  assert.ok(invalid.some((f) => f.rule === "NAR010" && f.location.file.endsWith(finding.id + ".yaml") && f.location.pointer === "/at"));
  assert.equal(invalid.find((f) => f.id === finding.id).dismissed, null);
});

test("outcomes use a fixed point over reachable node, choice, and outcome writes", async (t) => {
  const options = await fixture(t);
  await edit(options, "narrative/flags/beacon.yaml", (yaml) => yaml + "  blocked: { type: bool, default: false }\n");
  await edit(options, "narrative/dialogue/arrival.yaml", (yaml) => yaml.replace(
    "        to: wander",
    "        to: wander\n        requires: { flags: { inspected_bench: true } }",
  ).replace("    text: Mind the tide.", "    text: Mind the tide.\n    sets: { tide_level: 1 }")
    .replace("    text: The fog is coming in.", "    text: The fog is coming in.\n    sets: { blocked: true }"));
  await edit(options, "narrative/quests/light_beacon.yaml", (yaml) => yaml.replace(
    "requires: { flags: { has_oil: true } }",
    "requires: { flags: { has_oil: true, inspected_bench: false } }",
  ).replace("  - id: unlit", [
    "  - id: unlit",
    "    requires: { flags: { tide_level: 1 } }",
    "    sets: { has_oil: true }",
    "  - id: impossible",
    "    requires: { flags: { blocked: true } }",
  ].join("\n")));
  const findings = await lint(options);
  assert.deepEqual(findings.filter(({ rule }) => rule === "NAR009").map(({ subject }) => subject.id),
    ["quest.light_beacon#impossible"]);
});

test("step-only flag gates leave quest outcomes reachable", async (t) => {
  const options = await fixture(t);
  await edit(options, "narrative/flags/beacon.yaml", (yaml) => yaml
    + "  a: { type: bool, default: false }\n  n: { type: int, default: 0 }\n");
  await edit(options, "narrative/dialogue/arrival.yaml", (yaml) =>
    yaml.replace("    text: The beacon has gone dark.", "    text: The beacon has gone dark.\n    sets: { a: true, n: 1 }"));
  await edit(options, "narrative/quests/light_beacon.yaml", (yaml) => yaml.slice(0, yaml.indexOf("steps:")) + [
    "steps:",
    "  - id: start",
    "    text: Start the quest.",
    "    completeWhen: { flags: { a: true } }",
    "  - id: count",
    "    text: Count to five.",
    "    completeWhen: { flags: { n: 5 } }",
    "outcomes:",
    "  - id: done",
    "  - id: abandon",
  ].join("\n") + "\n");
  const findings = (await lint(options)).filter(({ rule }) => rule === "NAR009");
  assert.deepEqual(findings.map(({ subject, location }) => [subject.kind, subject.id, location.pointer]),
    [["quest-step", "quest.light_beacon#count", "/steps/1"]]);
});

test("cross-tree goto reaches the target and its successors", async (t) => {
  const options = await fixture(t);
  await edit(options, "narrative/dialogue/lens.yaml", (yaml) => yaml.replace("dlg.log#start", "dlg.arrival#aside"));
  await edit(options, "narrative/dialogue/arrival.yaml", (yaml) => yaml.replace(
    "    text: The fog is coming in.\n    end: true",
    "    text: The fog is coming in.\n    goto: outro\n  outro: { end: true }",
  ));
  const findings = await lint(options);
  assert.deepEqual(findings.filter(({ rule }) => rule === "NAR002"), []);
});

test("an empty authored ID still produces a valid audit subject", async (t) => {
  const options = await fixture(t);
  await edit(options, "narrative/dialogue/old_signal.yaml", (yaml) =>
    yaml.replace("schemaVersion: 99", "schemaVersion: 1").replace("id: dlg.old_signal", 'id: ""'));
  const findings = (await lint(options)).filter(({ rule, location }) =>
    rule === "NAR010" && location.file.endsWith("/old_signal.yaml"));
  assert.ok(findings.some(({ location }) => location.pointer === "/id"));
  for (const finding of findings) {
    assert.equal(finding.subject.id, finding.location.file);
    assert.deepEqual(validateAuditFinding(finding), { ok: true, errors: [] });
  }
});

test("studio hygiene requires .gdignore and reports nested cache files", async (t) => {
  const options = await fixture(t);
  const studio = path.join(options.repo, "studio");
  await fs.unlink(path.join(studio, ".gdignore"));
  await fs.mkdir(path.join(studio, "entities", "cache"));
  await fs.writeFile(path.join(studio, "entities", "cache", "beacon.yaml"),
    "schemaVersion: 1\nid: cache.beacon\ntype: cache\nname: Beacon\n");
  await fs.mkdir(path.join(studio, ".cache"));
  await fs.writeFile(path.join(studio, ".cache", "snapshot.json"), "{}\n");
  assert.deepEqual((await lint(options)).filter(({ rule }) => rule === "NAR012").map(({ subject }) => subject.id),
    ["studio/.cache/snapshot.json", "studio/.gdignore", "studio/index.json"]);
});
