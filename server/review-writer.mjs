// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): Review routing never fails over into the writer's provider family.
// Rule text (server/profiles.mjs:137): "Review on a different provider family than the writer ... If that reviewer is
// capped, the block waits (the same family can't review its own work)." A same-family review is void, so routing one is
// a wasted run: the Review chain drops the writer's family, and when every other family is capped the spawn refuses with
// "review waits: <family> capped until <reset>".
//
// Pure helpers (no file or network reads). Writer family sources (UNION, never either/or):
//   (a) an explicit label on the Review spawn: `writerFamily` / `writer-family` / `writer` (a family, provider or model id);
//   (b) every branch the spawn points at (`branch` / `unit` label AND the worktree basename of the spawn cwd) -> the
//       implementer runs that worked there (agent list), judged with the verdict gate's own reviewer test (verdict.mjs
//       isReviewerAgent, read only).
// Security (tierA): a caller label can only ADD writer families, never remove the branch record's. A label claiming
// "gemini" on a Claude-written branch still excludes claude, so a forged label cannot route a same-family review.
// Unknown writer = today's chain, plus a `review-writer=unknown` metric line.
import path from "node:path";
import { AGY_CLAUDE_FAMILY } from "./model-ids.mjs";
import { normalizeProviderFamily, quotaHardLine, spawnFamily, usageEntryStatus, usageEntryWindows, usageOverLine } from "./provider-failover.mjs";
import { isReviewerAgent } from "./verdict.mjs";

/** Spawn label + env twin carrying the resolved writer family (written by spawn_worker only; Paseo hands the hook env). */
export const WRITER_FAMILY_LABEL = "vs.writer-family";
export const WRITER_FAMILY_ENV = "VS_WRITER_FAMILY";
/** Where the stamped writer family came from (label | branch | label+branch), for the route metric only (never trusted). */
export const WRITER_SOURCE_LABEL = "vs.writer-source";
export const WRITER_SOURCE_ENV = "VS_WRITER_SOURCE";
/** Caller labels that name the writer explicitly (source a). */
export const WRITER_LABEL_KEYS = Object.freeze(["writerFamily", "writer-family", "writer", "vs.writer-family"]);

/** The review families: who can review whom. Claude direct and Claude on agy are one family (same models). */
export const REVIEW_FAMILIES = Object.freeze(["claude", "gemini", "opencode"]);

/** Bare Claude model names with an optional version/effort suffix: fable, opus-5-5, sonnet-5-5-medium, haiku. */
const BARE_CLAUDE_RE = /^(?:sonnet|opus|haiku|fable)(?:$|[-_.\d])/;

/**
 * Review family of a provider/model pair, a route family ("agy-claude"), or a bare id ("claude-sonnet-5-5", "gemini",
 * "deepseek/deepseek-v4-pro"). claude + agy-claude (any Claude model: Opus, Sonnet, Haiku, Fable) = "claude";
 * antigravity-cli with a Gemini model = "gemini"; opencode/deepseek = "opencode". "" when unknown.
 */
export function reviewFamilyOf(provider, model = "") {
  const p = String(provider ?? "").trim().toLowerCase();
  const m = String(model ?? "").trim().toLowerCase();
  if (!p && !m) return "";
  if (p === "gemini" || p === "google") return "gemini";
  if (p === "deepseek" || p.startsWith("deepseek/") || p.startsWith("deepseek-") || m.startsWith("deepseek")) return "opencode";
  if (!p) return reviewFamilyOf(m);
  if (p === AGY_CLAUDE_FAMILY) return "claude";
  // A bare Claude model name ("fable", "opus-5-5", "sonnet"): the claude family (spawnFamily knows only some of them).
  if (BARE_CLAUDE_RE.test(p)) return "claude";
  // A bare model id in the provider slot ("claude-opus-5-5", "gemini-4-neon").
  const fam = spawnFamily(p, m) || normalizeProviderFamily(p);
  if (fam === "claude" || fam === AGY_CLAUDE_FAMILY) return "claude";
  if (fam === "antigravity-cli") {
    // agy serving a Claude model is agy-claude: the claude review family (an Implement run on agy-claude wrote Claude work).
    if (m.startsWith("claude") || BARE_CLAUDE_RE.test(m)) return "claude";
    // agy serving a non-Claude, non-Gemini model (the claude-gpt pool's GPT ids) is neither family we route reviews to.
    if (m && !m.startsWith("gemini")) return "";
    return "gemini";
  }
  if (fam === "opencode") return "opencode";
  return "";
}

/** Route families (resolveRoute order entries) that belong to a review family. */
export function routeFamiliesOf(reviewFamily) {
  if (reviewFamily === "claude") return ["claude", AGY_CLAUDE_FAMILY];
  if (reviewFamily === "gemini") return ["antigravity-cli"];
  if (reviewFamily === "opencode") return ["opencode"];
  return [];
}

const clean = (v) => (typeof v === "string" ? v.trim() : "");

