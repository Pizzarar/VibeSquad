import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runStudioScenario } from "../scripts/studio-scheduler-scenarios.mjs";
import { assertKeepDirSafe, realRegistryPaths, registryFingerprints, resolveFsAlias } from "../scripts/studio-scenario-guard.mjs";

const execFileAsync = promisify(execFile);
const soakScript = fileURLToPath(new URL("../scripts/studio-scheduler-soak.mjs", import.meta.url));

test("1h: two authorized Deliver promises transfer one slot on block and resume from the saved checkpoint",
  () => runStudioScenario("1h"));

test("3h: five projects account for every promise across preemption, Explore stops, handoffs and restarts",
  () => runStudioScenario("3h"));

test("lifecycle: project switches, tangent capture, unanswered questions, Park and Hold here preserve position",
  () => runStudioScenario("lifecycle"));

test("pilot: @mod one-chat flip with forced Reject back to classic loses no work and leaves the sibling lane untouched", async () => {
  const result = await runStudioScenario("pilot");
  // Fixture-only timing; production rollback latency is not claimed here (W2-3 drill).
  assert.equal(typeof result.fixtureRollbackMs, "number");
  assert.equal("rollbackMs" in result, false);
  assert.match(result.productionRollbackTiming, /W2-3 drill/);
  assert.equal(result.reprimes, 1);
  assert.equal(result.lostWork, 0);
  assert.equal(result.realRegistryWrites, 0);
  assert.ok(result.realRegistriesChecked >= 1);
  assert.equal(result.restartsReconciled, 0);
  assert.equal(result.promisesAccounted, result.promisesStarted);
  assert.equal(result.leakedSlots, 0);
});

test("keepDir preserves scenario fixture state and rejects a non-empty directory", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-keep-"));
  const keepDir = join(parent, "run");
  const originalTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  try {
    const result = await runStudioScenario("1h", { keepDir });
    assert.equal(result.homeDir, resolve(keepDir));
    await access(join(keepDir, "teams.json"));
    await access(join(keepDir, "studio-scheduler", "state.json"));
    assert.equal(process.env.VIBESQUAD_TEAMS_FILE, originalTeamsFile);

    const nonEmpty = join(parent, "non-empty");
    await runStudioScenario("1h", { keepDir: nonEmpty });
    await assert.rejects(() => runStudioScenario("1h", { keepDir: nonEmpty }), /empty directory/);
  } finally {
    if (originalTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = originalTeamsFile;
    await rm(parent, { recursive: true, force: true });
  }
});

