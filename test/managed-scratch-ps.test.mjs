// idea-2040 block A fix round 1 (Tier A review rn-68f81b1970ea, M2): the generated remote scratch PowerShell, checked
// two ways. A static guard (Windows PowerShell 5.1 safety: no case-insensitive variable collisions, no writes to automatic
// variables, `Verb-Vs*` function names, no parameter aliases like -LP, no pwsh-7-only operators) over every script the
// scratch code sends; and a real pwsh run of the packed create / list / sweep scripts against a fixture home (skipped,
// with the reason, when pwsh is missing). Rule under test: when unsure, keep the dir.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { existsSync, symlinkSync } from "node:fs";
import { buildPsWrapper, buildScratchPrunePsScript, encodePowerShell } from "../cli/remote.mjs";
import {
  SCRATCH_DIRT_MAX_DIRS,
  SCRATCH_KEEP_MARKER,
  SCRATCH_MANAGED_MARKER,
  buildRemoteScratchCreateScript,
  buildRemoteScratchListScript,
  buildRemoteScratchSweepScript,
  packRemoteScript,
  parseRemoteScratchLines,
  remoteScriptFits,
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

// ── static guard ────────────────────────────────────────────────────────────────────────────────────────────────────

// Variables PowerShell owns: assigning one (or naming a parameter or loop variable after it) silently breaks the script
// ($input, $host, $args ...). `$null =` is the discard idiom and allowed.
const AUTOMATIC = new Set(
  "_ args input this psitem matches error host home pid pwd true false lastexitcode executioncontext myinvocation psscriptroot pscommandpath profile shellid stacktrace sender event eventargs eventsubscriber foreach switch nestedpromptlevel psboundparameters pscmdlet psculture psdebugcontext pshome pssenderinfo psuiculture psversiontable iswindows islinux ismacos iscoreclr consolefilename enabledexperimentalfeatures ofs".split(" "),
);
// Operators a short `-xx` token may be; anything else that short is a parameter alias (-LP, -EA ...), which 5.1 may lack.
const SHORT_OPERATORS = new Set(["eq", "ne", "gt", "ge", "lt", "le", "or", "is", "as", "in", "f"]);
const APPROVED_VERBS = new Set(["Get", "Set", "New", "Remove", "Test", "Measure", "Write", "Format", "Find", "Clear", "Invoke", "Move", "Copy", "Read", "Add", "Resolve"]);
const PWSH7_ONLY = [
  [/\?\?/, "?? / ??= (pwsh 7)"],
  [/\?\./, "?. (pwsh 7)"],
  [/\?\[/, "?[ (pwsh 7)"],
  [/&&|\|\|/, "&& / || pipeline chain (pwsh 7)"],
  [/\s\?\s[^:\n]*\s:\s/, "ternary ? : (pwsh 7)"],
  [/-(Parallel|AsHashtable|AsArray|SkipHttpErrorCheck)\b/i, "pwsh-7-only parameter"],
];
let aliasNames = null;
function pwshAliases() {
  if (aliasNames) return aliasNames;
  aliasNames = new Set();
  if (!PWSH) return aliasNames;
  const r = spawnSync(PWSH, ["-NoProfile", "-NonInteractive", "-Command", "Get-Alias | ForEach-Object { $_.Name }"], { encoding: "utf8", timeout: 60_000 });
  for (const n of String(r.stdout ?? "").split(/\r?\n/)) if (n.trim()) aliasNames.add(n.trim().toLowerCase());
  return aliasNames;
}

/** Problems in one PowerShell text (the wrapper and everything it runs share one variable namespace). */
function psProblems(text) {
  const problems = [];
  // single-quoted strings do not expand and are not code: blank them (the packed base64 is one)
  const code = String(text).replace(/'(?:[^']|'')*'/g, "''");
  const spellings = new Map();
  for (const m of code.matchAll(/\$(?:(env|script|global|local|using):)?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (m[1] === "env") continue;
    const key = m[2].toLowerCase();
    if (!spellings.has(key)) spellings.set(key, new Set());
    spellings.get(key).add(m[2]);
  }
  for (const [key, set] of spellings) if (set.size > 1) problems.push(`variable spelled ${[...set].join(" / ")} (PowerShell names ignore case: $${key})`);
  const assigned = [];
  for (const m of code.matchAll(/((?:\$\w+\s*,\s*)*\$\w+)\s*[-+*/]?=(?!=)/g)) for (const v of m[1].matchAll(/\$(\w+)/g)) assigned.push(v[1]);
  for (const m of code.matchAll(/foreach\s*\(\s*\$(\w+)\s+in\b/gi)) assigned.push(m[1]);
  for (const m of code.matchAll(/function\s+[\w-]+\s*\(([^)]*)\)/gi)) for (const v of m[1].matchAll(/\$(\w+)/g)) assigned.push(v[1]);
  for (const v of assigned) if (v.toLowerCase() !== "null" && AUTOMATIC.has(v.toLowerCase())) problems.push(`writes automatic variable $${v}`);
  for (const m of code.matchAll(/function\s+([\w-]+)/gi)) {
    const name = m[1];
    if (!/^[A-Z][a-z]+-Vs[A-Z][A-Za-z]*$/.test(name) || !APPROVED_VERBS.has(name.split("-")[0])) problems.push(`function ${name} is not Verb-Vs* with an approved verb`);
    if (pwshAliases().has(name.toLowerCase())) problems.push(`function ${name} shadows a built-in alias`);
  }
  // native git arguments (-c, -C, -q) are not PowerShell parameters
  const psOnly = code.replace(/&\s*git\b[^;\n]*/g, "& git");
  for (const m of psOnly.matchAll(/(?<=[\s(;{])-([A-Za-z]{1,2})\b/g)) if (!SHORT_OPERATORS.has(m[1].toLowerCase())) problems.push(`short parameter or alias -${m[1]}`);
  for (const [re, what] of PWSH7_ONLY) if (re.test(psOnly)) problems.push(what);
  return problems;
}

const SIX = Array.from({ length: 6 }, (_, i) => ({ project: "VibeSquad", unit: `bug-unit-with-a-long-name-${i}` }));

/** Every PowerShell text the scratch code sends, as the host receives it (wrapper + pack stub, plus the inner script). */
function generatedScripts() {
  const inner = {
    create: buildRemoteScratchCreateScript("VibeSquad", "bug-2040a"),
    list: buildRemoteScratchListScript(),
    "sweep dry run": buildRemoteScratchSweepScript(SIX),
    "sweep apply": buildRemoteScratchSweepScript(SIX, { apply: true }),
  };
  const out = {};
  for (const [name, script] of Object.entries(inner)) {
    const wrapped = buildPsWrapper(packRemoteScript(script), { pidFileName: "vs-remote-0000000000000000.pid", startMarker: "__VS_REMOTE_START_0000000000000000__" });
    out[`${name} (wrapper + stub + script)`] = `${wrapped}\n${script}`;
  }
  out["vs remote --scratch wrapper (unit key)"] = buildPsWrapper("Get-ChildItem", { pidFileName: "p.pid", scratch: true, scratchKey: { project: "VibeSquad", unit: "bug-2040a" } });
  out["vs remote --scratch wrapper (agent dir)"] = buildPsWrapper("Get-ChildItem", { pidFileName: "p.pid", scratch: true, agentId: "rn-0123" });
  out["weekly scratch prune"] = buildScratchPrunePsScript({ pidFileName: "p.pid", agentId: "rn-0123" });
  return out;
}

test("M2 static guard: every generated scratch script is Windows PowerShell 5.1 safe", () => {
  for (const [name, text] of Object.entries(generatedScripts())) assert.deepEqual(psProblems(text), [], name);
});

test("M2 static guard self-check: it flags the bugs of the first round", () => {
  const has = (text, re) => assert.ok(psProblems(text).some((p) => re.test(p)), `${text} -> ${JSON.stringify(psProblems(text))}`);
  has("function Rp([string]$x){$x}", /function Rp is not Verb-Vs/);
  has("$D=1\n$d=2", /variable spelled D \/ d/);
  has("Get-Item -LP $x", /short parameter or alias -LP/);
  has("Remove-Item -EA 0 $x", /-EA/);
  has("$input=Get-Content $f", /automatic variable \$input/);
  has("function Get-VsThing([string]$Host){1}", /automatic variable \$Host/);
  has("foreach($error in $list){1}", /automatic variable \$error/);
  has("$a=$b ?? 1", /\?\?/);
  has("git status && echo ok", /&&/);
  has("$a=$b?.Name", /\?\./);
  has("$x = $c ? 1 : 2", /ternary/);
  assert.deepEqual(psProblems("$null=& git -c core.longpaths=true -C $d status -q\n$vsOk='-LP is text'\nif($a -gt 1 -and $b -eq 2){1}"), []);
});

test("M2 size: a 6-unit sweep batch (apply), the list and a create still fit the 8100-char Windows command line", () => {
  assert.ok(remoteScriptFits(buildRemoteScratchSweepScript(SIX, { apply: true })));
  assert.ok(remoteScriptFits(buildRemoteScratchListScript()));
  assert.ok(remoteScriptFits(buildRemoteScratchCreateScript("VibeSquad", "bug-unit-with-a-long-name-0")));
});

test("idea-2175: a single long non-repetitive unit name fits the 8100-char remote sweep limit", () => {
  // Deterministic non-repetitive 72-char name (alphanumeric + hyphens).
  const longName = "a9x2k7m4q8w1z5p3r6t0b2n8v4c6d1f3g5h7j9l0e2i4o6u8y1s3w5a7k9m2q4z6p8r0t2b4";
  assert.equal(longName.length, 72);
  assert.ok(remoteScriptFits(buildRemoteScratchSweepScript([{ project: "VibeSquad", unit: longName }], { apply: true })));
});

// ── pwsh runs ───────────────────────────────────────────────────────────────────────────────────────────────────────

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

test("review L2 Get-VsDirt (pwsh): a bare or mirror repo keeps the unit (nested, as the unit dir, as a build-output dir); a clean clone does not", { skip: NO_PWSH }, () =>
  withHome((h) => {
    const origin = join(h.tmp, "origin");
    initRepo(origin);
    const bare = managedUnit(h.scratch, "P", "bare");
    git(["clone", "-q", "--bare", origin, join(bare, "a", "repo.git")], h.tmp);
    const mirror = managedUnit(h.scratch, "P", "mirror");
    git(["clone", "-q", "--mirror", origin, join(mirror, "m.git")], h.tmp);
    git(["clone", "-q", "--bare", origin, join(h.scratch, "P", "self")], h.tmp);
    const inBuild = managedUnit(h.scratch, "P", "in-build");
    git(["clone", "-q", "--bare", origin, join(inBuild, "build")], h.tmp);
    const clean = managedUnit(h.scratch, "P", "clean");
    cloneOf(origin, join(clean, "repo"));
    const units = ["bare", "mirror", "self", "in-build", "clean"].map((unit) => ({ project: "P", unit }));
    const res = runPacked(buildRemoteScratchSweepScript(units), h);
    assert.equal(res.exitCode, 0, res.stderr);
    const rows = parseRemoteScratchLines(res.stdout);
    for (const u of ["bare", "mirror", "self", "in-build"]) assert.deepEqual([rows.get(`P/${u}`)?.action, rows.get(`P/${u}`)?.reason], ["kept", "bare-repo"], u);
    assert.equal(rows.get("P/clean")?.action, "would-remove", JSON.stringify(rows.get("P/clean")));
  }));

test("M2 pwsh create: makes and marks the unit dir, is idempotent, refuses a linked unit dir", { skip: NO_PWSH }, () =>
  withHome((h) => {
    const first = runPacked(buildRemoteScratchCreateScript("P", "new-unit"), h);
    assert.equal(first.exitCode, 0, first.stderr);
    const unitDir = join(h.scratch, "P", "new-unit");
    assert.ok(first.stdout.includes(`VS-SCRATCH PATH ${unitDir}`), first.stdout);
    assert.ok(existsSync(unitDir));
    assert.ok(existsSync(join(h.scratch, "P", SCRATCH_MANAGED_MARKER)));
    const again = runPacked(buildRemoteScratchCreateScript("P", "new-unit"), h);
    assert.equal(again.exitCode, 0, again.stderr);
    assert.ok(again.stdout.includes(`VS-SCRATCH PATH ${unitDir}`));
    const outside = join(h.tmp, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(h.scratch, "P", "linked"));
    const esc = runPacked(buildRemoteScratchCreateScript("P", "linked"), h);
    assert.equal(esc.exitCode, 3, esc.stdout + esc.stderr);
    assert.ok(esc.stdout.includes("VS-SCRATCH ESCAPE"));
  }));

test("M2 pwsh list + sweep: dirty clone at depth 3, linked unit, pinned and unmanaged are kept; dry run removes nothing; apply removes the clean unit", { skip: NO_PWSH }, () =>
  withHome((h) => {
    const origin = join(h.tmp, "origin");
    initRepo(origin);
    const dirty = managedUnit(h.scratch, "P", "dirty");
    writeFileSync(join(cloneOf(origin, join(dirty, "a", "b", "c")), "README.md"), "changed\n");
    const clean = managedUnit(h.scratch, "P", "clean");
    cloneOf(origin, join(clean, "a", "b", "repo"));
    writeFileSync(join(clean, "big.bin"), "x".repeat(4096));
    const outside = join(h.tmp, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep-me.txt"), "outside\n");
    symlinkSync(outside, join(h.scratch, "P", "linked"));
    const pinned = managedUnit(h.scratch, "P", "pinned");
    writeFileSync(join(pinned, SCRATCH_KEEP_MARKER), "");
    const unmanaged = join(h.scratch, "Q", "loose");
    mkdirSync(unmanaged, { recursive: true });
    const units = [["P", "dirty"], ["P", "clean"], ["P", "linked"], ["P", "pinned"], ["P", "missing"], ["Q", "loose"]].map(([project, unit]) => ({ project, unit }));

    const list = runPacked(buildRemoteScratchListScript(), h);
    assert.equal(list.exitCode, 0, list.stderr);
    const listed = parseRemoteScratchLines(list.stdout);
    assert.ok(listed.has("P/dirty") && listed.has("P/clean"), list.stdout);
    assert.ok(!listed.has("Q/loose"), "list shows marked projects only");

    const dry = runPacked(buildRemoteScratchSweepScript(units), h);
    assert.equal(dry.exitCode, 0, dry.stderr);
    const d = parseRemoteScratchLines(dry.stdout);
    const view = (rows) => Object.fromEntries([...rows].map(([k, r]) => [k, `${r.action}:${r.reason ?? ""}`]));
    assert.deepEqual(view(d), {
      "P/dirty": "kept:dirty",
      "P/clean": "would-remove:",
      "P/linked": "kept:escape",
      "P/pinned": "kept:pinned",
      "P/missing": "gone:",
      "Q/loose": "kept:unmanaged",
    });
    assert.ok(d.get("P/clean").bytes >= 4096, "sized");
    assert.ok(existsSync(clean), "dry run removes nothing");

    const app = runPacked(buildRemoteScratchSweepScript(units, { apply: true }), h);
    assert.equal(app.exitCode, 0, app.stderr);
    const a = view(parseRemoteScratchLines(app.stdout));
    assert.equal(a["P/clean"], "removed:");
    assert.equal(a["P/dirty"], "kept:dirty");
    assert.equal(a["P/linked"], "kept:escape");
    assert.equal(a["P/pinned"], "kept:pinned");
    assert.ok(!existsSync(clean), "the clean unit is gone");
    assert.ok(existsSync(dirty) && existsSync(pinned) && existsSync(unmanaged));
    assert.ok(existsSync(join(outside, "keep-me.txt")), "nothing behind the link was touched");
  }));
