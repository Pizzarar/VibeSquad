// Shared node_modules symlink guard (idea-3753, docs/lanes/bug-chaser/npm-ci-shared-node-modules-1225.md).
// On npm 10.9.9 / Node 22.23.5, `npm ci` in a worktree whose node_modules is a symlink empties the symlink target
// BEFORE replacing the link with a real dir; `npm install --force` wipes and replaces entries through the link;
// `pnpm install` writes directly into the shared target.
//
// Loaded on the PATH-shim fast path (runner/cmd-guard-check.mjs -> runner/rule-gates.mjs argvRuleRefusal):
// keep imports to Node built-ins plus repoKind (no heavy server/* imports, idea-2994 / commit 69c884b12).
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { repoKind } from './git-guard.mjs';

const NPM_CI_SUBS = new Set([
  'ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean',
  'install-ci-test', 'cit', 'clean-install-test',
]);

const NPM_MUTATING = new Set([
  ...NPM_CI_SUBS,
  'install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add',
  'install-test', 'it',
  'uninstall', 'un', 'uni', 'unin', 'unins', 'uninst', 'uninsta', 'uninstal', 'unlink', 'remove', 'rm', 'r',
  'update', 'up', 'upd', 'upda', 'updat', 'upgrade', 'udpate',
  'prune', 'pru', 'prun',
  'dedupe', 'ddp', 'ded', 'dedu', 'dedup',
  'rebuild', 'rb', 'reb', 'rebu', 'rebui', 'rebuil',
  'link', 'ln', 'lin',
]);

const PNPM_MUTATING = new Set([
  'install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'prune', 'dedupe', 'ci',
  'rebuild', 'rb', 'link', 'ln', 'unlink',
]);

const YARN_MUTATING = new Set([
  'install', 'add', 'remove', 'rm', 'uninstall', 'upgrade', 'up', 'update', 'upgrade-interactive', 'prune', 'dedupe', 'ci',
  'link', 'unlink',
]);

const MUTATING_BY_CMD = Object.freeze({
  npm: NPM_MUTATING,
  pnpm: PNPM_MUTATING,
  yarn: YARN_MUTATING,
});

// Per-tool flags that consume the following argv token as a value (so the value is never mistaken for the subcommand).
// Complete for npm 10.9.9 from @npmcli/config definitions (excluding --color, which only consumes always/true/false,
// and dir/location flags handled explicitly below). Note `-w` is value-taking in npm (--workspace) but boolean in pnpm (--workspace-root).
const NPM_VALUE_FLAGS = new Set([
  '--_auth', '--access', '--also', '--audit-level', '--auth-type', '--before', '--browser', '--ca', '--cache',
  '--cache-max', '--cache-min', '--cafile', '--call', '--cert', '--cidr', '--cpu', '--depth', '--diff',
  '--diff-dst-prefix', '--diff-src-prefix', '--diff-unified', '--editor', '--expect-result-count',
  '--fetch-retries', '--fetch-retry-factor', '--fetch-retry-maxtimeout', '--fetch-retry-mintimeout',
  '--fetch-timeout', '--git', '--globalconfig', '--heading', '--https-proxy', '--include',
  '--init-author-email', '--init-author-name', '--init-author-url', '--init-license', '--init-module',
  '--init-version', '--init.author.email', '--init.author.name', '--init.author.url', '--init.license',
  '--init.module', '--init.version', '--install-strategy', '--key', '--libc', '--local-address',
  '--lockfile-version', '--loglevel', '--logs-dir', '--logs-max', '--maxsockets', '--message',
  '--node-options', '--noproxy', '--omit', '--only', '--os', '--otp', '--package', '--pack-destination',
  '--preid', '--provenance-file', '--proxy', '--registry', '--replace-registry-host', '--save-prefix',
  '--sbom-format', '--sbom-type', '--scope', '--script-shell', '--searchexclude', '--searchlimit',
  '--searchopts', '--searchstaleness', '--shell', '--tag', '--tag-version-prefix', '--umask',
  '--user-agent', '--userconfig', '--viewer', '--which', '--workspace',
  '-w', '-c', '-m', '--reg', '--enjoy-by',
]);

const PNPM_VALUE_FLAGS = new Set([
  '--filter', '-F', '--store-dir', '--state-dir', '--modules-dir', '--cache-dir', '--config-dir',
  '--npmrc-auth-file', '--userconfig', '--globalconfig', '--env-file', '--registry', '--loglevel',
  '--reporter', '--virtual-store-dir', '--global-dir', '--global-bin-dir', '--network-concurrency',
  '--child-concurrency', '--workspace-concurrency', '--fetch-retries', '--fetch-timeout',
]);

const YARN_VALUE_FLAGS = new Set([
  '--cache-folder', '--modules-folder', '--use-yarnrc', '--registry', '--preferred-cache-folder',
  '--network-timeout', '--network-concurrency', '--mutex', '--proxy', '--https-proxy',
  '--global-folder', '--link-folder',
]);

