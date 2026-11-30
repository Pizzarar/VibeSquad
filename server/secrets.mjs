import { execFileSync } from "node:child_process";

// Reads a GENERIC credential (as written by `cmdkey /generic:<target> /user:<u> /pass:<p>`) via advapi32 CredReadW.
// The target arrives through the VS_CRED_TARGET env var; it is never interpolated into this script or argv.
const READ_CRED_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class VsCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags; public uint Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredRead(string target, uint type, uint flags, out IntPtr cred);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buf);
  public static int LastError;
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) { LastError = Marshal.GetLastWin32Error(); return null; }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlobSize == 0) return "";
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return Encoding.Unicode.GetString(b);
    } finally { CredFree(p); }
  }
}
'@
$v = [VsCred]::Read($env:VS_CRED_TARGET)
if ($null -eq $v) {
  if ([VsCred]::LastError -eq 1168) { exit 3 }
  [Console]::Error.Write('win32=' + [VsCred]::LastError)
  exit 4
}
[Console]::Out.Write($v.TrimEnd([char]0))
`;

// Exit 3 = ERROR_NOT_FOUND (1168): no such credential. Any other CredRead failure (e.g. 1312
// ERROR_NO_SUCH_LOGON_SESSION over SSH) exits 4 with only "win32=<code>" on stderr, never on stdout.
const CRED_NOT_FOUND_EXIT = 3;

// Built from the target, the exit status, and a numeric win32 code / errno token only: never from stdout or any part
// of the exec error that could carry a value. No `cause`, for the same reason.
function credentialUnreadable(target, err) {
  const bits = [];
  if (Number.isInteger(err?.status)) bits.push(`exit ${err.status}`);
  const win32 = /win32=(\d{1,10})/.exec(String(err?.stderr ?? ""))?.[1];
  if (win32) bits.push(`win32 error ${win32}`);
  if (typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code)) bits.push(err.code);
  return new Error(
    `credential unreadable: Credential Manager target "${target}" could not be read` +
      (bits.length ? ` (${bits.join(", ")})` : "") +
      ". With no logon session (e.g. over SSH) the store is unavailable: run from an interactive session, or set the secret's env var.",
  );
}

/**
 * Reads a Windows generic credential; null when missing (or empty), or off Windows. A read failure (anything but
 * "not found": no logon session, powershell missing, Add-Type blocked...) is null too, unless `strict`, where it
 * throws "credential unreadable: ..." naming the target only (idea-1232).
 */
export function readCredential(target, { exec = execFileSync, platform = process.platform, strict = false } = {}) {
  if (platform !== "win32" || !target) return null;
  let out;
  try {
    out = exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", READ_CRED_SCRIPT], {
      env: { ...process.env, VS_CRED_TARGET: String(target) },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      windowsHide: true,
    });
  } catch (err) {
    if (!strict || err?.status === CRED_NOT_FOUND_EXIT) return null;
    throw credentialUnreadable(target, err);
  }
  const s = Buffer.isBuffer(out) ? out.toString("utf8") : out;
  return typeof s === "string" && s.length ? s : null;
}

/** readCredential that fails closed: not found = null, unreadable = throws. The updater key password reader. */
export function readCredentialOrThrow(target, deps = {}) {
  return readCredential(target, { ...deps, strict: true });
}

/**
 * env[envVar] if non-empty, else the credential at `target`; throws (without any value) when required and absent.
 * `emptyEnvWins`: an env var that is SET but empty is an explicit answer ("" = no secret), so the store is not read.
 */
export function resolveSecret({ envVar, target, required = false, emptyEnvWins = false }, { env = process.env, read = readCredential } = {}) {
  const fromEnv = envVar ? env[envVar] : undefined;
  if (fromEnv || (emptyEnvWins && fromEnv !== undefined)) return fromEnv;
  const fromStore = target ? read(target) : null;
  if (fromStore) return fromStore;
  if (required) {
    throw new Error(
      `Missing secret ${envVar || "(no env var)"}: set it in the environment or store it with ` +
        `\`cmdkey /generic:${target} /user:vibesquad /pass\` (credential target "${target}").`,
    );
  }
  return null;
}

/** Returns a copy of baseEnv with each `NAME: { envVar, target, required }` spec resolved; missing optional ones omitted. */
export function withSecretEnv(baseEnv, specs, deps) {
  const out = { ...baseEnv };
  for (const [name, spec] of Object.entries(specs || {})) {
    const v = resolveSecret(spec, deps);
    if (v != null) out[name] = v;
  }
  return out;
}

