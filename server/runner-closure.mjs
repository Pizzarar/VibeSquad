import { execFileSync } from "node:child_process";
import { posix, resolve } from "node:path";

const rootDir = resolve(import.meta.dirname, "..");

export const RUNNER_ENTRY = "runner/server.mjs";

const short = (sha) => String(sha ?? "").slice(0, 7);
const firstLine = (err) => String(err?.stderr || err?.message || err).trim().split("\n")[0];

function defaultGit(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 << 20,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Read a batch of `<commit>:<path>` objects in one `git cat-file --batch` invocation.
 * Returns an array parallel to `specs` with `{ found, type, content }`.
 */
export function defaultGitCatFileBatch(repoRoot, specs) {
  if (!specs.length) return [];
  const input = `${specs.join("\n")}\n`;
  const buf = execFileSync("git", ["-C", repoRoot, "cat-file", "--batch"], {
    input,
    windowsHide: true,
    maxBuffer: 256 << 20,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const out = [];
  let pos = 0;
  for (let i = 0; i < specs.length; i++) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) throw new Error(`unexpected EOF in git cat-file --batch at item ${i}`);
    const header = buf.subarray(pos, nl).toString("utf8");
    pos = nl + 1;
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[1] === "missing" || !/^\d+$/.test(parts[2])) {
      out.push({ found: false, type: parts[1] ?? "missing", content: "" });
      continue;
    }
    const type = parts[1];
    const size = Number(parts[2]);
    const content = buf.subarray(pos, pos + size).toString("utf8");
    pos += size + 1; // trailing newline after object payload
    out.push({ found: type === "blob", type, content });
  }
  return out;
}

/** Strip JS/TS comments while preserving string literals so commented-out imports are ignored. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, (m, quote) => (quote ? m : " "));
}

// Matches:
//  1. Static `import ... from './rel'` and `import './rel'` (never crosses `;`)
//  2. Re-exports `export { ... } from './rel'` / `export * [as ns] from './rel'`
//  3. Literal dynamic `import('./rel')`
const STATIC_IMPORT_RE = /(?:^|[\s;{}])(?:import\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?|export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+)["'](\.\.?\/[^"']+)["']|\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g;

/** Extract deduplicated relative ESM specifiers (`./...` or `../...`) from JS/TS source text. */
export function extractRelativeImports(source) {
  const cleaned = stripComments(String(source ?? ""));
  const out = new Set();
  for (const m of cleaned.matchAll(STATIC_IMPORT_RE)) {
    const spec = m[1] || m[2];
    if (spec) out.add(spec);
  }
  return [...out];
}

/**
 * Compute the static ESM import closure of `entry` (default `runner/server.mjs`) at `commit`.
 * Fails closed (`{ ok: false, reason }`) if `entry` or any transitively imported local file
 * cannot be read from git at `commit` or escapes the repository root.
 */
export function runnerImportClosure(repoRoot, commit, { entry = RUNNER_ENTRY, gitBatch = defaultGitCatFileBatch } = {}) {
  const sha = String(commit ?? "").trim();
  if (!sha) return { ok: false, reason: "missing commit" };
  const visited = new Set([entry]);
  let wave = [{ path: entry, importedBy: null }];
  while (wave.length) {
    let results;
    try {
      results = gitBatch(repoRoot, wave.map((w) => `${sha}:${w.path}`));
    } catch (err) {
      return { ok: false, reason: `git cat-file failed at ${short(sha)}: ${firstLine(err)}` };
    }
    if (!Array.isArray(results) || results.length !== wave.length) {
      return { ok: false, reason: `incomplete git cat-file response at ${short(sha)}` };
    }
    const nextWave = [];
    for (let i = 0; i < wave.length; i++) {
      const w = wave[i];
      const res = results[i];
      if (!res?.found) {
        return {
          ok: false,
          reason: w.importedBy
            ? `missing ${w.path} (imported by ${w.importedBy}) at ${short(sha)}`
            : `missing entry ${w.path} at ${short(sha)}`,
        };
      }
      for (const spec of extractRelativeImports(res.content)) {
        const next = posix.normalize(posix.join(posix.dirname(w.path), spec));
        if (next.startsWith("..") || next === "." || next.startsWith("/")) {
          return { ok: false, reason: `import ${spec} in ${w.path} escapes repo root` };
        }
        if (!visited.has(next)) {
          visited.add(next);
          nextWave.push({ path: next, importedBy: w.path });
        }
      }
    }
    wave = nextWave;
  }
  return { ok: true, files: visited };
}

/**
 * Determine whether any file in the runner's static ESM import closure (from `runner/server.mjs`)
 * changed between `fromSha` and `toSha`.
 *
 * Fail closed: if `fromSha` or `toSha` is missing/invalid, the git diff fails, or the import closure
 * cannot be computed, returns `{ needed: true, failClosed: true, reason, changed: [], closureSize: 0 }`.
 */
export function runnerRestartNeeded(fromSha, toSha, {
  repoRoot = rootDir,
  entry = RUNNER_ENTRY,
  git = defaultGit,
  gitBatch = defaultGitCatFileBatch,
} = {}) {
  const from = String(fromSha ?? "").trim();
  const to = String(toSha ?? "").trim();
  if (!from || !to || from === "unknown-baseline" || to === "unknown-baseline") {
    return {
      needed: true,
      failClosed: true,
      reason: "missing baseline or target commit",
      changed: [],
      closureSize: 0,
    };
  }

  let diffOut;
  try {
    diffOut = git(repoRoot, "diff", "--name-only", "--no-renames", from, to);
  } catch (err) {
    return {
      needed: true,
      failClosed: true,
      reason: `cannot diff ${short(from)}..${short(to)}: ${firstLine(err)}`,
      changed: [],
      closureSize: 0,
    };
  }

  const closure = runnerImportClosure(repoRoot, to, { entry, gitBatch });
  if (!closure.ok) {
    return {
      needed: true,
      failClosed: true,
      reason: `cannot compute runner import closure: ${closure.reason}`,
      changed: [],
      closureSize: 0,
    };
  }

  const diffPaths = diffOut.split("\n").map((l) => l.trim()).filter(Boolean);
  const changed = diffPaths.filter((p) => closure.files.has(p)).sort();
  if (changed.length) {
    const shown = changed.slice(0, 5).join(", ");
    const more = changed.length > 5 ? ` +${changed.length - 5} more` : "";
    return {
      needed: true,
      failClosed: false,
      reason: `${changed.length} file(s) in runner import closure changed (${shown}${more})`,
      changed,
      closureSize: closure.files.size,
    };
  }

  return {
    needed: false,
    failClosed: false,
    reason: `no file in runner import closure (${closure.files.size} files from ${entry}) changed between ${short(from)} and ${short(to)}`,
    changed: [],
    closureSize: closure.files.size,
  };
}