const VALUE_FLAGS_BY_CMD = Object.freeze({
  npm: NPM_VALUE_FLAGS,
  pnpm: PNPM_VALUE_FLAGS,
  yarn: YARN_VALUE_FLAGS,
});

const DIR_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd']);

function isNpmEnvTrue(val) {
  const s = String(val).trim().toLowerCase();
  return s === 'true' || s === '1';
}

/** Read npm's global/location/package-lock-only flags from env (matching @npmcli/config loadEnv).
 *  Note: npm_config_prefix sets globalPrefix only, never localPrefix (npm only reads CLI --prefix/-C for localPrefix). */
function readNpmEnvConfig(env) {
  let global = false;
  let location = null;
  let packageLockOnly = false;
  if (!env || typeof env !== 'object') return { global, location, packageLockOnly };
  for (const [k, v] of Object.entries(env)) {
    if (v == null || v === '' || !/^npm_config_/i.test(k)) continue;
    const key = k.slice('npm_config_'.length).replace(/(?!^)_/g, '-').toLowerCase();
    const val = String(v).trim();
    if (key === 'global') global = isNpmEnvTrue(val);
    else if (key === 'location') location = val;
    else if (key === 'package-lock-only') packageLockOnly = isNpmEnvTrue(val);
  }
  return { global, location, packageLockOnly };
}

/** Parse npm/pnpm/yarn argv into { sub, dir, global, dryRun, packageLockOnly, fix, helpOrVersion }. */
export function parseDepsArgv(cmd, args = [], { env } = {}) {
  let sub = null;
  let dir = null;
  let cliGlobal = null;
  let cliLocation = null;
  let cliPackageLockOnly = null;
  let dryRun = false;
  let fix = false;
  let helpOrVersion = false;
  let afterDash = false;
  const valueFlags = VALUE_FLAGS_BY_CMD[cmd] ?? NPM_VALUE_FLAGS;

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (afterDash) {
      if (sub === null) sub = a;
      break;
    }
    if (a === '--') {
      afterDash = true;
      continue;
    }

    if (a === '-h' || a === '--help' || a === '-v' || a === '--version') {
      helpOrVersion = true;
      continue;
    }
    if (a === '-g' || a === '--global' || a === '--global=true') {
      cliGlobal = true;
      continue;
    }
    if (a === '--no-global' || a === '--local' || a === '--global=false') {
      cliGlobal = false;
      continue;
    }
    if (a === '--package-lock-only' || a === '--package-lock-only=true') {
      cliPackageLockOnly = true;
      continue;
    }
    if (a === '--no-package-lock-only' || a === '--package-lock-only=false') {
      cliPackageLockOnly = false;
      continue;
    }
    if (a.startsWith('--location=')) {
      cliLocation = a.slice('--location='.length);
      continue;
    }
    if (a === '--location' || (cmd === 'npm' && a === '-L')) {
      if (i + 1 < args.length) cliLocation = String(args[++i]);
      continue;
    }
    if (cmd === 'npm' && a.startsWith('-L') && a.length > 2) {
      cliLocation = a.slice(2);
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

    if (cmd === 'npm' && a === '--color') {
      const next = args[i + 1];
      if (next === 'always' || next === 'true' || next === 'false') i++;
      continue;
    }
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;

    if (sub === null) sub = a;
  }

  // Bare `yarn` (with no subcommand) runs `yarn install`.
  if (cmd === 'yarn' && sub === null && !helpOrVersion) sub = 'install';

  const envCfg = cmd === 'npm' ? readNpmEnvConfig(env) : { global: false, location: null, packageLockOnly: false };
  const effectiveGlobal = cliGlobal ?? envCfg.global;
  const effectiveLocation = cliLocation ?? envCfg.location;
  const global = Boolean(effectiveGlobal || effectiveLocation === 'global');
  const packageLockOnly = Boolean(cliPackageLockOnly ?? envCfg.packageLockOnly);

  return { sub, dir, global, dryRun, packageLockOnly, fix, helpOrVersion };
}

/** True if `cmd` + parsed argv mutates a project's node_modules. */
function isMutatingDepsCommand(cmd, parsed) {
  if (parsed.helpOrVersion || parsed.global || parsed.dryRun) return false;
  if (!parsed.sub) return false;
  if (cmd === 'npm' && parsed.packageLockOnly && !NPM_CI_SUBS.has(parsed.sub)) return false;
  if (cmd === 'yarn' && parsed.sub === 'global') return false;
  if (parsed.sub === 'audit') return parsed.fix;
  const set = MUTATING_BY_CMD[cmd];
  return Boolean(set?.has(parsed.sub));
}

function workspaceGlobToRegExp(pat) {
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i++;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(re + '$');
}