/**
 * The updater minisign key password: TAURI_SIGNING_PRIVATE_KEY_PASSWORD wins (set-but-empty = "no password", store
 * not read), else the generic credential "vibesquad/updater-key". Optional, so an unpassworded key still builds.
 * The one spec both `tauri build` (createUpdaterArtifacts signs inside the build) and `tauri signer sign` use.
 */
export const UPDATER_KEY_PASSWORD = Object.freeze({ envVar: "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", target: "vibesquad/updater-key", required: false, emptyEnvWins: true });

/**
 * Resolves UPDATER_KEY_PASSWORD; "" when the env var is set-but-empty or the credential is not found (tauri reads ""
 * as "no password"). An unreadable store throws (readCredentialOrThrow), so a passworded key never gets a silent "".
 * Never logs the value.
 */
export function resolveUpdaterKeyPassword({ env = process.env, read = readCredentialOrThrow } = {}) {
  return resolveSecret(UPDATER_KEY_PASSWORD, { env, read }) ?? "";
}

/**
 * Entry points call this first: returns a snapshot of `procEnv` (password included, for the resolver) and deletes
 * the password from `procEnv` itself, so a child spawned without an explicit env (git, gh, taskkill, openssl...)
 * can never inherit it.
 */
export function detachUpdaterKeyPassword(procEnv = process.env) {
  const snapshot = { ...procEnv };
  deleteUpdaterKeyPassword(procEnv);
  return snapshot;
}

/**
 * Copy of `env` with `dir` appended to its search path. The snapshot from detachUpdaterKeyPassword is a plain object,
 * so on win32 its key keeps the OS case ("Path") and `env.PATH` misses it: every case variant is read and dropped
 * here, and exactly one PATH key carries original + dir. POSIX: only the exact PATH key, joined with ":".
 * The delimiter follows `platform` (= path.delimiter on the real one), so tests can model win32 anywhere.
 * idea-1236: trailing delimiters on the original are dropped (no empty segment, no ";;"), and `dir` is not appended
 * when it is already a segment (win32: case-insensitive; both: a trailing slash/backslash is ignored).
 */
export function appendPathEntry(env, dir, { platform = process.platform } = {}) {
  const out = { ...env };
  const win = platform === "win32";
  let original = "";
  if (win) {
    for (const key of Object.keys(out)) {
      if (key.toUpperCase() !== "PATH") continue;
      if (!original && out[key]) original = out[key];
      delete out[key];
    }
  } else {
    original = out.PATH || "";
  }
  const delim = win ? ";" : ":";
  const base = original.replace(win ? /;+$/ : /:+$/, "");
  const norm = (p) => (win ? p.replace(/[\\/]+$/, "").toLowerCase() : p.replace(/\/+$/, ""));
  const present = !dir || base.split(delim).some((seg) => seg && norm(seg) === norm(dir));
  out.PATH = present ? base : base ? `${base}${delim}${dir}` : dir;
  return out;
}

/** Copy of env without the updater key password: for every child except `tauri build` and `tauri signer sign`. */
export function withoutUpdaterKeyPassword(env) {
  const out = { ...env };
  deleteUpdaterKeyPassword(out);
  return out;
}

// Windows env names are case-insensitive: a child sees "tauri_signing_private_key_password" as the password too, so
// every case variant goes (on every platform: stripping a look-alike is harmless).
function deleteUpdaterKeyPassword(env) {
  const name = UPDATER_KEY_PASSWORD.envVar.toUpperCase();
  for (const key of Object.keys(env)) if (key.toUpperCase() === name) delete env[key];
  delete env[UPDATER_KEY_PASSWORD.envVar];
}

/**
 * Child envs for a desktop build. `plain` (npm, git, taskkill, anything else) never carries the password; `tauri`
 * (`tauri build`, which signs updater artifacts) and `signer` (`tauri signer sign`) do. The password is resolved
 * once, and only when there is a key (`keyPath`, or an inline TAURI_SIGNING_PRIVATE_KEY).
 */
export function updaterKeyChildEnvs(baseEnv, { keyPath = "", read = readCredentialOrThrow } = {}) {
  const plain = withoutUpdaterKeyPassword(baseEnv);
  if (!keyPath && !baseEnv.TAURI_SIGNING_PRIVATE_KEY) return { plain, tauri: plain, signer: null };
  const password = resolveUpdaterKeyPassword({ env: baseEnv, read });
  const tauri = { ...plain, ...(keyPath ? { TAURI_SIGNING_PRIVATE_KEY: keyPath } : {}), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password };
  const signer = keyPath ? { ...plain, TAURI_SIGNING_PRIVATE_KEY_PATH: keyPath, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password } : null;
  if (signer) delete signer.TAURI_SIGNING_PRIVATE_KEY;
  return { plain, tauri, signer };
}
