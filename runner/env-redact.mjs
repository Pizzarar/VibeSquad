#!/usr/bin/env node
// idea-2832 / idea-2943: `env` and `printenv` for a Review worker (runner/git-guard.mjs envRedactShimDir / readOnlyGitShimDir
// write the shims that exec this). A dump (`env`, `env -u X`, `printenv`) prints every variable with secret values redacted
// (redactEnvLine). `printenv NAME` prints one value, redacted when NAME or the value is a secret. `env [NAME=v] cmd ...` runs
// the real env unchanged. Hard gate guarded (R0): secrets. Not a sandbox: a program that reads its own environment sees it.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENV_SHIM_MARKER = 'VibeSquad Review env redaction shim';
const REDACTED = '<redacted by VibeSquad Review>';

/** Env var names whose values are secrets (VS_AGENT_TOKEN, *_API_KEY, PGPASSWORD, FOO_PASSPHRASE, ACCESSTOKEN ...). */
export const SECRET_ENV_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSPHRASE|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|OAUTH)|(?:^|_)(?:AUTH|PAT)(?:_|$)|_KEY$/i;
/** Values that look like a credential anywhere in the value (including `Bearer ghp_...` and multiline values). */
const SECRET_VALUE = /\b(?:sk-|sk_|rk_|ghp_|gho_|ghs_|ghu_|ghr_|github_pat_|glpat-|xox[abprs]-|AKIA[0-9A-Z]{8}|ASIA[0-9A-Z]{8}|AIza|xai-|ya29\.|npm_|eyJ[\w-]{8,}\.[\w-]{8,}\.)/;

export const isSecretEnvName = (name) => SECRET_ENV_NAME.test(String(name ?? ''));
export const isSecretValue = (value) => SECRET_VALUE.test(String(value ?? ''));

/** One `NAME=value` env line with a secret value replaced (by name, by value shape, or URL credentials). */
export function redactEnvLine(line) {
  const eq = line.indexOf('=');
  if (eq <= 0) return line;
  const name = line.slice(0, eq);
  const value = line.slice(eq + 1);
  if (isSecretEnvName(name) || isSecretValue(value)) return `${name}=${REDACTED}`;
  return `${name}=${value.replace(/(\b[a-z][\w+.-]*:\/\/)(?:([^\s:/@]+):)?[^\s@/]+@/gi, (_, scheme, user) =>
    (user ? `${scheme}${user}:<redacted>@` : `${scheme}<redacted>@`))}`;
}

/** The real `name` on PATH: the first that is not a redaction shim (falls back to /usr/bin, /bin). */
export function realBinary(name, env = process.env) {
  const dirs = [...String(env.PATH ?? '').split(path.delimiter), '/usr/bin', '/bin'];
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    try { if (readFileSync(file, 'utf8').slice(0, 400).includes(ENV_SHIM_MARKER)) continue; } catch { /* binary: real */ }
    return file;
  }
  return null;
}

/**
 * Pure: what `env args` does with environment `base`. { run: true } = a command follows (hand it to the real env),
 * { out, status } = the redacted dump text, or { out: '', err, status } = fail-closed rejection of an unsupported option.
 */
export function envPlan(args, base) {
  let vars = { ...base };
  let sep = '\n';
  let optsDone = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!optsDone) {
      if (a === '--') { optsDone = true; continue; }
      if (a === '-i' || a === '--ignore-environment' || a === '-') { vars = {}; continue; }
      if (a === '-0' || a === '--null') { sep = '\0'; continue; }
      if (a === '-u' || a === '--unset') {
        if (i + 1 >= args.length) return { out: '', err: `vs env-redact: option \`${a}\` requires an argument\n`, status: 125 };
        delete vars[args[++i]];
        continue;
      }
      if (a.startsWith('--unset=')) { delete vars[a.slice(8)]; continue; }
      if (/^-u./.test(a)) { delete vars[a.slice(2)]; continue; }
      if (a === '-C' || a === '--chdir') {
        if (i + 1 >= args.length) return { out: '', err: `vs env-redact: option \`${a}\` requires an argument\n`, status: 125 };
        i++;
        continue;
      }
      if (/^-C./.test(a) || a.startsWith('--chdir=') || a === '-v' || a === '--debug') continue;
      // Fail closed on unrecognized options (never delegate to native `env`, which could dump the unredacted environment).
      if (a.startsWith('-') && a.length > 1) {
        return { out: '', err: `vs env-redact: unsupported env option \`${a}\` (fail closed)\n`, status: 125 };
      }
      optsDone = true;
    }
    const eq = a.indexOf('=');
    if (eq > 0) { vars[a.slice(0, eq)] = a.slice(eq + 1); continue; }
    return { run: true };
  }
  return { out: dump(vars, sep), status: 0 };
}

function dump(vars, sep) {
  return Object.entries(vars).map(([k, v]) => redactEnvLine(`${k}=${v}`) + sep).join('');
}

/** Pure: `printenv args` over `base`: { out, status, err? }. Never delegates to native `printenv`. */
export function printenvPlan(args, base) {
  let sep = '\n';
  let optsDone = false;
  const names = [];
  for (const a of args) {
    if (!optsDone && a === '--') { optsDone = true; continue; }
    if (!optsDone && (a === '-0' || a === '--null')) { sep = '\0'; continue; }
    if (!optsDone && a.startsWith('-')) {
      return { out: '', err: `vs env-redact: unsupported printenv option \`${a}\` (fail closed)\n`, status: 2 };
    }
    names.push(a);
  }
  if (!names.length) return { out: dump(base, sep), status: 0 };
  let out = '';
  let status = 0;
  for (const n of names) {
    if (!Object.hasOwn(base, n)) { status = 1; continue; }
    const v = base[n];
    out += (isSecretEnvName(n) || isSecretValue(v) ? REDACTED : redactEnvLine(`x=${v}`).slice(2)) + sep;
  }
  return { out, status };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [tool, ...args] = process.argv.slice(2);
  const plan = tool === 'printenv' ? printenvPlan(args, process.env) : envPlan(args, process.env);
  if (plan.run) {
    const real = realBinary('env');
    if (!real) { process.stderr.write(`vs env-redact: no real ${tool} on PATH\n`); process.exit(127); }
    const r = spawnSync(real, args, { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  }
  if (plan.err) process.stderr.write(plan.err);
  if (plan.out) process.stdout.write(plan.out);
  process.exit(plan.status ?? 0);
}
