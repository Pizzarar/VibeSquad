// Detects repo-path tokens in chat text so they can open in the Files dock.
// Every chat path goes through parseFileToken; nothing links without passing it.
import { parseLiteral, parseTokenLiteral, platformOf, sameWorkspace, type LiteralPath } from "./literalPath.ts";
export { sameWorkspace };

export type FileTarget = { path: string; line: number | null; isDir: boolean };

/** `backticked`: the token came from inline code, so folders and root files (`README.md:10`) may link. */
export type ParseOpts = { backticked?: boolean };

const PATH_CHARS = /^[\w.\-\/\x5c]+$/;
const EXT = /\.[A-Za-z][A-Za-z0-9]{0,5}$/;
const LINE_SUFFIX = /(?::|#L)(\d+)(?:-L?\d+|:\d+)?$/; // :12  :12-20  :12:5 (col ignored)  #L12
// A folder link needs a recognisable top-level dir; `and/or/` and `2026/11/` are prose.
const KNOWN_TOP_DIRS = new Set([
  "src", "docs", "doc", "test", "tests", "scratch", "server", "scripts", "public", "cli", "plugin", "plugins",
  "lib", "dist", "build", "assets", "app", "packages", "tools", "examples", "src-tauri", "node_modules",
]);

/**
 * Normalise a repo-relative path (backslashes, leading `./`) and confine it to the repo:
 * absolute paths, drive letters, `~` and any `..` segment are rejected. Returns null if unsafe.
 */
export function normalizeRepoPath(raw: string): string | null {
  const p = raw.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  if (!p || p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) return null;
  if (p.split("/").some((seg) => seg === "..")) return null;
  return p;
}

/** Parse a token as a repo path (`dir/file.ext[:12|:12-20|#L12]`, or `dir/` when backticked), or null. */
export function parseFileToken(raw: string, opts: ParseOpts = {}): FileTarget | null {
  let s = raw.trim();
  if (!s || /\s/.test(s) || s.includes("://") || s.startsWith("@")) return null;
  let line: number | null = null;
  const lm = LINE_SUFFIX.exec(s);
  if (lm) {
    line = parseInt(lm[1], 10);
    s = s.slice(0, lm.index);
  }
  if (!PATH_CHARS.test(s)) return null;
  const path = normalizeRepoPath(s);
  if (!path) return null;
  if (path.endsWith("/")) {
    if (!opts.backticked || line !== null) return null;
    const segs = path.split("/").filter(Boolean);
    if (!segs.length || !segs.every((g) => /[A-Za-z]/.test(g))) return null;
    if (!KNOWN_TOP_DIRS.has(segs[0]) && !segs[0].startsWith(".")) return null;
    return { path: segs.join("/"), line: null, isDir: true };
  }
  if (!path.includes("/") && !opts.backticked) return null;
  const last = path.slice(path.lastIndexOf("/") + 1);
  if (!EXT.test(last)) return null;
  return { path, line, isDir: false };
}

/**
 * The click target + action literal for a path token written in chat. With a known workspace the literal parser is the ONLY
 * authority: refused (POSIX backslash, outside, dot segments) means no link at all, never a rewritten different file. Without
 * a workspace there is no platform to say what a backslash means, so such a token does not link; separator-free tokens keep the
 * plain repo-path fallback (no actions without a workspace).
 */
export function literalClickTarget(tgt0: FileTarget | null, raw: string, cwd: string | undefined): { tgt: FileTarget | null; lit: LiteralPath | null } {
  if (!tgt0 || /\s/.test(raw)) return { tgt: null, lit: null }; // whitespace is data: never trimmed into a different path
  // A directory token with backslash separators is a path only on a Windows workspace; elsewhere (or with no workspace) it is refused.
  if (tgt0.isDir) return { tgt: raw.includes("\\") && !(cwd && platformOf(cwd) === "win") ? null : tgt0, lit: null };
  if (cwd) {
    const lit = parseTokenLiteral(raw, cwd);
    return lit ? { tgt: { path: lit.rel, line: tgt0.line, isDir: false }, lit } : { tgt: null, lit: null };
  }
  return raw.includes("\\") ? { tgt: null, lit: null } : { tgt: tgt0, lit: null };
}

/** Bare (unquoted) path matcher used by renderInline; every hit is still validated by parseFileToken. */
export const BARE_PATH_RE = /(?<![\w@.\/\x5c:#~-])((?:[\w.\-]+[\/\x5c])+(?:[\w.\-]*[\w\/])?)/g;

/** Targets that renderInline would linkify as bare paths in `text` (path:line forms use the older patterns). */
export function bareFileTargets(text: string): FileTarget[] {
  const out: FileTarget[] = [];
  for (const m of text.matchAll(new RegExp(BARE_PATH_RE.source, "g"))) {
    const t = parseFileToken(m[1]);
    if (t) out.push(t);
  }
  return out;
}

// ── pending open request (clicks made while the dock is closed) ──────────────────

export const PENDING_TTL_MS = 2000;
export type PendingOpen = { tab: string; filePath: string; line?: number; nonce: number; at: number };

/** Only a Files target with a file/folder is worth keeping; anything else is dropped. */
export function makePending(
  tab: string, opts: { filePath?: string; line?: number } | undefined, nonce: number, now = Date.now(),
): PendingOpen | null {
  if (tab !== "Files" || !opts?.filePath) return null;
  return { tab, filePath: opts.filePath, line: opts.line, nonce, at: now };
}

/** Returns the pending request if it is still fresh, else null. */
export function claimPending(p: PendingOpen | null, now = Date.now()): PendingOpen | null {
  return p && now - p.at <= PENDING_TTL_MS ? p : null;
}

// ── bare filenames (no folder) ───────────────────────────────────────────────────
// `pingrid-menu-500.png` only becomes a link if the repo has exactly one file with that name;
// the VS server answers (GET /__vibesquad/fs/resolve) and results are cached per agent.

const BARE_NAME_EXT = /\.(png|jpe?g|gif|webp|svg|md|mdx|txt|json|ts|tsx|js|jsx|mjs|cjs|css|html|rs|toml|ya?ml|py|sh|ps1|pdf|csv|cfg|ini|gd|tscn|mp4|mp3|wav)$/i;
/** Bare filename candidate regex (renderInline); each hit is still checked by isBareNameCandidate + the server. */
export const BARE_NAME_RE = /(?<![\w@.\/\x5c:#~-])(\w[\w.\-]*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w\/\x5c])/g;

export function isBareNameCandidate(name: string): boolean {
  return !name.includes("/") && !name.includes("\\") && BARE_NAME_EXT.test(name);
}

type Resolved = string | null | undefined; // undefined = not asked yet / in flight
// Results are keyed by agent + WORKSPACE + name: a new workspace is a new key, so nothing resolved against an old one can answer.
const resolved = new Map<string, string | null>();
const retryAt = new Map<string, number>(); // transient failures (no verdict from the server): ask again after the delay
const inflight = new Set<string>();
const timers = new Set<ReturnType<typeof setTimeout>>();
let generation = 0; // bumped by every invalidation
const listeners = new Set<() => void>();
let version = 0;
const RETRY_MS = 5000;
const notify = () => { version++; listeners.forEach((l) => l()); };
export const subscribeBareNames = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
export const bareNamesVersion = () => version;

/**
 * Cached repo path for a bare name in `cwd` (null = zero or several matches); kicks off the lookup on first sight. The server
 * echoes the workspace it resolved in: an answer for any other workspace is rejected, never cached as this one's.
 * No known workspace = no lookup and nothing cached (the early miss that would stick).
 */
export function lookupBareName(agentId: string | undefined, cwd: string | undefined, name: string, fetcher: typeof fetch = fetch): Resolved {
  if (!agentId || !cwd || !isBareNameCandidate(name)) return null;
  const key = `${agentId}\0${cwd}\0${name}`;
  if (resolved.has(key)) return resolved.get(key);
  if ((retryAt.get(key) ?? 0) > Date.now()) return null;
  if (!inflight.has(key)) {
    inflight.add(key);
    const gen = generation; // an invalidation (reconnect / roster update) while this is in flight makes its answer stale
    const retryLater = () => {
      if (gen !== generation) return;
      retryAt.set(key, Date.now() + RETRY_MS);
      // A quiet timeline has no other trigger: wake the subscribers once the cooldown ends so the lookup is asked again.
      const t = setTimeout(() => { timers.delete(t); if (gen === generation) notify(); }, RETRY_MS + 1);
      (t as { unref?: () => void }).unref?.();
      timers.add(t);
    };
    fetcher(`/__vibesquad/fs/resolve?agentId=${encodeURIComponent(agentId)}&name=${encodeURIComponent(name)}`)
      .then((r) => r.json())
      .then((j) => {
        if (gen !== generation) return; // stale: installs neither a verdict, a miss nor a cooldown
        if (j?.ok && sameWorkspace(j.cwd, cwd)) { resolved.set(key, typeof j.path === "string" ? j.path : null); retryAt.delete(key); }
        else retryLater(); // error or another workspace's answer: not a verdict
      })
      .catch(retryLater)
      .finally(() => {
        if (gen === generation) inflight.delete(key);
        if (gen !== generation || resolved.get(key)) notify(); // stale: subscribers ask again under the new generation; a miss changes nothing on screen
      });
  }
  return undefined;
}
/** An authoritative workspace update or a reconnect: every unresolved verdict and cooldown is dropped and in-flight answers go stale; positives stay keyed. */
export function invalidateBareNameMisses() {
  generation++;
  for (const [k, v] of resolved) if (v === null) resolved.delete(k);
  retryAt.clear();
  inflight.clear();
  for (const t of timers) clearTimeout(t);
  timers.clear();
  notify();
}
export const _resetBareNames = () => { generation++; resolved.clear(); inflight.clear(); retryAt.clear(); for (const t of timers) clearTimeout(t); timers.clear(); };

/** A markdown link href that points at the local disk (`file:` URL, drive path or UNC), not the web. */
export const isLocalHref = (href: string) => /^(?:file:|[A-Za-z]:[\x5c/]|[\x5c/]{2})/i.test(href.trim());

export type LocalLinkTarget = { path: string; line: null; isDir: false } | { path: null; name: string };

/**
 * Map a local-disk md link to something the Files dock can open. Inside the agent's cwd → repo-relative;
 * inside a sanctuary worktree (`…/worktrees/<repo>/<unit>/…`) → from `worktrees` on, which the server's
 * findInWorktrees resolves; anything else → `{ path: null, name }` so the caller can say why nothing opened.
 * Only `file:///` (or `file://localhost/`) + a drive or POSIX path and plain drive paths are accepted: UNC in any
 * form, remote hosts, undecodable text and any `.`/`..` segment are refused.
 */
export function localLinkTarget(href: string, cwd?: string): LocalLinkTarget {
  const miss = (text: string): LocalLinkTarget => ({ path: null, name: text.split(/[\x5c/]/).filter(Boolean).pop() ?? text });
  // Query/fragment go first so a decoded %23 or %3F in a filename survives. URL decoding happens here, at the href boundary, and nowhere else.
  let raw = href.trim().replace(/[?#].*$/, "");
  const fm = /^file:\/\/(?:localhost)?(\/.*)?$/i.exec(raw);
  if (/^file:/i.test(raw)) {
    if (!fm || !fm[1]) return miss(raw);
    raw = /^\/[A-Za-z]:/.test(fm[1]) ? fm[1].slice(1) : fm[1]; // drive paths lose the URL slash, POSIX keeps it
  }
  let p: string;
  try { p = decodeURIComponent(raw); } catch { return miss(raw); }
  return localPathTarget(p, cwd);
}

/**
 * An already-literal local path (no URL syntax): inside `cwd` it is parsed by the ONE literal parser (so it is the same
 * workspace-relative path Download reads); inside a sanctuary worktree it keeps `worktrees/…`. Backslashes are separators only
 * for drive paths; in a POSIX path they are file-name data and the path is refused rather than rewritten.
 */
export function localPathTarget(p0: string, cwd?: string): LocalLinkTarget {
  const miss = (text: string): LocalLinkTarget => ({ path: null, name: text.split(/[\x5c/]/).filter(Boolean).pop() ?? text });
  const drive = /^[A-Za-z]:[\x5c/]/.test(p0);
  if (!drive && p0.includes("\\")) return miss(p0);
  const p = drive ? p0.replaceAll("\\", "/") : p0;
  if (!/^(?:[A-Za-z]:\/|\/(?!\/))/.test(p) || p.split("/").some((seg) => seg === "." || seg === "..")) return miss(p);
  const lit = cwd ? parseLiteral(p, cwd) : null;
  if (lit) return { path: lit.rel, line: null, isDir: false };
  const wt = /\/worktrees\/([^/]+\/[^/]+\/.+)$/i.exec(p);
  const rel = wt ? normalizeRepoPath(`worktrees/${wt[1]}`) : null;
  return rel ? { path: rel, line: null, isDir: false } : miss(p);
}

/**
 * The bare filename a token spells, or null. Decided from the ORIGINAL bytes minus only the recognised line suffix: any token
 * the syntax parser would change (whitespace, separators of either kind, `./`, trailing punctuation) is NOT a bare name and goes
 * through the literal gate. The lookup uses exactly this name (case kept), never the parser's normalised path.
 */
export function bareNameOf(raw: string): string | null {
  const name = raw.replace(LINE_SUFFIX, "");
  // One filename: no whitespace, no separator of either kind (so no ./ ../ prefix). A leading hyphen or dot is fine (`-Guide.md`, `.hidden.md`
  // go to the index like any other single filename); the caller additionally requires the parser to leave the token unchanged.
  return /^[^\s\x5c/]+$/.test(name) && EXT.test(name) ? name : null;
}
export const isBareNameToken = (raw: string): boolean => bareNameOf(raw) !== null;

const ABS_INLINE = /^(?:[A-Za-z]:[\x5c/]|\/(?!\/))/;
/** True when an inline-code token is an absolute path: its parsed target is already repo-root-resolved, never a bare name to look up. */
export const isAbsInlinePath = (raw: string): boolean => ABS_INLINE.test(raw);

/**
 * Inline-code path that may be absolute (`C:\Users\you\repo\a.ts:42`, `/home/you/a.ts:3:7`): routed through the
 * same localLinkTarget mapping as md links (cwd-relative or sanctuary worktree), else the repo-relative parser.
 * Needs a file extension, so `C:\Windows` or `/usr/bin` stay plain code.
 */
export function parseInlineCodePath(raw: string, cwd?: string): FileTarget | null {
  const s = raw; // whitespace is data: never trimmed before the literal is parsed
  if (!ABS_INLINE.test(s) || /\s/.test(s) || s.includes("://")) return parseFileToken(raw, { backticked: true });
  let line: number | null = null;
  let p = s;
  const lm = LINE_SUFFIX.exec(p);
  if (lm) { line = parseInt(lm[1], 10); p = p.slice(0, lm.index); }
  if (!EXT.test(p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1))) return null;
  const t = localPathTarget(p, cwd); // literal: no URL decoding for a path written in code
  return t.path === null ? null : { path: t.path, line, isDir: false };
}