/** Families named by a comma/plus list ("claude", "claude+gemini"); unknown tokens dropped, order kept, deduped. */
export function parseWriterFamilies(raw) {
  const out = [];
  for (const tok of clean(String(raw ?? "")).split(/[+,\s]+/)) {
    const f = reviewFamilyOf(tok);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

/** Source (a): the writer families every explicit spawn label names (union across WRITER_LABEL_KEYS), [] when none. */
export function explicitWriterFamilies(labels) {
  const out = [];
  for (const k of WRITER_LABEL_KEYS) {
    for (const f of parseWriterFamilies(clean(labels?.[k]))) if (!out.includes(f)) out.push(f);
  }
  return out;
}

/** Last path segment of a cwd, lowercased ("" for a main checkout with no /worktrees/ segment). */
export function worktreeNameOfCwd(cwd) {
  const norm = clean(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/\/worktrees\//i.test(norm)) return "";
  return norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
}

/** The unit branch a Review spawn is about: `branch` / `unit` label, else the worktree it runs in. "" when unknown. */
export function reviewBranchOf(labels, cwd) {
  return reviewBranchesOf(labels, cwd)[0] ?? "";
}

/**
 * Every branch name a Review spawn points at: `branch` label, `unit` label and the spawn cwd's worktree basename (deduped,
 * that order). All are looked up, so a `branch` label naming some other unit cannot hide the worktree's real writer.
 */
export function reviewBranchesOf(labels, cwd) {
  const out = [];
  for (const raw of [clean(labels?.branch), clean(labels?.unit), worktreeNameOfCwd(cwd)]) {
    const b = raw.replace(/^origin\//, "").toLowerCase();
    if (b && !out.includes(b)) out.push(b);
  }
  return out;
}

/** True when an agent record is an implementer-side run for writer-family purposes (a worker that is not a reviewer). */
function isWriterRun(a) {
  if (!a || typeof a !== "object") return false;
  const labels = a.labels ?? {};
  const role = clean(labels.role || a.role).toLowerCase();
  if (role && role !== "worker") return false;
  if (labels.digestFor) return false;
  if (isReviewerAgent(a)) return false;
  const profile = clean(labels.profile || a.profile);
  // Pre-checks / scouts / audits verify, they don't write the unit.
  if (/^(?:pre-check|check|audit|scout|ux[\s_-]*review)/i.test(profile)) return false;
  return true;
}

/** The candidate writer runs of a branch: writer runs whose worktree basename or `unit` / `branch` label is the branch. */
export function branchWriterRuns(branch, agents) {
  const want = clean(branch).toLowerCase();
  if (!want || !Array.isArray(agents)) return [];
  const out = [];
  for (const raw of agents) {
    const a = raw?.agent ?? raw;
    if (!isWriterRun(a)) continue;
    const labels = a.labels ?? {};
    const names = [worktreeNameOfCwd(a.cwd), clean(labels.unit).toLowerCase(), clean(labels.branch).toLowerCase()];
    if (names.includes(want)) out.push(a);
  }
  return out;
}

const familyOfRun = (a) => reviewFamilyOf(a.provider, a.model || a.labels?.["vs.model"]);

// ---------------------------------------------------------------------------------------------------------------------
// idea-1782 / idea-1785 (@bug): who WROTE the branch (or the reviewed range), not who ran on it.
// Two records the Review caller cannot forge are joined: the runner's own log of each candidate run (created/last event
// time, and every tool call it made) and the branch's commits in git (author + committer time). A run is a writer when
//   - it is still running (it may yet write), or
//   - an in-scope commit's author or committer time falls inside its lifetime (commit attribution), or
//   - its runner log is missing/unreadable or it has no known lifetime (cannot tell: fail closed), or
//   - it made a may-write tool call after its own last commit on the branch (all of them when it never committed): edits it
//     left for someone else to commit (fail closed: any edit tool, any shell command not provably read-only).
// Fallback to every candidate run (the pre-1782 rule) when the evidence is missing or a non-merge in-scope commit belongs to
// no candidate run's lifetime (a lead commit, a cherry-pick, a rewritten date): an unexplained commit never shrinks the set.
// Scope = the reviewed range when the Review spawn names a base (reviewRangeBaseOf) that is an ancestor of the branch tip,
// else the whole branch (fork point..tip). The range end is always the branch tip, never the caller's.
// Known limit: a run that commits only part of its edits (`git add a; git commit`) and leaves the rest for the next run is
// judged by its tool calls after its last commit; its edits made before that commit and left unstaged are not seen. A
// background command is judged when it starts: one started before the run's last commit and still writing after it is not
// seen. Branch names are matched lowercased; a mixed-case branch has no such ref, so its evidence is null (every run counts).
// ---------------------------------------------------------------------------------------------------------------------

/** Labels on a Review spawn naming the reviewed range: `<base>` or `<base>..<tip>` (the tip part is ignored). */
export const REVIEW_RANGE_LABEL_KEYS = Object.freeze(["reviewRange", "review-range", "reviewBase", "review-base"]);
/**
 * Clock slack around a run's lifetime when matching commit times. Same machine, one clock: a run's own commit happens inside
 * a tool call whose result event is logged after it, so its time is <= the run's last event; git stores whole seconds
 * (floored). Wider slack would hand the next run's first commits to a run cancelled just before it (idea-1782 tui-b7d).
 */
export const COMMIT_SLACK_BEFORE_MS = 2 * 1000;
export const COMMIT_SLACK_AFTER_MS = 10 * 1000;
/** git commit times are floored to the second: the `git commit` call itself can be logged up to 1 s after its commit time. */
const COMMIT_TIME_FLOOR_MS = 1000;

/** The base commit-ish a Review spawn's range label names ("" when none). Only revision-safe characters are accepted. */
export function reviewRangeBaseOf(labels) {
  for (const k of REVIEW_RANGE_LABEL_KEYS) {
    const raw = clean(labels?.[k]);
    if (!raw) continue;
    const base = raw.split("..")[0].trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/.test(base) && !base.includes("..")) return base;
  }
  return "";
}

// Shell read-only classifier. rn-80f82116e662: an allowlist, fail closed by construction. A shell call is read-only ONLY when
// every segment is a known program named bare (no path), with known-safe options, and every word is plain literal text:
//   - any unquoted `$` or backtick (in double quotes too), glob `*?[`, brace `{`, extglob `!( +( @(`, process substitution,
//     heredoc or here-string makes the whole call may-write (the tokenizer returns null);
//   - a `NAME=value` assignment, a wrapper with any flag (env -u, timeout -k, nice -n ...), an interpreter (python, node, npm,
//     bash -c, eval, source, xargs), and every program not listed here may write;
//   - an output redirect is safe only to /dev/null|stdout|stderr or a fully literal path under /tmp/, ~/.cache/ (unquoted ~)
//     or /home/<user>/.cache/ with no `..` segment.
// Over-counting only means the older, stricter result (more writer families). Known limit: a scratch path that is a symlink
// (made earlier, e.g. `ln -s <worktree> /tmp/x`) is not resolved; the `ln` call itself counts as a write at its own time.
// Programs with no option that writes a file or runs a command: any option and operand is fine.
const PLAIN_READ_ONLY_PROGRAMS = new Set([
  "cd", "pushd", "popd", "pwd", "ls", "cat", "head", "tail", "grep", "egrep", "fgrep", "wc", "echo", "printf", "true", "false",
  ":", "test", "[", "[[", "cut", "tr", "jq", "diff", "cmp", "stat", "which", "type", "date", "sleep", "basename", "dirname",
  "realpath", "readlink", "du", "df", "nl", "column", "comm", "od", "hexdump", "sha1sum", "sha256sum", "md5sum", "id", "whoami",
  "uname", "printenv", "nproc", "free", "uptime", "ps", "pgrep", "exit", "return", "break", "continue", "set",
]);
// Compound-command words: leading ones are stripped (`do rm x` is judged as `rm x`); a loop/case header or a closer alone is no write.
const SHELL_LEAD_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "time"]);
const SHELL_HEADER_KEYWORDS = new Set(["for", "case", "select", "done", "fi", "esac", "in"]);
/** Unquoted `[ ] { }` are glob / brace syntax inside a word; alone as a whole word they are literal (test, groups). */
const STANDALONE_BRACKET_WORDS = new Set(["[", "]", "[[", "]]", "{", "}"]);
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/;
const GIT_READ_ONLY = new Set([
  "status", "log", "show", "diff", "rev-parse", "describe", "ls-files", "ls-tree", "blame", "merge-base", "cat-file", "grep",
  "shortlog", "rev-list", "name-rev", "for-each-ref", "show-ref", "whatchanged", "count-objects", "help", "version",
  "range-diff", "check-ignore", "var", "annotate", "show-branch", "cherry",
]);
const VS_READ_ONLY = new Set([
  "who", "whoami", "status", "log", "inbox", "profiles", "verdict", "wait", "send", "watch", "help", "--help", "-h", "report",
  "cap", "usage", "lessons", "handoff-show", "version", "--version",
]);
/** A `..` path segment: `/tmp/../<worktree>/f` climbs out of a scratch dir (rn-3420d9683a8e H3). */
const DOTDOT_SEGMENT_RE = /(?:^|\/)\.\.(?:\/|$)/;

/**
 * Split a shell command into words ({ w, tilde }) and operators ({ op: ";" | "<" }, { redir: true }), quotes stripped.
 * null (cannot tell: may write) on any expansion, glob, substitution, heredoc or unbalanced quote. `tilde` = the word starts
 * with an unquoted `~` (tilde expansion; a quoted one is a literal directory named ~).
 */
function shellWords(cmd) {
  const toks = [];
  let cur = "";
  let has = false;
  let tilde = false;
  let bracket = false;
  let bad = false;
  const push = () => {
    if (has) {
      if (bracket && !STANDALONE_BRACKET_WORDS.has(cur)) bad = true; // `[ab].ts`, `{a,b}`: glob / brace expansion
      toks.push({ w: cur, tilde });
    }
    cur = ""; has = false; tilde = false; bracket = false;
  };
  for (let i = 0; i < cmd.length && !bad; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return null; // unbalanced: cannot tell
      cur += cmd.slice(i + 1, j); has = true; i = j; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let body = "";
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        const d = cmd[j];
        if (d === "\\" && j + 1 < cmd.length && '$`"\\\n'.includes(cmd[j + 1])) {
          if (cmd[j + 1] !== "\n") body += cmd[j + 1];
          j++;
          continue;
        }
        if (d === "$" || d === "`") return null; // expansion / substitution inside double quotes: fail closed
        body += d;
      }
      if (j >= cmd.length) return null;
      cur += body; has = true; i = j; continue;
    }
    if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] === "\n") { i++; continue; }
      cur += cmd[i + 1]; has = true; i++; continue;
    }
    // rn-80f82116e662 H2: no expansion of any kind. `$X`, `${X}`, `$(...)`, `$'...'`, backticks, globs.
    if (c === "$" || c === "`" || c === "*" || c === "?") return null;
    if (c === "<" && cmd[i + 1] === "<") return null; // heredoc / here-string: its body is often a file write
    // rn-3420d9683a8e H3: process substitution <(...) / >(...) runs a command the outer one would hide: fail closed.
    if ((c === "<" || c === ">") && cmd[i + 1] === "(") return null;
    if (c === "(" && has && /[!+@]$/.test(cur)) return null; // extglob !(x) +(x) @(x)
    if (c === " " || c === "\t") { push(); continue; } // bash splits on IFS only: other whitespace is part of a word
    if (c === "\n" || c === ";" || c === "(" || c === ")") { push(); toks.push({ op: ";" }); continue; }
    if (c === "&" && cmd[i + 1] === "&") { push(); toks.push({ op: ";" }); i++; continue; }
    if (c === "|") { push(); toks.push({ op: ";" }); if (cmd[i + 1] === "|" || cmd[i + 1] === "&") i++; continue; }
    if (c === "&" && cmd[i + 1] === ">") { push(); toks.push({ redir: true }); i += cmd[i + 2] === ">" ? 2 : 1; continue; }
    if (c === "&") { push(); toks.push({ op: ";" }); continue; }
    if (c === ">") {
      // `2>&1`, `>/dev/null`: the fd digits before > belong to the redirect.
      if (/^\d+$/.test(cur) && !tilde) { cur = ""; has = false; } else push();
      if (cmd[i + 1] === ">") i++;
      if (cmd[i + 1] === "&") {
        // >&2 / 2>&1 / >&-: fd duplication, no file. `>&file` (any other word) writes stdout+stderr to the file.
        let j = i + 2;
        while (j < cmd.length && /[\d-]/.test(cmd[j])) j++;
        if (j > i + 2 && (j >= cmd.length || /[ \t\n;|&()<>]/.test(cmd[j]))) { i = j - 1; continue; }
        i++;
      }
      toks.push({ redir: true });
      continue;
    }
    if (c === "<") { push(); toks.push({ op: "<" }); continue; }
    if (c === "~" && !has) tilde = true;
    if (c === "[" || c === "]" || c === "{" || c === "}") bracket = true;
    cur += c; has = true;
  }
  if (bad) return null;
  push();
  return bad ? null : toks;
}

