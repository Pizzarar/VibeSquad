// idea-3754 (U13): ensure NO git-tracked file (code, tests, fixtures, or docs) hard-codes
// the current build host's real home directory path or username.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");

// Generic placeholder, CI, and container OS usernames that legitimately appear in docs/tests.
const PLACEHOLDER_USERS = new Set([
  "user", "you", "me", "alice", "bob", "someone", "example", "owner",
  "test", "tester", "dev", "home", "root", "admin", "runner", "runneradmin",
  "ubuntu", "vscode", "node", "app", "guest", "public", "shared", "default",
  "codespace", "gitpod", "forge", "actions",
]);

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectHostIdentities() {
  const homes = new Set();
  for (const fn of [() => os.homedir(), () => os.userInfo().homedir]) {
    try {
      const h = fn();
      if (h && typeof h === "string") homes.add(h);
    } catch {}
  }
  const users = new Set();
  for (const h of homes) {
    const base = path.win32.basename(h).trim();
    const posixBase = path.posix.basename(h).trim();
    for (const candidate of [base, posixBase]) {
      if (candidate && candidate !== "/" && candidate !== "\\" && !PLACEHOLDER_USERS.has(candidate.toLowerCase())) {
        users.add(candidate);
      }
    }
  }
  return { homes: [...homes], users: [...users] };
}

function buildLeakMatchers({ homes = [], users = [] }) {
  const matchers = [];
  for (const user of users) {
    if (PLACEHOLDER_USERS.has(user.toLowerCase())) continue;
    const u = escapeRegExp(user);
    // Home-path forms across POSIX, Silverblue, macOS, WSL, and Windows (raw + JSON-escaped).
    matchers.push({
      label: `home path for ${user}`,
      re: new RegExp(`(?:(?:/var)?/home/|/Users/|/mnt/[a-z]/Users/|[a-z]:(?:\\\\{1,2}|/)Users(?:\\\\{1,2}|/))${u}(?![A-Za-z0-9._-])`, "i"),
    });
    if (user.length >= 3) {
      matchers.push({
        label: `username ${user}`,
        re: new RegExp(`(?<![A-Za-z0-9])${u}(?![A-Za-z0-9])`, "i"),
      });
    }
  }
  for (const home of homes) {
    const base = path.posix.basename(home.replace(/\\/g, "/")).toLowerCase();
    if (!base || PLACEHOLDER_USERS.has(base)) continue;
    const norm = home.replace(/[\\/]+$/, "");
    if (norm.length < 4) continue;
    const flexSep = norm.split(/[\\/]+/).map(escapeRegExp).join("(?:\\\\{1,2}|/)");
    matchers.push({
      label: `literal home ${norm}`,
      re: new RegExp(`${flexSep}(?![A-Za-z0-9._-])`, "i"),
    });
  }
  return matchers;
}

function findLeaksInText(text, matchers) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const m of matchers) {
      if (m.re.test(line)) {
        hits.push({ line: i + 1, label: m.label });
        break;
      }
    }
  }
  return hits;
}

test("source-tree privacy matcher catches POSIX, WSL, Windows, JSON-escaped, and bare username leaks while ignoring placeholders", () => {
  const synthUser = ["ma", "ple", "fox"].join("");
  const matchers = buildLeakMatchers({ homes: [`/home/${synthUser}`], users: [synthUser] });
  const BS = "\\";
  assert.ok(findLeaksInText(`/home/${synthUser}/.vibesquad/scratch/x`, matchers).length === 1);
  assert.ok(findLeaksInText(`/var/home/${synthUser}/proj`, matchers).length === 1);
  assert.ok(findLeaksInText(`/Users/${synthUser}/proj`, matchers).length === 1);
  assert.ok(findLeaksInText(`/mnt/c/Users/${synthUser}/proj`, matchers).length === 1);
  assert.ok(findLeaksInText(`C:${BS}Users${BS}${synthUser}${BS}.vibesquad`, matchers).length === 1);
  assert.ok(findLeaksInText(`C:${BS}${BS}Users${BS}${BS}${synthUser}${BS}${BS}.vibesquad`, matchers).length === 1);
  assert.ok(findLeaksInText(`C:/Users/${synthUser}/.vibesquad`, matchers).length === 1);
  assert.ok(findLeaksInText(`reviewed by ${synthUser} today`, matchers).length === 1);

  assert.equal(findLeaksInText("/home/<user>/.vibesquad/scratch/x", matchers).length, 0);
  assert.equal(findLeaksInText("/home/runner/work/repo", matchers).length, 0);
  assert.equal(findLeaksInText("/home/user/proj", matchers).length, 0);
  assert.equal(findLeaksInText("join(os.homedir(), '.vibesquad')", matchers).length, 0);
  assert.equal(findLeaksInText("resolveManagedScratchRoot()", matchers).length, 0);
  assert.equal(findLeaksInText(`x${synthUser}y`, matchers).length, 0);

  // Generic OS/CI usernames do not trigger false positives on CI runners.
  const ciMatchers = buildLeakMatchers({ homes: ["/home/runner"], users: ["runner"] });
  assert.equal(ciMatchers.length, 0);
});

test("no git-tracked file contains the build host home path or real username", () => {
  const identity = collectHostIdentities();
  const matchers = buildLeakMatchers(identity);
  if (matchers.length === 0) return; // generic CI/container username (e.g. runner, root)

  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);

  const leaks = [];
  for (const rel of files) {
    const full = path.join(ROOT, rel);
    let buf;
    try {
      buf = fs.readFileSync(full);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // skip binary files
    const hits = findLeaksInText(buf.toString("utf8"), matchers);
    for (const h of hits) {
      leaks.push(`${rel}:${h.line} (${h.label})`);
    }
  }
  assert.deepEqual(leaks, [], `tracked files contain build host home path/username:\n${leaks.join("\n")}`);
});
