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

/**
 * Strip JS/TS comments while preserving string/template literals.
 * Used for regexes that expect string literals intact.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g, (m, quote) => (quote ? m : " "));
}

// Matches:
//  1. Static `import ... from './rel'` and `import './rel'` (never crosses `;`)
//  2. Re-exports `export { ... } from './rel'` / `export * [as ns] from './rel'`
const STATIC_IMPORT_RE = /(?:^|[\s;{}])(?:import\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?|export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+)["'](\.\.?\/[^"']+)["']/g;

const IDENT_CHAR_RE = /[\w$]/;
const NON_CALL_PREV_WORDS = new Set(["function", "const", "let", "var", "class", "async", "get", "set"]);

/**
 * Scan JS/TS source outside comments and string literals to find all `import(...)` and `require(...)`
 * call expressions. Literal string arguments are resolved statically (relative ones collected);
 * any computed/dynamic argument is reported in `dynamicImports` so callers can fail closed.
 */
function scanDynamicCalls(source) {
  const s = String(source ?? "");
  const n = s.length;
  const relativeImports = [];
  const dynamicImports = [];

  const skipWsAndComments = (idx) => {
    let i = idx;
    while (i < n) {
      const c = s[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") { i++; continue; }
      if (c === "/" && s[i + 1] === "/") {
        i += 2;
        while (i < n && s[i] !== "\n") i++;
        continue;
      }
      if (c === "/" && s[i + 1] === "*") {
        i += 2;
        while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      break;
    }
    return i;
  };

  /** Read a balanced parenthesized argument list starting right after `(`. Returns `{ arg, end }` or null. */
  const readCallArg = (openIdx) => {
    let i = openIdx + 1;
    let depth = 1;
    while (i < n && depth > 0) {
      const c = s[i];
      if (c === "/" && s[i + 1] === "/") {
        i += 2;
        while (i < n && s[i] !== "\n") i++;
        continue;
      }
      if (c === "/" && s[i + 1] === "*") {
        i += 2;
        while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
        i = Math.min(n, i + 2);
        continue;
      }
      if (c === "'" || c === '"' || c === "`") {
        const q = c;
        i++;
        while (i < n && s[i] !== q) {
          if (s[i] === "\\") i += 2;
          else i++;
        }
        i = Math.min(n, i + 1);
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") depth--;
      i++;
    }
    if (depth !== 0) return null;
    return { raw: s.slice(openIdx + 1, i - 1), end: i };
  };

  /** Extract the first argument before any top-level comma (e.g. `import("./a.json", { with: ... })`). */
  const firstArgText = (raw) => {
    const cleaned = stripComments(raw).trim();
    let depth = 0;
    for (let i = 0; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (c === "'" || c === '"' || c === "`") {
        const q = c;
        i++;
        while (i < cleaned.length && cleaned[i] !== q) {
          if (cleaned[i] === "\\") i += 2;
          else i++;
        }
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === "," && depth === 0) return cleaned.slice(0, i).trim();
    }
    return cleaned;
  };

  const prevNonWsChar = (idx) => {
    let i = idx - 1;
    while (i >= 0 && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i--;
    return i >= 0 ? s[i] : "";
  };

  const prevWord = (idx) => {
    let i = idx - 1;
    while (i >= 0 && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i--;
    const end = i + 1;
    while (i >= 0 && IDENT_CHAR_RE.test(s[i])) i--;
    return s.slice(i + 1, end);
  };

  // Stack of brace depths for `${...}` inside template literals so we scan expressions inside templates too.
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === "/" && s[i + 1] === "/") {
      i += 2;
      while (i < n && s[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }
    if (c === "'" || c === '"') {
      const q = c;
      i++;
      while (i < n && s[i] !== q) {
        if (s[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(n, i + 1);
      continue;
    }
    if (c === "`") {
      i++;
      while (i < n && s[i] !== "`") {
        if (s[i] === "\\") { i += 2; continue; }
        if (s[i] === "$" && s[i + 1] === "{") {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          i += 2;
          break;
        }
        i++;
      }
      if (i < n && s[i] === "`") i++;
      continue;
    }
    if (c === "{") { braceDepth++; i++; continue; }
    if (c === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceDepths.length && templateBraceDepths.at(-1) === braceDepth) {
        templateBraceDepths.pop();
        i++;
        // Resume scanning the enclosing template literal
        while (i < n && s[i] !== "`") {
          if (s[i] === "\\") { i += 2; continue; }
          if (s[i] === "$" && s[i + 1] === "{") {
            templateBraceDepths.push(braceDepth);
            braceDepth++;
            i += 2;
            break;
          }
          i++;
        }
        if (i < n && s[i] === "`") i++;
        continue;
      }
      i++;
      continue;
    }
    if (IDENT_CHAR_RE.test(c)) {
      const start = i;
      while (i < n && IDENT_CHAR_RE.test(s[i])) i++;
      const word = s.slice(start, i);
      if (word === "import" || word === "require") {
        const prevCh = prevNonWsChar(start);
        if (prevCh === ".") continue;
        if (word === "require" && NON_CALL_PREV_WORDS.has(prevWord(start))) continue;
        const after = skipWsAndComments(i);
        if (s[after] === "(") {
          const call = readCallArg(after);
          if (!call) {
            dynamicImports.push(`${word}(<unterminated>)`);
            continue;
          }
          const arg = firstArgText(call.raw);
          const lit = arg.match(/^(["'])((?:\\.|(?!\1)[^\\])*)\1$/);
          if (lit) {
            const spec = lit[2];
            if (spec.startsWith("./") || spec.startsWith("../")) relativeImports.push(spec);
          } else {
            dynamicImports.push(`${word}(${arg.slice(0, 40)})`);
          }
        }
      }
      continue;
    }
    i++;
  }
  return { relativeImports, dynamicImports };
}

/** Analyze a JS/TS module for static/literal relative imports and any computed/dynamic import/require calls. */
export function analyzeModuleImports(source) {
  const cleaned = stripComments(String(source ?? ""));
  const rel = new Set();
  for (const m of cleaned.matchAll(STATIC_IMPORT_RE)) {
    if (m[1]) rel.add(m[1]);
  }
  const { relativeImports, dynamicImports } = scanDynamicCalls(source);
  for (const spec of relativeImports) rel.add(spec);
  return { relativeImports: [...rel], dynamicImports };
}

/** Extract deduplicated relative ESM specifiers (`./...` or `../...`) from JS/TS source text. */
export function extractRelativeImports(source) {
  return analyzeModuleImports(source).relativeImports;
}

const VALIDATE_SYNTAX_SCRIPT = `
const vm = require("node:vm");
const mod = require("node:module");
const fs = require("node:fs");
const items = JSON.parse(fs.readFileSync(0, "utf8"));
const deps = {};
for (const [file, src] of items) {
  try {
    if (/\\.json$/i.test(file)) {
      JSON.parse(src);
      deps[file] = [];
    } else if (/\\.cjs$/i.test(file)) {
      new vm.Script(src, { filename: file });
      deps[file] = [];
    } else {
      const js = /\\.[cm]?tsx?$/i.test(file) ? mod.stripTypeScriptTypes(src) : src;
      const m = new vm.SourceTextModule(js, { identifier: file });
      deps[file] = Array.isArray(m.dependencySpecifiers) ? m.dependencySpecifiers : [];
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, file, error: String(err && err.message || err) }));
    process.exit(0);
  }
}
process.stdout.write(JSON.stringify({ ok: true, deps }));
`;

/**
 * Validate JS/TS/JSON module syntax for a batch of `[path, source]` entries using V8's real parser
 * (`vm.SourceTextModule` / `vm.Script` / `JSON.parse`) and return each ESM module's static `dependencySpecifiers`.
 */
export function defaultValidateModuleSyntaxBatch(entries) {
  if (!entries.length) return { ok: true, deps: {} };
  try {
    const out = execFileSync(process.execPath, ["--experimental-vm-modules", "-e", VALIDATE_SYNTAX_SCRIPT], {
      input: JSON.stringify(entries),
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 64 << 20,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const parsed = JSON.parse(out);
    if (!parsed || typeof parsed.ok !== "boolean") {
      return { ok: false, reason: "invalid syntax validator response" };
    }
    if (!parsed.ok) {
      return { ok: false, reason: `invalid syntax in ${parsed.file}: ${parsed.error}` };
    }
    return { ok: true, deps: parsed.deps ?? {} };
  } catch (err) {
    return { ok: false, reason: `syntax validation failed: ${firstLine(err)}` };
  }
}

const DEP_MANIFEST_RE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc)$/i;
const RUNNER_CONFIG_RE = /(?:^|\/)(?:\.?runner[-_.]?config(?:\.[^/]+)?|runner\.(?:json|ya?ml|toml|ini|env))$/i;
const RUNNER_NON_RUNTIME_FILES = new Set(["runner/measure.mjs"]);
const isTestOrDoc = (p) => /\.test\.[cm]?[jt]sx?$/i.test(p) || /\.md$/i.test(p);

/**
 * Compute the static ESM import closure of `entry` (default `runner/server.mjs`) at `commit`.
 * Fails closed (`{ ok: false, reason }`) if `entry` or any transitively imported local file
 * cannot be read from git at `commit`, escapes the repository root, contains a computed/dynamic
 * `import(expr)` or `require(expr)`, or has invalid module syntax.
 */
export function runnerImportClosure(repoRoot, commit, {
  entry = RUNNER_ENTRY,
  gitBatch = defaultGitCatFileBatch,
  validateSyntax = defaultValidateModuleSyntaxBatch,
} = {}) {
  const sha = String(commit ?? "").trim();
  if (!sha) return { ok: false, reason: "missing commit" };
  const visited = new Set([entry]);
  const sources = new Map();
  let wave = [{ path: entry, importedBy: null }];

  const enqueueSpec = (fromPath, spec, nextWave) => {
    if (!spec.startsWith("./") && !spec.startsWith("../")) return null;
    const next = posix.normalize(posix.join(posix.dirname(fromPath), spec));
    if (next.startsWith("..") || next === "." || next.startsWith("/")) {
      return `import ${spec} in ${fromPath} escapes repo root`;
    }
    if (!visited.has(next)) {
      visited.add(next);
      nextWave.push({ path: next, importedBy: fromPath });
    }
    return null;
  };

  const validated = new Set();
  while (wave.length) {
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
        sources.set(w.path, res.content);
        const analysis = analyzeModuleImports(res.content);
        if (analysis.dynamicImports.length) {
          return {
            ok: false,
            reason: `computed/dynamic import in ${w.path}: ${analysis.dynamicImports[0]}`,
          };
        }
        for (const spec of analysis.relativeImports) {
          const escapeErr = enqueueSpec(w.path, spec, nextWave);
          if (escapeErr) return { ok: false, reason: escapeErr };
        }
      }
      wave = nextWave;
    }

    const toValidate = [];
    for (const [file, content] of sources) {
      if (!validated.has(file)) toValidate.push([file, content]);
    }
    if (toValidate.length) {
      const check = validateSyntax(toValidate);
      if (!check?.ok) {
        return { ok: false, reason: check?.reason || "module syntax validation failed" };
      }
      const followUp = [];
      for (const [file] of toValidate) {
        validated.add(file);
        const v8Specs = check.deps?.[file];
        if (Array.isArray(v8Specs)) {
          for (const spec of v8Specs) {
            const escapeErr = enqueueSpec(file, spec, followUp);
            if (escapeErr) return { ok: false, reason: escapeErr };
          }
        }
      }
      wave = followUp;
    }
  }
  return { ok: true, files: visited };
}

/**
 * Determine whether any file in the runner's static ESM import closure (from `runner/server.mjs`)
 * changed between `fromSha` and `toSha`.
 *
 * Fail closed: if `fromSha` or `toSha` is missing/invalid, the git diff fails, any dependency
 * manifest/lockfile changes, the import closure cannot be computed (missing file, invalid syntax,
 * or computed/dynamic import), or any unclassified file under `runner/` (or runner config) changes,
 * returns `{ needed: true, failClosed: true, reason, changed, closureSize }`.
 */
export function runnerRestartNeeded(fromSha, toSha, {
  repoRoot = rootDir,
  entry = RUNNER_ENTRY,
  git = defaultGit,
  gitBatch = defaultGitCatFileBatch,
  validateSyntax = defaultValidateModuleSyntaxBatch,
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

  const diffPaths = diffOut.split("\n").map((l) => l.trim()).filter(Boolean);

  const manifestChanges = diffPaths.filter((p) => DEP_MANIFEST_RE.test(p)).sort();
  if (manifestChanges.length) {
    const shown = manifestChanges.slice(0, 5).join(", ");
    const more = manifestChanges.length > 5 ? ` +${manifestChanges.length - 5} more` : "";
    return {
      needed: true,
      failClosed: true,
      reason: `dependency manifest/lockfile changed (${shown}${more})`,
      changed: manifestChanges,
      closureSize: 0,
    };
  }

  const closure = runnerImportClosure(repoRoot, to, { entry, gitBatch, validateSyntax });
  if (!closure.ok) {
    return {
      needed: true,
      failClosed: true,
      reason: `cannot compute runner import closure: ${closure.reason}`,
      changed: [],
      closureSize: 0,
    };
  }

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

  const unclassifiedRunner = diffPaths.filter((p) => {
    if (RUNNER_CONFIG_RE.test(p)) return true;
    if (p.startsWith("runner/") && !RUNNER_NON_RUNTIME_FILES.has(p) && !isTestOrDoc(p)) return true;
    return false;
  }).sort();
  if (unclassifiedRunner.length) {
    const shown = unclassifiedRunner.slice(0, 5).join(", ");
    const more = unclassifiedRunner.length > 5 ? ` +${unclassifiedRunner.length - 5} more` : "";
    return {
      needed: true,
      failClosed: true,
      reason: `unclassified runner file/config changed (${shown}${more})`,
      changed: unclassifiedRunner,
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