function segmentMayWrite(words) {
  let i = 0;
  while (i < words.length && SHELL_LEAD_KEYWORDS.has(words[i])) i++;
  if (i < words.length && SHELL_HEADER_KEYWORDS.has(words[i])) return false;
  // rn-80f82116e662 H1: wrappers are unwrapped only without flags (`timeout 30 x`, `nice x`, `env x`, `command x`); any flag
  // may take a value that hides the real program (`env -u cat rm -rf foo`), so it may write.
  for (;;) {
    const w = words[i];
    const next = words[i + 1];
    if (w === "timeout") {
      if (next === undefined) return false;
      if (!DURATION_RE.test(next)) return true;
      i += 2;
      continue;
    }
    if (w === "command" && (next === "-v" || next === "-V")) return false; // prints where a name resolves; runs nothing
    if (w === "env" || w === "nice" || w === "command" || w === "builtin") {
      if (next === undefined) return false; // `env` / `nice` alone print
      if (next.startsWith("-")) return true;
      i++;
      continue;
    }
    break;
  }
  if (i >= words.length) return false;
  // An assignment (GIT_EXTERNAL_DIFF=..., PAGER=..., HOME=..., X=..) can run anything or redirect a later write.
  if (ASSIGNMENT_RE.test(words[i])) return true;
  const prog = words[i];
  if (prog.includes("/")) return true; // ./cat, /tmp/x/cat: not the system program
  const args = words.slice(i + 1);
  if (PLAIN_READ_ONLY_PROGRAMS.has(prog)) return false;
  if (prog === "git") return gitMayWrite(args);
  if (prog === "vs") return vsMayWrite(args);
  if (prog === "sed") return sedMayWrite(args);
  if (prog === "find") return findMayWrite(args);
  if (prog === "sort") return sortMayWrite(args);
  if (prog === "uniq") return args.filter((a) => !a.startsWith("-")).length > 1; // `uniq in out` writes out
  if (prog === "awk" || prog === "gawk" || prog === "mawk") return awkMayWrite(args);
  // rg runs a command for --pre and --hostname-bin.
  if (prog === "rg") return args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
  if (prog === "tree") return args.some((a) => /^-[^-]*o|^--o/.test(a)); // -o <file>
  if (prog === "file") return args.some((a) => /^-[^-]*C|^--c/.test(a)); // -C / --compile writes <magic>.mgc
  return true; // python, node, npm, sh -c, xargs, eval, xxd, tee, cp, anything unknown
}

