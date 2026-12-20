#!/usr/bin/env node
// Snap-safe Chromium runner for worker CLI invocations (idea-3031): stages snap-blocked paths under hidden $HOME dirs
// (e.g. ~/.vibesquad worktrees/scratch or ~/.cache) into ~/snap/chromium/common/vs-pw-XXXXXX, runs the real browser,
// copies requested --screenshot / --print-to-pdf files back, and removes the stage dir.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSnapStageDir, findRealBrowser, isSnapBrowser, snapSafeTmpdir, stageSnapArgs } from "./browser-env.mjs";

const argv = process.argv.slice(2);
const home = process.env.HOME || os.homedir();
const real = findRealBrowser({ env: process.env });
if (!real) {
  process.stderr.write("vs browser-shim: no real Chromium/Chrome executable found on PATH or standard install dirs\n");
  process.exit(127);
}

const snap = isSnapBrowser(real);
if (!snap) {
  const res = spawnSync(real, argv, { stdio: "inherit", env: process.env });
  if (res.signal) { process.kill(process.pid, res.signal); }
  process.exit(res.status ?? 1);
}

const curTmp = process.env.TMPDIR || process.env.TMP || process.env.TEMP || os.tmpdir();
const safeTmp = snapSafeTmpdir({ exe: real, tmpdir: curTmp, home, snap: true });
const sharedBase = safeTmp && safeTmp !== "/tmp" ? safeTmp : null;

let stageDir = null;
let runArgs = argv;
let outputs = [];
const runEnv = { ...process.env };

if (sharedBase) {
  stageDir = createSnapStageDir(sharedBase);
  runEnv.TMPDIR = stageDir;
  const staged = stageSnapArgs(argv, { stageDir, home, cwd: process.cwd() });
  runArgs = staged.args;
  outputs = staged.outputs;
} else if (safeTmp) {
  runEnv.TMPDIR = safeTmp;
}

let status = 1;
let signal = null;
const missingOutputs = [];
try {
  const res = spawnSync(real, runArgs, { stdio: "inherit", env: runEnv });
  status = res.status ?? 1;
  signal = res.signal ?? null;
  for (const out of outputs) {
    if (fs.existsSync(out.staged)) {
      fs.mkdirSync(path.dirname(out.dest), { recursive: true });
      fs.copyFileSync(out.staged, out.dest);
    } else {
      missingOutputs.push(out);
    }
  }
} finally {
  if (stageDir) {
    try { fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
}

if (signal) process.kill(process.pid, signal);
if (status === 0 && missingOutputs.length > 0) {
  for (const m of missingOutputs) {
    process.stderr.write(`vs browser-shim: ${m.flag} did not produce output file for ${m.dest}\n`);
  }
  process.exit(1);
}
process.exit(status);