test("soak CLI --keep-dir validates the root and creates per-scenario subdirectories", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-soak-keep-"));
  try {
    const emptyRoot = join(parent, "empty-root");
    const { stdout } = await execFileAsync(process.execPath,
      [soakScript, "--scenario", "all", "--keep-dir", emptyRoot, "--json"], { cwd: resolve(parent) });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.status, "PASS");
    assert.deepEqual((await readdir(emptyRoot)).sort(), ["1h", "3h", "lifecycle"]);
    await access(join(emptyRoot, "1h", "teams.json"));
    await access(join(emptyRoot, "3h", "teams.json"));
    await access(join(emptyRoot, "lifecycle", "teams.json"));

    const nonEmptyRoot = join(parent, "non-empty-root");
    await runStudioScenario("1h", { keepDir: nonEmptyRoot });
    const before = (await readdir(nonEmptyRoot)).sort();
    await assert.rejects(
      () => execFileAsync(process.execPath,
        [soakScript, "--scenario", "all", "--keep-dir", nonEmptyRoot, "--json"], { cwd: resolve(parent) }),
      error => error.code !== 0 && /--keep-dir must be an empty directory/.test(error.stderr));
    assert.deepEqual((await readdir(nonEmptyRoot)).sort(), before);
    for (const name of ["1h", "3h", "lifecycle"]) assert.equal(before.includes(name), false);

    await assert.rejects(
      () => execFileAsync(process.execPath,
        [soakScript, "--keep-dir", "   "], { cwd: resolve(parent) }),
      error => error.code !== 0 && /--keep-dir must not be empty/.test(error.stderr));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("keepDir refuses the configured registry's directory or any parent of a real VS home, before creating anything", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-guard-"));
  const saved = { file: process.env.VIBESQUAD_TEAMS_FILE, home: process.env.VIBESQUAD_HOME };
  try {
    // Configured registry is absent and its directory is empty: the probe that used to create it and still PASS.
    const regDir = join(parent, "reg");
    const configured = join(regDir, "teams.json");
    process.env.VIBESQUAD_TEAMS_FILE = configured;
    await assert.rejects(() => runStudioScenario("pilot", { keepDir: regDir }), /must not contain or equal a real VibeSquad/);
    await assert.rejects(() => runStudioScenario("pilot", { keepDir: parent }), /must not contain or equal a real VibeSquad/);
    await assert.rejects(access(configured));
    await assert.rejects(access(regDir));
    delete process.env.VIBESQUAD_TEAMS_FILE;

    const home = join(parent, "home");
    process.env.VIBESQUAD_HOME = home;
    await assert.rejects(() => runStudioScenario("1h", { keepDir: home }), /must not contain or equal/);
    await assert.rejects(() => runStudioScenario("1h", { keepDir: parent }), /must not contain or equal/);
    await assert.rejects(access(home));
  } finally {
    for (const [k, v] of [["VIBESQUAD_TEAMS_FILE", saved.file], ["VIBESQUAD_HOME", saved.home]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await rm(parent, { recursive: true, force: true });
  }
});

test("real-registry baseline taken before setup counts creation and touch as writes", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-baseline-"));
  try {
    const configured = join(parent, "real", "teams.json");
    const realEnv = { VIBESQUAD_TEAMS_FILE: configured, VIBESQUAD_HOME: join(parent, "real-home") };
    // Created after the caller's baseline: a write.
    const absent = await registryFingerprints(realRegistryPaths(realEnv));
    await mkdir(join(parent, "real"), { recursive: true });
    await writeFile(configured, "{\"teams\":[]}");
    await assert.rejects(() => runStudioScenario("pilot", { realEnv, realBefore: absent }), /real registry written/);
    // Same bytes, new mtime: a write.
    const present = await registryFingerprints(realRegistryPaths(realEnv));
    const { mtime } = await stat(configured);
    await utimes(configured, mtime, new Date(mtime.getTime() + 5000));
    await assert.rejects(() => runStudioScenario("pilot", { realEnv, realBefore: present }), /real registry written/);
    // Untouched: passes and reports every configured path checked.
    const result = await runStudioScenario("pilot", { realEnv });
    assert.equal(result.realRegistryWrites, 0);
    assert.equal(result.realRegistriesChecked, 3);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("soak CLI refuses a --keep-dir that is the operator-configured registry's directory (checked before hermetic env)", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-soak-guard-"));
  try {
    const regDir = join(parent, "reg");
    await assert.rejects(
      () => execFileAsync(process.execPath, [soakScript, "--scenario", "pilot", "--keep-dir", regDir, "--json"],
        { cwd: resolve(parent), env: { ...process.env, VIBESQUAD_TEAMS_FILE: join(regDir, "teams.json") } }),
      error => error.code !== 0 && /must not contain or equal a real VibeSquad/.test(error.stderr));
    await assert.rejects(access(regDir));
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("keepDir refuses symlink aliases of the registry dir or its parent, including a custom registry filename", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-alias-"));
  const saved = process.env.VIBESQUAD_TEAMS_FILE;
  try {
    const regDir = join(parent, "reg");
    await mkdir(regDir);
    const links = join(parent, "links");
    await mkdir(links);
    const toRegDir = join(links, "to-reg");
    const toParent = join(links, "to-parent");
    const dangling = join(links, "to-missing");
    await symlink(regDir, toRegDir);
    await symlink(parent, toParent);
    await symlink(join(regDir, "not-yet"), dangling);
    for (const file of ["teams.json", "custom-registry.json"]) {
      const configured = join(regDir, file);
      process.env.VIBESQUAD_TEAMS_FILE = configured;
      for (const keepDir of [toRegDir, toParent, join(toParent, "reg"), regDir, parent]) {
        await assert.rejects(() => runStudioScenario("pilot", { keepDir }), /must not contain or equal a real VibeSquad/,
          `${file} via ${keepDir}`);
      }
      assert.throws(() => assertKeepDirSafe(dangling, [{ VIBESQUAD_TEAMS_FILE: join(regDir, "not-yet", file) }]),
        /must not contain or equal/);
      assert.deepEqual(await readdir(regDir), [], `nothing written into the registry dir (${file})`);
    }
    // A symlinked registry path is resolved too: keep dir at the real location is refused.
    process.env.VIBESQUAD_TEAMS_FILE = join(toRegDir, "custom-registry.json");
    await assert.rejects(() => runStudioScenario("pilot", { keepDir: regDir }), /must not contain or equal/);
    assert.equal(resolveFsAlias(join(toParent, "reg", "missing", "x.json")), join(resolveFsAlias(regDir), "missing", "x.json"));
    // An unrelated symlinked keep dir still works.
    const other = join(parent, "other");
    await mkdir(other);
    await symlink(other, join(links, "to-other"));
    const result = await runStudioScenario("1h", { keepDir: join(links, "to-other") });
    await access(join(other, "teams.json"));
    assert.equal(result.realRegistryWrites, 0);
  } finally {
    if (saved === undefined) delete process.env.VIBESQUAD_TEAMS_FILE; else process.env.VIBESQUAD_TEAMS_FILE = saved;
    await rm(parent, { recursive: true, force: true });
  }
});

test("keepDir guard resolves symlink chains with \"..\" in a link target the way the OS does", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-chain-"));
  try {
    const physical = join(parent, "physical");
    const regDir = join(physical, "Registry");
    await mkdir(join(physical, "x"), { recursive: true });
    await mkdir(regDir);
    await symlink(join(physical, "x"), join(parent, "sub"));
    // Lexically "sub/../Registry" is <parent>/Registry; the kernel follows sub first and lands in physical/Registry.
    await symlink("sub/../Registry", join(parent, "chain"));
    const env = [{ VIBESQUAD_TEAMS_FILE: join(regDir, "custom.json") }];
    assert.equal(resolveFsAlias(join(parent, "chain")), resolveFsAlias(regDir));
    assert.equal(resolveFsAlias(`${parent}/sub/../Registry/new.json`), join(resolveFsAlias(regDir), "new.json"));
    assert.throws(() => assertKeepDirSafe(join(parent, "chain"), env), /must not contain or equal/);
    for (const keepDir of [`${parent}/sub/../Registry`, `${parent}/sub/..`]) {
      assert.throws(() => assertKeepDirSafe(keepDir, env), /must not contain "\.\." segments/, keepDir);
    }
    // The configured registry reached through the chain refuses its real location as a keep dir.
    assert.throws(() => assertKeepDirSafe(regDir, [{ VIBESQUAD_TEAMS_FILE: `${parent}/sub/../Registry/custom.json` }]),
      /must not contain or equal/);
    assert.throws(() => assertKeepDirSafe(regDir, [{ VIBESQUAD_TEAMS_FILE: join(parent, "chain", "custom.json") }]),
      /must not contain or equal/);
    // ".." below a segment that does not exist yet is refused outright.
    assert.throws(() => resolveFsAlias(join(parent, "missing") + "/../x"), /non-existing/);
    assert.throws(() => assertKeepDirSafe(`${parent}/missing/../other`, env), /must not contain "\.\." segments/);
    // A dangling link whose target walks ".." through another symlink resolves the same way.
    await symlink("sub/../Registry/not-yet", join(parent, "dangle"));
    assert.equal(resolveFsAlias(join(parent, "dangle", "f.json")), join(resolveFsAlias(regDir), "not-yet", "f.json"));
    // Unrelated dir next to the chain stays allowed.
    await mkdir(join(parent, "ok"));
    assertKeepDirSafe(join(parent, "ok"), env);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("keepDir containment treats a \"..archive\" child as inside, not as a parent escape", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-scenario-dotdot-"));
  try {
    const env = [{ VIBESQUAD_TEAMS_FILE: join(parent, "..archive", "custom.json") }];
    assert.throws(() => assertKeepDirSafe(parent, env), /must not contain or equal/);
    assert.throws(() => assertKeepDirSafe(join(parent, "..archive"), env), /must not contain or equal/);
    assertKeepDirSafe(join(parent, "..archive-sibling"), env);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("soak CLI refuses a symlinked --keep-dir aliasing the registry dir with a custom filename, before writing", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-soak-alias-"));
  try {
    const regDir = join(parent, "reg");
    await mkdir(regDir);
    const alias = join(parent, "alias");
    await symlink(regDir, alias);
    for (const keepDir of [alias, join(alias, "..")]) {
      await assert.rejects(
        () => execFileAsync(process.execPath, [soakScript, "--scenario", "pilot", "--keep-dir", keepDir, "--json"],
          { cwd: resolve(parent), env: { ...process.env, VIBESQUAD_TEAMS_FILE: join(regDir, "custom-registry.json") } }),
        error => error.code !== 0 && /must not contain or equal a real VibeSquad/.test(error.stderr));
    }
    assert.deepEqual(await readdir(regDir), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("soak CLI and direct guard both refuse a raw \"..\" keep-dir before normalizing it", async () => {
  const parent = await mkdtemp(join(tmpdir(), "studio-soak-dotdot-"));
  try {
    const raw = "missing/../safe-fixture";
    assert.throws(() => assertKeepDirSafe(raw, [{}]), /must not contain "\.\." segments/);
    await assert.rejects(() => runStudioScenario("1h", { keepDir: `${parent}/${raw}` }), /must not contain "\.\." segments/);
    await assert.rejects(
      () => execFileAsync(process.execPath, [soakScript, "--scenario", "1h", "--keep-dir", raw, "--json"], { cwd: parent }),
      error => error.code !== 0 && /must not contain "\.\." segments/.test(error.stderr));
    assert.deepEqual(await readdir(parent), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("keep-dir guard refuses Windows drive-letter and backslash paths instead of resolving them (POSIX-only harness)", () => {
  for (const p of ["C:\\vs-fixture", "C:/vs-fixture", "d:", "fixtures\\run"]) {
    assert.throws(() => resolveFsAlias(p), /must be a POSIX path/, p);
    assert.throws(() => assertKeepDirSafe(p, [{}]), /must be a POSIX path/, p);
  }
});