// rn-80f82116e662 M2: find predicates are allowlisted (-delete, -exec*, -ok*, -fprint*, -fls and anything unknown may write).
const FIND_SAFE = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-regextype", "-type", "-xtype",
  "-maxdepth", "-mindepth", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-newer", "-anewer", "-cnewer", "-size",
  "-empty", "-print", "-print0", "-printf", "-ls", "-prune", "-not", "-o", "-or", "-a", "-and", "-true", "-false", "-follow",
  "-L", "-P", "-H", "-perm", "-user", "-group", "-uid", "-gid", "-nouser", "-nogroup", "-links", "-inum", "-samefile", "-lname",
  "-ilname", "-depth", "-xdev", "-mount", "-readable", "-writable", "-executable", "-quit", "-noleaf", "-daystart",
]);

function findMayWrite(args) {
  return args.some((a) => a.startsWith("-") && !FIND_SAFE.has(a) && !/^-\d+[a-zA-Z]?$/.test(a)); // -mtime -1, -size -10k
}

const SORT_SAFE_LONG_RE = /^--(?:numeric-sort|reverse|unique|version-sort|human-numeric-sort|ignore-case|stable|general-numeric-sort|month-sort|random-sort|zero-terminated|dictionary-order|ignore-leading-blanks|ignore-nonprinting|check(?:=[a-z-]+)?|merge|debug|key=.*|field-separator=.*|buffer-size=.*|parallel=\d+|sort=[a-z-]+)$/;

/** sort writes with -o / --output (or any GNU prefix of it) and runs --compress-program: only known flags are read-only. */
function sortMayWrite(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    if (a.startsWith("--")) {
      if (SORT_SAFE_LONG_RE.test(a)) continue;
      if (/^--(?:key|field-separator|buffer-size)$/.test(a)) { i++; continue; }
      return true;
    }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j];
      if ("bcCdfghiMmnRrsuVz".includes(ch)) continue;
      if ("ktS".includes(ch)) { if (j === a.length - 1) i++; break; }
      return true; // -o, -T, anything unknown
    }
  }
  return false;
}

// rn-3420d9683a8e M4: sed and awk are read-only only when every option is a known-safe one and the script is judged safe;
// anything else (-i, -f, an unknown flag, a script that does not parse) may write.
const SED_SAFE_SHORT = new Set(["n", "E", "r", "u", "s", "z"]);
const SED_SAFE_LONG = new Set(["--quiet", "--silent", "--regexp-extended", "--unbuffered", "--separate", "--null-data", "--posix", "--debug", "--sandbox"]);

function sedMayWrite(args) {
  const scripts = [];
  const operands = [];
  let opts = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!opts || a === "-" || !a.startsWith("-")) { operands.push(a); continue; }
    if (a === "--") { opts = false; continue; }
    if (a.startsWith("--")) {
      if (a === "--expression") { if (i + 1 >= args.length) return true; scripts.push(args[++i]); continue; }
      if (a.startsWith("--expression=")) { scripts.push(a.slice(13)); continue; }
      if (SED_SAFE_LONG.has(a) || /^--line-length=\d+$/.test(a)) continue;
      return true; // --in-place, --file, anything unknown
    }
    for (let j = 1; j < a.length; j++) {
      const ch = a[j];
      if (SED_SAFE_SHORT.has(ch)) continue;
      if (ch === "e" || ch === "l") {
        const rest = a.slice(j + 1);
        const val = rest || args[++i];
        if (val === undefined) return true;
        if (ch === "e") scripts.push(val);
        else if (!/^\d+$/.test(val)) return true;
        break;
      }
      return true; // -i, -f, anything unknown
    }
  }
  if (!scripts.length) {
    if (!operands.length) return true;
    scripts.push(operands[0]);
  }
  return scripts.some(sedScriptMayWrite);
}

/**
 * True unless a sed script is only addresses plus commands that print, delete, move text between pattern and hold space,
 * branch or quit, with `s` / `y` whose flags are g, p, i/I, m/M or a number. w/W/r/R/e, a/i/c, the s///w and s///e flags,
 * and anything that does not parse may write (or cannot be told).
 */
