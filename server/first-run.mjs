// First-run checklist: detects registry CLIs and git. Only an agent CLI is required.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, posix, win32 } from "node:path";
import { PROVIDERS } from "./provider-registry.mjs";
import { coordinatorProviders } from "./coordinator-profiles.mjs";
import { extraPathEntriesAsync, mergePathLists } from "./posix-path.mjs";

const IS_WIN = process.platform === "win32";

function onPath(names, env = process.env, has = existsSync, delim = delimiter, pj = posix.join) {
  const dirs = String(env.PATH ?? env.Path ?? "").split(delim).filter(Boolean);
  for (const dir of dirs) for (const n of names) if (has(pj(dir, n))) return pj(dir, n);
  return null;
}

function versionOf(cmd, args) {
  return new Promise((ok) => {
    try {
      execFile(cmd, args, { timeout: 2500, windowsHide: true, shell: IS_WIN && /\.(cmd|bat)$/i.test(cmd) }, (err, out) => {
        const m = !err && String(out).match(/\d+\.\d+\.\d+/);
        ok(m ? m[0] : null);
      });
    } catch {
      ok(null);
    }
  });
}

function findCli(cli, aliases, env, win, has, delim, join, home) {
  const names = [cli, ...aliases];
  const bins = win ? names.flatMap((name) => [name + ".exe", name + ".cmd", name + ".bat"]) : names;
  const hit = onPath(bins, env, has, delim, join);
  if (hit) return hit;

  const dirs = [
    win && env.APPDATA && join(env.APPDATA, "npm"),
    join(home, ".local", "bin"),
    win && env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", cli),
  ].filter(Boolean);
  return onPath(bins, { PATH: dirs.join(delim) }, has, delim, join);
}

// A6: off win32 a thin PATH (systemd user unit) is widened with the login-shell PATH + npm-prefix/nvm/fnm/volta dirs. The
// probe is async (never blocks the event loop on the HTTP status route) and runs once per process; the base PATH is merged per call.
let extrasOnce;
const defaultExtras = (env) => (extrasOnce ??= extraPathEntriesAsync(env));

export async function inspectFirstRunStatus(opts = {}) {
  const baseEnv = opts.env ?? process.env;
  const win = (opts.platform ?? process.platform) === "win32";
  const has = opts.exists ?? existsSync;
  let env = baseEnv;
  if (!win) {
    try { // opts.augmentPath(env) -> extra PATH string/array (tests); default = cached async probe
      const extra = opts.augmentPath ? await opts.augmentPath(baseEnv) : await defaultExtras(baseEnv);
      env = { ...baseEnv, PATH: mergePathLists(baseEnv.PATH ?? baseEnv.Path ?? "", extra || []).join(":") };
    } catch { env = baseEnv; }
  }
  const delim = win ? ";" : ":";
  const probe = opts.probeVersions !== false;

  const { join } = win ? win32 : posix;
  const home = (win ? env.USERPROFILE : env.HOME) || homedir();
  const registry = opts.registry ?? PROVIDERS;
  const statusByProvider = new Map(coordinatorProviders(registry).map(({ id, status }) => [id, status]));
  const gitBin = onPath(win ? ["git.exe", "git.cmd"] : ["git"], env, has, delim, join);
  const [providers, gitVersion] = await Promise.all([
    Promise.all(Object.entries(registry).map(async ([id, { cli, label, setup = {} }]) => {
      const { aliases = [], installUrl, loginHint, credentials = [], dataCredentials, installationMarker } = setup;
      const bin = findCli(cli, aliases, env, win, has, delim, join, home);
      const hasHomeFile = (file) => has(join(home, ...file.split("/")));
      return {
        id, label, cli, status: statusByProvider.get(id),
        installed: Boolean(bin || (installationMarker && hasHomeFile(installationMarker))),
        loggedIn: dataCredentials && env.XDG_DATA_HOME
          ? has(join(env.XDG_DATA_HOME, ...dataCredentials.split("/")))
          : credentials.some(hasHomeFile),
        version: probe && bin ? await versionOf(bin, ["--version"]) : null,
        installUrl, loginHint,
      };
    })),
    probe && gitBin ? versionOf(gitBin, ["--version"]) : null,
  ]);

  return {
    providers,
    // Keep the original status fields for existing clients.
    ...Object.fromEntries(providers.flatMap(provider => {
      const key = registry[provider.id].setup?.legacyKey;
      return key ? [[key, provider]] : [];
    })),
    git: { installed: Boolean(gitBin), version: gitVersion, installUrl: "https://git-scm.com/downloads" },
    ready: providers.some(({ installed, status }) => installed && status === "active"),
  };
}
