// ONE literal-path module for chat file actions (Download / Attach to Conference room). Every action producer (renderer stamps,
// tool rows, attachment chips, md links) parses a path here, once, and consumes the result as-is: nothing downstream trims,
// re-normalises or rewrites backslashes. Platform-aware containment lives only in this file.
//
// Platform = the WORKSPACE's (cwd): Windows when it is a drive or UNC path, else POSIX. On POSIX a backslash is part of a
// file name, but the file server treats it as a separator, so a POSIX path that contains one is refused (never mapped to a
// different file). Whitespace is data and is never trimmed.

export type Platform = "posix" | "win";
/** `rel` is the workspace-relative path ("/"-separated; literal characters otherwise); `raw` is what was parsed. */
export type LiteralPath = { raw: string; platform: Platform; rel: string; name: string };

const WIN_ABS = /^(?:[A-Za-z]:[\\/]|\\\\)/;
export const platformOf = (cwd: string): Platform => (WIN_ABS.test(cwd) ? "win" : "posix");

/**
 * The ONE workspace-identity comparison (browser side). Platform-aware: a drive/UNC path is Windows (separators
 * interchangeable, case-insensitive); anything else is POSIX where `\\` is a literal name character, never a separator,
 * and case matters. Only trailing slashes are ignored. Mixed platforms are never the same workspace.
 */
export function sameWorkspace(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const pa = platformOf(a), pb = platformOf(b);
  if (pa !== pb) return false;
  if (pa === "win") {
    const n = (x: string) => x.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    return n(a) === n(b);
  }
  const n = (x: string) => x.replace(/\/+$/, "");
  return n(a) === n(b);
}

/** Parse `raw` (absolute inside `cwd`, or relative to it) into a literal workspace-relative path, or null if it is unsafe/outside. */
export function parseLiteral(raw: string, cwd: string | undefined): LiteralPath | null {
  if (typeof raw !== "string" || !raw || !cwd || raw.includes("\0")) return null;
  const platform = platformOf(cwd);
  let rel: string;
  if (platform === "win") {
    const p = raw.replaceAll("\\", "/");
    const base = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
    if (WIN_ABS.test(raw)) {
      if (p.split("/").some((s, i) => i > 0 && (s === "." || s === ".."))) return null;
      if (!p.toLowerCase().startsWith(base.toLowerCase() + "/")) return null; // drive paths are case-insensitive
      rel = p.slice(base.length + 1);
    } else if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
    else rel = p.replace(/^(\.\/)+/, "");
  } else {
    if (WIN_ABS.test(raw)) return null; // other platform's absolute
    if (raw.startsWith("/")) {
      const base = cwd.replace(/\/+$/, "");
      if (!raw.startsWith(base + "/")) return null;
      rel = raw.slice(base.length + 1);
    } else rel = raw.replace(/^(\.\/)+/, "");
    if (rel.includes("\\")) return null; // a backslash in the workspace-relative part: the file server would treat it as a separator
  }
  const segs = rel.split("/");
  if (segs.some((s) => s === "" || s === "." || s === ".." || (platform === "win" && s.includes(":")))) return null; // empty / trailing slash (a folder) / dot segments / NTFS streams
  return { raw, platform, rel, name: segs[segs.length - 1] };
}

const LINE_SUFFIX = /(?::|#L)(\d+)(?:-L?\d+|:\d+)?$/;
/** A path written in chat text (`src/a.ts:12`, `/abs/in/cwd.md`): the line suffix is display metadata and is cut before parsing. */
export const parseTokenLiteral = (token: string, cwd: string | undefined) => parseLiteral(token.replace(LINE_SUFFIX, ""), cwd);

/** A local-disk md link (`file:///…` or a drive path). Query/fragment first so a decoded %23/%3F stays in the name. UNC/remote hosts refused. */
export function parseHrefLiteral(href: string, cwd: string | undefined): LiteralPath | null {
  let raw = href.trim().replace(/[?#].*$/, "");
  if (/^file:/i.test(raw)) {
    const fm = /^file:\/\/(?:localhost)?(\/.*)?$/i.exec(raw);
    if (!fm?.[1]) return null;
    raw = /^\/[A-Za-z]:/.test(fm[1]) ? fm[1].slice(1) : fm[1];
  }
  let p: string;
  try { p = decodeURIComponent(raw); } catch { return null; } // the one place URL syntax is decoded
  if (/^(?:\\\\|\/\/)/.test(p)) return null;
  return parseLiteral(p, cwd);
}

/** Any path segment starting with "." (dotfile or hidden dir). */
export const isHiddenRel = (rel: string) => rel.split("/").some((s) => s.startsWith("."));
export const isAttachableRel = (rel: string) => /\.(md|markdown|txt)$/i.test(rel) && !isHiddenRel(rel);

/** Attributes the renderer stamps on a link/chip. The menu reads these back; it never re-parses text. */
export const FILE_ATTR = "data-vs-file";
export const CWD_ATTR = "data-vs-cwd";
export function actionAttrs(lit: LiteralPath | null, cwd: string | undefined): Record<string, string> {
  return lit && cwd ? { [FILE_ATTR]: lit.rel, [CWD_ATTR]: cwd } : {};
}