function sedScriptMayWrite(script) {
  const s = String(script ?? "");
  const n = s.length;
  let i = 0;
  const spaces = () => { while (i < n && (s[i] === " " || s[i] === "\t")) i++; };
  const digits = () => { while (i < n && /\d/.test(s[i])) i++; };
  // Past a delimited part (i just after the opening delimiter); false when unterminated.
  const delimited = (d) => {
    while (i < n) {
      if (s[i] === "\\") { i += 2; continue; }
      if (s[i] === "\n") return false;
      if (s[i++] === d) return true;
    }
    return false;
  };
  const address = () => {
    if (/\d/.test(s[i])) { digits(); if (s[i] === "~") { i++; digits(); } return true; }
    if (s[i] === "$") { i++; return true; }
    let d = "";
    if (s[i] === "/") { d = "/"; i++; } else if (s[i] === "\\" && i + 1 < n && s[i + 1] !== "\n") { d = s[i + 1]; i += 2; }
    if (!d || !delimited(d)) return false;
    while (i < n && /[IM]/.test(s[i])) i++;
    return true;
  };
  while (i < n) {
    while (i < n && /[\s;]/.test(s[i])) i++;
    if (i >= n) break;
    if (/[\d$/\\]/.test(s[i])) {
      if (!address()) return true;
      spaces();
      if (s[i] === ",") {
        i++;
        spaces();
        if (s[i] === "+" || s[i] === "~") { i++; digits(); } else if (!address()) return true;
      }
    }
    spaces();
    while (s[i] === "!") { i++; spaces(); }
    const c = s[i++];
    if (c === "{" || c === "}") continue;
    if (c !== undefined && "pPdDnNhHgGxz=lFqQ".includes(c)) { spaces(); digits(); continue; }
    if (c === "b" || c === "t" || c === "T" || c === ":") { while (i < n && s[i] !== ";" && s[i] !== "\n") i++; continue; }
    if (c === "s" || c === "y") {
      const d = s[i++];
      if (!d || d === "\n" || d === "\\") return true;
      if (!delimited(d) || !delimited(d)) return true;
      if (c === "s") while (i < n && !/[\s;}]/.test(s[i])) if (!/[gpiImM\d]/.test(s[i++])) return true; // w, e: may write
      continue;
    }
    return true; // w W r R e a i c v anything else
  }
  return false;
}

const AWK_SAFE_FLAGS = new Set(["-b", "-c", "-n", "-N", "-P", "-r", "-S", "-t", "--posix", "--traditional", "--sandbox", "--characters-as-bytes", "--non-decimal-data", "--use-lc-numeric", "--re-interval"]);
// rn-80f82116e662 M2: may write = any `>` or `|` anywhere in the program (a redirect or pipe even inside a string literal's
// neighbourhood: no awk parsing), system, getline, gawk @-directives / indirect calls. `NR > 1` is over-counted: the safe side.
const AWK_WRITE_RE = /[>|]|system|getline|@/;

function awkMayWrite(args) {
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { i++; break; }
    if (!a.startsWith("-") || a === "-") break;
    if (a === "-F" || a === "-v") { i++; continue; }
    if (/^-[Fv]./.test(a) || /^--(?:field-separator|assign)=/.test(a)) continue;
    if (AWK_SAFE_FLAGS.has(a)) continue;
    return true; // -f, -i, -l, -o, -d, -p, -e, -E, --include, anything unknown
  }
  const program = args[i];
  if (program === undefined) return true;
  return AWK_WRITE_RE.test(program);
}

const BRANCH_READ_FLAG_RE = /^(?:-a|-r|-v|-vv|--all|--remotes|--show-current|--sort=.*|--format=.*|--color(?:=.*)?|--no-color|--verbose|--no-abbrev|--abbrev=.*)$/;
const BRANCH_LIST_FLAG_RE = /^(?:--list|-l|--contains|--no-contains|--merged|--no-merged|--points-at)$/;
// rn-80f82116e662 M2: git globals are allowlisted. -c, --config-env and --exec-path set a command git will run
// (core.fsmonitor, diff.external, core.pager ...): may write.
const GIT_GLOBAL_FLAGS = new Set(["--no-pager", "-P", "-p", "--paginate", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs", "--no-replace-objects", "--bare"]);
const GIT_GLOBAL_VALUED = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
// Long options that write a file or run a command; git accepts any unambiguous prefix (`--outp=x` is --output).
const GIT_WRITE_LONG = ["output", "open-files-in-pager", "upload-pack", "receive-pack", "exec", "exec-path", "config-env"];
const GIT_FETCH_SAFE = new Set(["--all", "--prune", "-p", "--quiet", "-q", "--tags", "-t", "--no-tags", "-n", "--verbose", "-v", "--dry-run"]);
const GIT_CONFIG_READ_ACTION_RE = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$/;
const GIT_CONFIG_SAFE_FLAG_RE = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l|--global|--local|--system|--worktree|--show-origin|--show-scope|--name-only|-z|--null|--bool|--int|--path|--type=[a-z-]+|--all|--includes|--no-includes)$/;

/** One git argument that writes a file or runs a command (--output and its prefixes, grep -O <pager>, --upload-pack ...). */
function gitArgMayWrite(a) {
  if (/^-[^-]*O/.test(a) || a === "-o") return true; // git grep -O[<pager>] runs it (diff's -O<orderfile> is over-counted)
  if (!a.startsWith("--") || a === "--") return false;
  const name = a.slice(2).split("=")[0];
  return GIT_WRITE_LONG.some((d) => d.startsWith(name));
}

function gitMayWrite(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const a = args[i];
    if (a === "--version" || a === "--help") return false;
    if (GIT_GLOBAL_FLAGS.has(a)) { i++; continue; }
    if (GIT_GLOBAL_VALUED.has(a)) { if (i + 1 >= args.length) return true; i += 2; continue; }
    if (/^--(?:git-dir|work-tree|namespace)=/.test(a)) { i++; continue; }
    return true; // -c, --config-env, --exec-path, anything unknown
  }
  const sub = args[i] ?? "";
  const rest = args.slice(i + 1);
  if (!sub) return false;
  if (rest.some(gitArgMayWrite)) return true;
  // fetch moves only remote-tracking refs, never a local branch: no refspec with `:`, only known flags (no --upload-pack).
  if (sub === "fetch") return !rest.every((a) => GIT_FETCH_SAFE.has(a) || (!a.startsWith("-") && !a.includes(":")));
  if (GIT_READ_ONLY.has(sub)) return false; // difftool is not here: it runs a configured tool
  if (sub === "branch") {
    // Listing only: no args, or read-only flags, with name operands only under a listing flag (--list / --contains ...).
    const listing = rest.some((a) => BRANCH_LIST_FLAG_RE.test(a));
    return !rest.every((a) => BRANCH_READ_FLAG_RE.test(a) || BRANCH_LIST_FLAG_RE.test(a) || (listing && !a.startsWith("-")));
  }
  if (sub === "stash") return !["list", "show"].includes(rest[0] ?? "");
  if (sub === "worktree") return rest[0] !== "list";
  if (sub === "remote") return !(rest.length === 0 || rest[0] === "-v" || rest[0] === "show" || rest[0] === "get-url");
  if (sub === "config") {
    // Read only with a get/list action and nothing but known read flags (`--get k --add x y` adds).
    const verb = rest[0] === "get" || rest[0] === "list" ? 1 : 0;
    if (!verb && !rest.some((a) => GIT_CONFIG_READ_ACTION_RE.test(a))) return true;
    return !rest.slice(verb).every((a) => !a.startsWith("-") || GIT_CONFIG_SAFE_FLAG_RE.test(a));
  }
  if (sub === "tag") return !(rest.length === 0 || (rest.some((a) => a === "-l" || a === "--list") && rest.every((a) => !a.startsWith("-") || /^(?:-l|--list|--contains|--points-at|--sort=.*|-n\d*)$/.test(a))));
  if (sub === "reflog") return !(rest.length === 0 || rest[0] === "show" || rest[0].startsWith("-"));
  return true;
}

