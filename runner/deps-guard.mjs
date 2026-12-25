// Shared node_modules symlink guard (idea-3753, docs/lanes/bug-chaser/npm-ci-shared-node-modules-1225.md).
// On npm 10.9.9 / Node 22.23.5, `npm ci` in a worktree whose node_modules is a symlink empties the symlink target
// BEFORE replacing the link with a real dir; `npm install --force` wipes and replaces entries through the link;
// `pnpm install` writes directly into the shared target.
//
// Loaded on the PATH-shim fast path (runner/cmd-guard-check.mjs -> runner/rule-gates.mjs argvRuleRefusal):
// keep imports to Node built-ins plus repoKind (no heavy server/* imports, idea-2994 / commit 69c884b12).
import { lstatSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { repoKind } from './git-guard.mjs';

const NPM_MUTATING = new Set([
  'ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean',
  'install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
  'install-ci-test', 'cit', 'clean-install-test', 'install-test', 'it',
  'uninstall', 'un', 'unlink', 'remove', 'rm', 'r',
  'update', 'up', 'upgrade', 'udpate',
  'prune',
  'dedupe', 'ddp',
]);

const PNPM_MUTATING = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'prune', 'dedupe', 'ci',
]);

const YARN_MUTATING = new Set([
  'install', 'add', 'remove', 'rm', 'uninstall', 'upgrade', 'up', 'update', 'upgrade-interactive', 'prune', 'dedupe', 'ci',
]);

const MUTATING_BY_CMD = Object.freeze({
  npm: NPM_MUTATING,
  pnpm: PNPM_MUTATING,
  yarn: YARN_MUTATING,
});

// Flags that consume the following argv token as a value (so the value is never mistaken for the subcommand).
const VALUE_FLAGS = new Set([
  '--registry', '--cache', '--userconfig', '--globalconfig', '--workspace', '-w', '--loglevel',
  '--filter', '-F', '--store-dir', '--modules-dir', '--cache-folder', '--modules-folder',
  '--use-yarnrc', '--tag', '--save-prefix', '--fetch-retries', '--otp', '--scope',
]);

const DIR_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd']);

/** Parse npm/pnpm/yarn argv into { sub, dir, global, dryRun, fix, helpOrVersion }. */
export function parseDepsArgv(cmd, args = []) {
  let sub = null;
  let dir = null;
  let global = false;
  let dryRun = false;
  let fix = false;
  let helpOrVersion = false;

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (a === '--') break;

    if (a === '-h' || a === '--help' || a === '-v' || a === '--version') {
      helpOrVersion = true;
      continue;
    }
    if (a === '-g' || a === '--global' || a === '--location=global') {
      global = true;
      continue;
    }
    if (a === '--location') {
      if (args[i + 1] === 'global') global = true;
      i++;
      continue;
    }
    if (a === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (a === '--fix') {
      fix = true;
      continue;
    }

    if (DIR_FLAGS.has(a)) {
      if (i + 1 < args.length) dir = String(args[++i]);
      continue;
    }
    if (a.startsWith('--prefix=')) { dir = a.slice('--prefix='.length); continue; }
    if (a.startsWith('--dir=')) { dir = a.slice('--dir='.length); continue; }
    if (a.startsWith('--cwd=')) { dir = a.slice('--cwd='.length); continue; }
    if (a.startsWith('-C') && a.length > 2) { dir = a.slice(2); continue; }

    if (VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;

    if (sub === null) sub = a;
  }

  // Bare `yarn` (with no subcommand) runs `yarn install`.
  if (cmd === 'yarn' && sub === null && !helpOrVersion) sub = 'install';

  return { sub, dir, global, dryRun, fix, helpOrVersion };
}

/** True if `cmd` + parsed argv mutates a project's node_modules. */
function isMutatingDepsCommand(cmd, parsed) {
  if (parsed.helpOrVersion || parsed.global || parsed.dryRun) return false;
  if (!parsed.sub) return false;
  if (cmd === 'yarn' && parsed.sub === 'global') return false;
  if (parsed.sub === 'audit') return parsed.fix;
  const set = MUTATING_BY_CMD[cmd];
  return Boolean(set?.has(parsed.sub));
}

/**
 * Walk up from `startDir` looking for the nearest `node_modules` entry (stopping at a `.git` root or filesystem root).
 * Returns { projectDir, nmPath, target } when that `node_modules` is a symlink/junction outside a main checkout, else null.
 */
export function findLinkedNodeModules(startDir, { lstat = lstatSync, readlink = readlinkSync, kindOf = repoKind } = {}) {
  let d = path.resolve(startDir);
  for (;;) {
    const nmPath = path.join(d, 'node_modules');
    let st = null;
    try { st = lstat(nmPath); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return null; }
    if (st) {
      if (!st.isSymbolicLink()) return null;
      // Main checkout is explicitly allowed even if its node_modules were somehow a link.
      if (kindOf(d)?.kind === 'main') return null;
      let target = 'unknown target';
      try {
        const raw = readlink(nmPath);
        target = path.isAbsolute(raw) ? raw : path.resolve(d, raw);
      } catch { /* keep fallback */ }
      return { projectDir: d, nmPath, target };
    }
    // Stop walking up once we leave a git checkout boundary.
    let hasGit = false;
    try { hasGit = Boolean(lstat(path.join(d, '.git'))); } catch { /* none */ }
    if (hasGit) return null;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

function shQuoteSimple(s) {
  return /^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Pure refusal text naming the link target, the risk, and the working fix (no nonexistent `vs worktree deps --own`). */
export function depsRefusalText(cmd, args, { nmPath, target }, cwd = process.cwd()) {
  const rel = path.relative(path.resolve(cwd), nmPath);
  const rmTarget = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : nmPath;
  const rerun = [cmd, ...args].map(shQuoteSimple).join(' ');
  return (
    `vs deps-guard: refused \`${rerun}\` because ${rmTarget} is a symlink/junction to ${target}. ` +
    `Running ${cmd} through a linked node_modules empties or mutates the shared folder (breaking other worktrees and the live runtime). ` +
    `To give this folder its own node_modules, remove only the link (no trailing slash, no -r), then rerun:\n` +
    `  rm ${shQuoteSimple(rmTarget)} && ${rerun}`
  );
}

/**
 * PATH-gate entry point for `npm`, `pnpm`, and `yarn`.
 * Returns a refusal string to block the command, or null to allow it.
 */
export function depsArgvRefusal(cmd, args = [], { cwd = process.cwd() } = {}) {
  if (!Object.hasOwn(MUTATING_BY_CMD, cmd)) return null;
  const parsed = parseDepsArgv(cmd, args);
  if (!isMutatingDepsCommand(cmd, parsed)) return null;
  const baseCwd = path.resolve(cwd);
  const targetDir = parsed.dir ? path.resolve(baseCwd, parsed.dir) : baseCwd;
  const linked = findLinkedNodeModules(targetDir);
  if (!linked) return null;
  return depsRefusalText(cmd, args, linked, baseCwd);
}