function matchesWorkspace(workspaces, relPosix) {
  const patterns = Array.isArray(workspaces)
    ? workspaces
    : Array.isArray(workspaces?.packages) ? workspaces.packages : [];
  let matched = false;
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    let pat = raw.trim();
    if (!pat) continue;
    const neg = pat.startsWith('!');
    if (neg) pat = pat.slice(1);
    pat = pat.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pat) continue;
    if (workspaceGlobToRegExp(pat).test(relPosix)) matched = !neg;
  }
  return matched;
}

/**
 * Resolve the target project root following npm's loadLocalPrefix rule: walk up from `startDir`
 * (stopping at a `.git` root or filesystem root) to the first directory containing `package.json`
 * or `node_modules`. Keep walking up to check whether an ancestor `package.json` lists that
 * directory in `workspaces`; if so, the workspace root is the project root.
 * Returns { projectDir, nmPath, target } when that root's `node_modules` is a symlink/junction
 * outside a main checkout, else null.
 */
export function findLinkedNodeModules(startDir, { walkUp = true, lstat = lstatSync, readFile = readFileSync, readlink = readlinkSync, kindOf = repoKind } = {}) {
  let d = path.resolve(startDir);
  let projectDir = walkUp ? null : d;
  if (walkUp) for (;;) {
    let hasPackageJson = false;
    let hasNodeModules = false;
    try {
      const pst = lstat(path.join(d, 'package.json'));
      hasPackageJson = !pst.isDirectory();
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return null;
    }
    try {
      hasNodeModules = Boolean(lstat(path.join(d, 'node_modules')));
    } catch (e) {
      if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') return null;
    }

    if (!projectDir && (hasPackageJson || hasNodeModules)) {
      projectDir = d;
    } else if (projectDir && hasPackageJson) {
      try {
        const pkg = JSON.parse(readFile(path.join(d, 'package.json'), 'utf8'));
        const relPosix = path.relative(d, projectDir).split(path.sep).join('/');
        if (pkg?.workspaces && matchesWorkspace(pkg.workspaces, relPosix)) {
          projectDir = d;
          break;
        }
      } catch { /* unreadable/malformed package.json: match npm and continue */ }
    }

    // Stop walking up once we leave a git checkout boundary.
    let hasGit = false;
    try { hasGit = Boolean(lstat(path.join(d, '.git'))); } catch { /* none */ }
    if (hasGit) break;
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }

  if (!projectDir) return null;
  const nmPath = path.join(projectDir, 'node_modules');
  let st = null;
  try { st = lstat(nmPath); } catch { return null; }
  if (!st.isSymbolicLink()) return null;
  // Main checkout is explicitly allowed even if its node_modules were somehow a link.
  if (kindOf(projectDir)?.kind === 'main') return null;
  let target = 'unknown target';
  try {
    const raw = readlink(nmPath);
    target = path.isAbsolute(raw) ? raw : path.resolve(projectDir, raw);
  } catch { /* keep fallback */ }
  return { projectDir, nmPath, target };
}

function shQuoteSimple(s) {
  return /^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Pure refusal text naming the link target, the risk, and the working fix (no nonexistent `vs worktree deps --own`). */
export function depsRefusalText(cmd, args, { nmPath, target }, cwd = process.cwd()) {
  const rel = path.relative(path.resolve(cwd), nmPath);
  const rmTarget = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : nmPath;
  const rerun = [cmd, ...args].map(shQuoteSimple).join(' ');
  const rmArg = rmTarget.startsWith('-') ? `-- ${shQuoteSimple(rmTarget)}` : shQuoteSimple(rmTarget);
  return (
    `vs deps-guard: refused \`${rerun}\` because ${rmTarget} is a symlink/junction to ${target}. ` +
    `Running ${cmd} through a linked node_modules empties or mutates the shared folder (breaking other worktrees and the live runtime). ` +
    `To give this folder its own node_modules, remove only the link (no trailing slash, no -r), then rerun:\n` +
    `  rm ${rmArg} && ${rerun}`
  );
}

/**
 * PATH-gate entry point for `npm`, `pnpm`, and `yarn`.
 * Returns a refusal string to block the command, or null to allow it.
 */
export function depsArgvRefusal(cmd, args = [], { cwd = process.cwd(), env = process.env } = {}) {
  if (!Object.hasOwn(MUTATING_BY_CMD, cmd)) return null;
  const parsed = parseDepsArgv(cmd, args, { env });
  if (!isMutatingDepsCommand(cmd, parsed)) return null;
  const baseCwd = path.resolve(cwd);
  const targetDir = parsed.dir ? path.resolve(baseCwd, parsed.dir) : baseCwd;
  // npm --prefix / -C sets localPrefix directly without walking up parent directories (idea-3762 L3).
  const linked = findLinkedNodeModules(targetDir, { walkUp: !(cmd === 'npm' && parsed.dir) });
  if (!linked) return null;
  return depsRefusalText(cmd, args, linked, baseCwd);
}