function vsMayWrite(args) {
  const sub = args[0] ?? "";
  if (!sub) return false;
  if (sub === "slot" && args[1] === "run") {
    const dd = args.indexOf("--");
    return dd < 0 ? true : segmentMayWrite(args.slice(dd + 1));
  }
  if (sub === "worktree") return !["create", "list"].includes(args[1] ?? ""); // a fresh checkout authors nothing
  if (sub === "spec") return (args[1] ?? "show") !== "show";
  return !VS_READ_ONLY.has(sub);
}

/** An output redirect target that is not a branch file: /dev/null|stdout|stderr or a literal scratch path (no `..`). */
function safeRedirectTarget(t) {
  const w = t.w;
  if (DOTDOT_SEGMENT_RE.test(w)) return false;
  if (/^\/dev\/(?:null|stdout|stderr)$/.test(w)) return true;
  if (/^\/tmp\/[^/]/.test(w) || /^\/home\/[^/]+\/\.cache\/[^/]/.test(w)) return true;
  return t.tilde && /^~\/\.cache\/[^/]/.test(w);
}

/** True when a shell command may change files: true unless every segment is provably read-only (see the allowlist above). */
export function shellMayWrite(command) {
  // rn-80f82116e662 M3: a missing or blank command is a shell call whose text was lost: cannot tell.
  if (typeof command !== "string" || !command.trim()) return true;
  const toks = shellWords(command);
  if (!toks) return true;
  let words = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.redir) {
      const target = toks[k + 1];
      if (target?.w === undefined || !safeRedirectTarget(target)) return true;
      k++;
      continue;
    }
    if (t.op === "<") {
      if (toks[k + 1]?.w === undefined) return true; // `<` with no file operand: cannot tell
      k++; // input redirect: its file operand is read
      continue;
    }
    if (t.op) {
      if (segmentMayWrite(words)) return true;
      words = [];
      continue;
    }
    words.push(t.w);
  }
  return segmentMayWrite(words);
}

const CLAUDE_READ_ONLY_TOOLS = new Set([
  "Read", "Grep", "Glob", "LS", "ToolSearch", "WebFetch", "WebSearch", "TodoWrite", "TodoRead", "BashOutput", "TaskOutput",
  "KillShell", "KillBash", "ExitPlanMode", "AskUserQuestion", "ListMcpResourcesTool", "ReadMcpResourceTool",
]);
const ACP_READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think", "switch_mode"]);
// agy's manage_task only lists / polls / kills its background commands (ManageTaskCallStep actions ACTION_LIST, ACTION_STATUS,
// ACTION_KILL in the agy binary): Claude's BashOutput / KillShell. The command it polls was judged when it started.
const ACP_READ_ONLY_OTHER_RE = /^Run (?:mcp_vibesquad_\w+|update_steps|task_boundary|notify_user|manage_task)$/;
const PLAYWRIGHT_WRITE_RE = /screenshot|file_upload|run_code|pdf/i;
/** runner/adapters/acp.mjs keeps the first 512 chars of an execute command. */
const ACP_COMMAND_MAX_CHARS = 512;

const CLAUDE_FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * True when a file tool's target is provably outside the run's cwd (its worktree): a scratch file under ~/.cache or the
 * provider's own brain dir is never a branch edit. Only an absolute path, or a relative one that climbs out with "../",
 * is judged; anything else (no cwd, no path, a path inside) is not "outside".
 */
