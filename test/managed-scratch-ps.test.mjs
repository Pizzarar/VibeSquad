// idea-2040 block A fix round 1 (Tier A review rn-68f81b1970ea, M2): the generated remote scratch PowerShell, checked
// two ways. A static guard (Windows PowerShell 5.1 safety: no case-insensitive variable collisions, no writes to automatic
// variables, `Verb-Vs*` function names, no parameter aliases like -LP, no pwsh-7-only operators) over every script the
// scratch code sends; and a real pwsh run of the packed create / list / sweep scripts against a fixture home (skipped,
// with the reason, when pwsh is missing). Rule under test: when unsure, keep the dir.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPsWrapper, encodePowerShell } from "../cli/remote.mjs";
import {
  SCRATCH_DIRT_MAX_DIRS,
  SCRATCH_MANAGED_MARKER,
  buildRemoteScratchSweepScript,
  packRemoteScript,
  parseRemoteScratchLines,
} from "../server/managed-scratch.mjs";

const PWSH = (() => {
  for (const exe of ["pwsh", "powershell"]) {
    const r = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", timeout: 60_000 });
    if (r.status === 0) return exe;
  }
  return null;
})();
const NO_PWSH = PWSH ? false : "pwsh/powershell is not on PATH, so the generated scripts cannot be run here";

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}
function cloneOf(origin, dir) {
  mkdirSync(join(dir, ".."), { recursive: true });
  git(["clone", "-q", origin, dir], join(dir, ".."));
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  return dir;
}

/** A fixture home: `<tmp>/home` is USERPROFILE (vs-scratch lives under it), `<tmp>/temp` is TEMP. */
async function withHome(fn) {
  const tmp = mkdtempSync(join(tmpdir(), "vs-2040ps-"));
  const home = join(tmp, "home");
  const temp = join(tmp, "temp");
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  try {
    return await fn({ tmp, home, temp, scratch: join(home, "vs-scratch") });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Run a script the way the default runner sends it: packed, wrapped by buildPsWrapper, then -EncodedCommand. */
function runPacked(script, { home, temp }) {
  const wrapped = buildPsWrapper(packRemoteScript(script), { pidFileName: "vs-remote-test.pid" });
  const r = spawnSync(PWSH, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(wrapped)], {
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, USERPROFILE: home, TEMP: temp, TMP: temp },
  });
  return { exitCode: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A managed project dir (the marker the sweep requires) and its unit dirs. */
function managedUnit(scratch, project, unit) {
  const p = join(scratch, project);
  mkdirSync(join(p, unit), { recursive: true });
  writeFileSync(join(p, SCRATCH_MANAGED_MARKER), "idea-2040");
  return join(p, unit);
}

test("decision 1 Get-VsDirt (pwsh): build-output dirs are not entered (no scan-capped), a .git directly inside one still counts", { skip: NO_PWSH }, () =>
  withHome((h) => {
    const origin = join(h.tmp, "origin");
    initRepo(origin);
    const big = managedUnit(h.scratch, "P", "big");
    const repo = cloneOf(origin, join(big, "proj"));
    for (const name of ["target", "node_modules"]) for (let i = 0; i < 6; i++) mkdirSync(join(repo, name, `d${i}`, "x", "y"), { recursive: true });
    const other = managedUnit(h.scratch, "P", "other");
    for (let i = 0; i < 6; i++) mkdirSync(join(other, "stuff", `d${i}`, "x"), { recursive: true });
    const inTarget = managedUnit(h.scratch, "P", "in-target");
    writeFileSync(join(cloneOf(origin, join(inTarget, "target")), "README.md"), "changed\n");
    const deeper = managedUnit(h.scratch, "P", "deeper");
    writeFileSync(join(cloneOf(origin, join(deeper, "node_modules", "pkg")), "README.md"), "changed\n");
    const units = ["big", "other", "in-target", "deeper"].map((unit) => ({ project: "P", unit }));
    const full = buildRemoteScratchSweepScript(units);
    const capLine = `if($dirtSeen -gt ${SCRATCH_DIRT_MAX_DIRS}){return 'scan-capped'}`;
    assert.ok(full.includes(capLine), "the cap line is in the script");
    const res = runPacked(full.replace(capLine, "if($dirtSeen -gt 10){return 'scan-capped'}"), h);
    assert.equal(res.exitCode, 0, res.stderr);
    const rows = parseRemoteScratchLines(res.stdout);
    assert.equal(rows.get("P/big")?.action, "would-remove", JSON.stringify(rows.get("P/big")));
    assert.equal(rows.get("P/other")?.reason, "scan-capped");
    assert.equal(rows.get("P/in-target")?.reason, "dirty");
    assert.equal(rows.get("P/deeper")?.action, "would-remove", "a clone below node_modules/<pkg> is not read");
  }));