function pathOutsideCwd(target, cwd) {
  const t = clean(target);
  const c = clean(cwd);
  if (!t || !c || !path.isAbsolute(c)) return false;
  if (!path.isAbsolute(t) && !t.startsWith("../") && !t.startsWith("..\\")) return false;
  const rel = path.relative(path.resolve(c), path.resolve(c, t));
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * True when one runner-log tool call (phase "call") may have changed files in `cwd` (the run's worktree, from its
 * `created` event). Unknown tools may write; a file-edit tool aimed outside the cwd does not.
 */
export function toolCallMayWrite(e, cwd = "") {
  if (!e || typeof e !== "object") return true;
  const name = clean(e.name);
  const kind = clean(e.kind);
  if (kind) {
    // ACP providers (agy/Gemini, opencode): the call's kind, and the command line for execute.
    if (ACP_READ_ONLY_KINDS.has(kind)) return false;
    // rn-80f82116e662 M3: the title is not the command; no command, or one at the adapter's cap (its tail cut), may write.
    if (kind === "execute") return typeof e.command !== "string" || e.command.length >= ACP_COMMAND_MAX_CHARS || shellMayWrite(e.command);
    if (kind === "other") return !ACP_READ_ONLY_OTHER_RE.test(name);
    // agy titles a file edit "File <path>" (relative to the run's cwd).
    if (kind === "edit" && /^File /.test(name) && pathOutsideCwd(name.slice(5), cwd)) return false;
    return true; // edit, delete, move, unknown
  }
  if (CLAUDE_READ_ONLY_TOOLS.has(name)) return false;
  if (CLAUDE_FILE_TOOLS.has(name)) return !pathOutsideCwd(e.input?.file_path ?? e.input?.notebook_path, cwd);
  if (name === "Bash" || name === "bash" || name === "PowerShell") return shellMayWrite(e.input?.command); // missing/blank: true
  if (name.startsWith("mcp__vibesquad__")) return false;
  if (name.startsWith("mcp__playwright__")) return PLAYWRIGHT_WRITE_RE.test(name);
  return true; // Edit, Write, MultiEdit, NotebookEdit, Agent/Task (subagents), anything unknown
}

const PROGRESS_TYPES = new Set(["tool", "output", "usage", "turn_done", "session", "permission"]);

/**
 * A run's activity from its runner log text: { startMs, endMs, writeMs } (writeMs = times of may-write tool calls, ascending).
 * startMs = the `created` event, endMs = the last turn-progress event (archive/cancel bookkeeping does not extend it).
 * null when the text has no `created` event (not a runner log, or truncated), a non-empty line is not a JSON object, or a
 * may-write tool call has no valid time: cannot tell.
 */
export function runActivityFromLog(text) {
  let startMs = null;
  let endMs = null;
  let cwd = "";
  const writeMs = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    // rn-80f82116e662 L2: a corrupt or truncated line may be the tool call that wrote: cannot tell (null: the run counts).
    let e;
    try { e = JSON.parse(line); } catch { return null; }
    if (!e || typeof e !== "object") return null;
    const ts = Number(e.ts);
    if (!Number.isFinite(ts)) {
      if (e.type === "tool" && e.phase === "call" && toolCallMayWrite(e, cwd)) return null; // a write with no time
      continue;
    }
    if (e.type === "created") {
      if (startMs === null) { startMs = ts; cwd = clean(e.cwd); }
      continue;
    }
    const progress = PROGRESS_TYPES.has(e.type) || (e.type === "status" && (e.status === "running" || e.status === "idle"));
    if (progress && (endMs === null || ts > endMs)) endMs = ts;
    if (e.type === "tool" && e.phase === "call" && toolCallMayWrite(e, cwd)) writeMs.push(ts);
  }
  if (startMs === null) return null;
  writeMs.sort((a, b) => a - b);
  return { startMs, endMs: endMs ?? startMs, writeMs };
}

const isoMs = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  return Date.parse(String(v ?? ""));
};

/**
 * Which candidate runs wrote the scope, per the rule above. `evidence` = { commits, activity }:
 *   commits:  [{ sha, authorMs, commitMs, merge, inScope }] for the whole branch (fork point..tip), newest first or any order;
 *   activity: { [runId]: { startMs, endMs, writeMs } | null } from runActivityFromLog.
 * Returns { runs, fallback } (fallback = the evidence could not explain the scope, so every candidate counts).
 */
export function writerRunsByEvidence(runs, evidence) {
  const list = Array.isArray(runs) ? runs : [];
  const commits = Array.isArray(evidence?.commits) ? evidence.commits : null;
  if (!commits) return { runs: list, fallback: true };
  const activity = evidence.activity ?? {};
  const windows = list.map((a) => {
    const act = activity[a.id] ?? null;
    const start = act?.startMs ?? isoMs(a.createdAt);
    const end = act?.endMs ?? Math.max(isoMs(a.updatedAt) || -Infinity, isoMs(a.lastActivityAt) || -Infinity);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return [start - COMMIT_SLACK_BEFORE_MS, end + COMMIT_SLACK_AFTER_MS];
  });
  // Times of a commit that fall inside run i's lifetime ([] = not this run's commit).
  const hits = (c, i) => {
    const w = windows[i];
    if (!w) return [];
    return [c.authorMs, c.commitMs].filter((t) => Number.isFinite(t) && t >= w[0] && t <= w[1]);
  };
  // rn-3420d9683a8e H1: a scope with no own commit (an empty range, only merges) explains no run's work; judging by
  // may-write calls alone would drop the run that committed the work and keep one that only ran `npm test`.
  if (!commits.some((c) => c.inScope && !c.merge)) return { runs: list, fallback: true };
  for (const c of commits) {
    if (!c.inScope || c.merge) continue;
    if (!list.some((_, i) => hits(c, i).length)) return { runs: list, fallback: true }; // an unexplained in-scope commit
  }
  const out = [];
  list.forEach((a, i) => {
    const status = clean(a.status).toLowerCase();
    if (!windows[i] || !["idle", "closed", "error"].includes(status)) return void out.push(a); // live or unknown state
    if (commits.some((c) => c.inScope && hits(c, i).length)) return void out.push(a);
    const act = activity[a.id];
    if (!act || !Array.isArray(act.writeMs)) return void out.push(a); // no runner log: cannot tell
    let lastOwn = -Infinity;
    for (const c of commits) for (const t of hits(c, i)) if (t > lastOwn) lastOwn = t;
    if (act.writeMs.some((t) => t > lastOwn + COMMIT_TIME_FLOOR_MS)) out.push(a); // edits after its last commit (or with none): left for others
  });
  return { runs: out, fallback: false };
}

/**
 * Source (b): writer families of a branch from the agent list. A run counts when its worktree basename (or its `unit` /
 * `branch` label) is the branch and it is a writer run. Several families wrote it -> all of them (none may review).
 * With `evidence` (writerRunsByEvidence), only the runs that wrote the scope count; without it, every candidate (pre-1782).
 */
export function writerFamiliesFromAgents(branch, agents, evidence = null) {
  let runs = branchWriterRuns(branch, agents);
  if (evidence) runs = writerRunsByEvidence(runs, evidence).runs;
  const out = [];
  for (const a of runs) {
    const f = familyOfRun(a);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

/**
 * The writer families of a Review spawn: { families, source: "label" | "branch" | "label+branch" | "unknown", branch }.
 * Families = explicit label families UNION the branch record's (all branches from reviewBranchesOf). The branch record is
 * always read when a branch is known, so a caller label can add families but never drop the real implementer's.
 * `agents` may be a list or a () => list|Promise<list>.
 * idea-1782/1785: `evidence` (optional) = ({ branch, base, runs }) => Promise<{ commits, activity, range } | null>, the git +
 * runner-log record of who wrote the branch (or the range from `base`, reviewRangeBaseOf). With it, a candidate run counts
 * only when writerRunsByEvidence says it wrote the scope, and the result carries `scope` per branch
 * ("range" | "branch" | "fallback"). A loader that throws or returns null = every candidate counts (pre-1782).
 * @param {{labels?: Record<string, any>, cwd?: string, agents?: any[] | (() => any[] | Promise<any[]>), evidence?: Function}} [opts]
 * @returns {Promise<{families: string[], source: string, branch: string, scope?: string}>}
 */
export async function resolveWriterFamilies({ labels, cwd, agents, evidence } = {}) {
  const fromLabel = explicitWriterFamilies(labels);
  const branches = reviewBranchesOf(labels, cwd);
  const branch = branch0(branches);
  const base = reviewRangeBaseOf(labels);
  const scopes = [];
  let fromBranch = [];
  if (branches.length) {
    let list = [];
    try {
      list = typeof agents === "function" ? await agents() : agents;
    } catch {
      list = [];
    }
    for (const b of branches) {
      let runs = branchWriterRuns(b, Array.isArray(list) ? list : []);
      if (typeof evidence === "function" && runs.length) {
        let ev = null;
        try {
          ev = await evidence({ branch: b, base, runs });
        } catch {
          ev = null;
        }
        const judged = ev ? writerRunsByEvidence(runs, ev) : { runs, fallback: true };
        // No writer left (an empty range, a base at the tip): never let the scope empty the set, keep every candidate.
        if (!judged.fallback && judged.runs.length) {
          runs = judged.runs;
          scopes.push(ev.range ? "range" : "branch");
        } else scopes.push("fallback");
      }
      for (const a of runs) {
        const f = familyOfRun(a);
        if (f && !fromBranch.includes(f)) fromBranch.push(f);
      }
    }
  }
  const families = [...fromBranch];
  for (const f of fromLabel) if (!families.includes(f)) families.push(f);
  const source = fromLabel.length && fromBranch.length ? "label+branch" : fromBranch.length ? "branch" : fromLabel.length ? "label" : "unknown";
  return scopes.length ? { families, source, branch, scope: scopes.join("+") } : { families, source, branch };
}

const branch0 = (branches) => branches[0] ?? "";

/**
 * Reset (ISO) of what actually binds a route family; "" when none is known. Binding = explicit cap entries' own resetsAt
 * plus every usage window at/over the routing hard line (QUOTA_FAILOVER_THRESHOLD, shared helpers with isProviderOverQuota: threshold incl. agy-claude, report.* shape);
 * several -> the latest (all must clear). Nothing identifiable as capped -> the earliest future reset (never the
 * latest: an uncapped weekly window must not push the hint days out), else the latest past one.
 * @param {string} routeFamily
 * @param {{usageList?: any[], capMap?: Record<string, any>, now?: number}} [opts]
 */
export function familyResetIso(routeFamily, { usageList = [], capMap = {}, now = Date.now() } = {}) {
  const toMs = (raw) => {
    if (raw === undefined || raw === null || raw === "") return NaN;
    const n = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
    return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(raw));
  };
  const limit = quotaHardLine(routeFamily);
  const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const over = (o) => usageOverLine(o, limit);
  const capped = [];
  const all = [];
  const collect = (list, raw, isCapped) => {
    const t = toMs(raw);
    if (!Number.isFinite(t)) return;
    all.push(t);
    if (isCapped) list.push(t);
  };
  for (const [k, v] of Object.entries(capMap ?? {})) {
    if (normalizeProviderFamily(k) !== routeFamily && !(routeFamily === "opencode" && /^deepseek/i.test(k))) continue;
    if (v && typeof v === "object") for (const key of ["resetsAt", "resetAt", "resetTime"]) collect(capped, v[key], true);
  }
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && normalizeProviderFamily(id) === routeFamily)) continue;
    const windows = usageEntryWindows(e);
    const status = usageEntryStatus(e);
    const rowCapped = status === "exhausted" || status === "unavailable" || status === "error";
    // A row-level reset binds only when the row is over the line and no window says which one.
    const rowBinds = rowCapped || (over(e) && !windows.some((w) => over(w)));
    for (const key of ["resetsAt", "resetAt"]) collect(capped, e[key], rowBinds);
    for (const w of windows) collect(capped, w?.resetsAt, over(w) || (rowCapped && num(w?.usedPct) === null && num(w?.remainingPct) === null));
  }
  let best = NaN;
  if (capped.length) best = Math.max(...capped);
  else if (all.length) {
    const future = all.filter((t) => t > now);
    best = future.length ? Math.min(...future) : Math.max(...all);
  }
  return Number.isFinite(best) ? new Date(best).toISOString() : "";
}

/**
 * The refusal text: "review waits: <family> capped until <reset ISO>" + the retry hint (no needs-you required).
 * @param {{writer?: string | string[], waitingOn?: string[], resets?: Record<string, string>, pinned?: string}} [opts]
 */
export function formatReviewWaits({ writer, waitingOn = [], resets = {}, pinned = "" } = {}) {
  const w = (Array.isArray(writer) ? writer : [writer]).filter(Boolean).join("+") || "?";
  const rule = `the same family can't review its own work (writer=${w}; profiles.mjs Review rule)`;
  if (pinned) {
    return `review waits: pinned provider "${pinned}" is the writer's own family; ${rule}. Unpin, or pin another family.`;
  }
  const parts = waitingOn.length
    ? waitingOn.map((f) => `${f} capped${resets[f] ? ` until ${resets[f]}` : " (no reset time known)"}`)
    : ["no other review family in the Review chain"];
  const resetList = waitingOn.map((f) => resets[f]).filter(Boolean).sort();
  const hint = resetList.length ? `retry the Review spawn after ${resetList[0]}` : "retry the Review spawn once a family's cap clears (`vs cap list`)";
  return `review waits: ${parts.join(", ")}; ${rule}. No same-family substitute; ${hint}.`;
}
