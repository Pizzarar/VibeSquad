import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";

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
 * Read a batch of `<tag>:<rel>` (or `<rel>`) files directly from `rootDir` on disk.
 * Mirrors `defaultGitCatFileBatch` so `runnerImportClosure` works identically on a runtime mirror
 * (no `.git` directory) and on a git commit. Rejects symlinks, non-regular files, and escapes.
 */
export function readDiskFilesBatch(rootDir, specs) {
  if (!specs.length) return [];
  let realRoot;
  try { realRoot = realpathSync(rootDir); } catch {
    return specs.map(() => ({ found: false, type: "missing", content: "" }));
  }
  return specs.map((spec) => {
    const idx = spec.indexOf(":");
    const rel = idx >= 0 ? spec.slice(idx + 1) : spec;
    const abs = join(rootDir, ...rel.split("/"));
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile()) return { found: false, type: "missing", content: "" };
      const real = realpathSync(abs);
      const inside = relative(realRoot, real);
      if (!inside || inside.startsWith("..") || isAbsolute(inside)) return { found: false, type: "missing", content: "" };
      return { found: true, type: "blob", content: readFileSync(real, "utf8") };
    } catch {
      return { found: false, type: "missing", content: "" };
    }
  });
}

// Matches:
//  1. Static `import ... from './rel'` and `import './rel'` (never crosses `;`)
//  2. Re-exports `export { ... } from './rel'` / `export * [as ns] from './rel'`
const STATIC_IMPORT_RE = /(?:^|[\s;{}])(?:import\s+(?:type\s+)?(?:[^;'"`]*?\s+from\s+)?|export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+)["'](\.\.?\/[^"']+)["']/g;

const IDENT_CHAR_RE = /[\w$]/;
const isLineTerminator = (ch) => ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";
const NON_CALL_PREV_WORDS = new Set(["function", "const", "let", "var", "class", "async", "get", "set"]);
const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "delete", "void", "typeof", "yield", "await",
  "in", "instanceof", "of", "new", "else", "do", "export", "default",
]);

/**
 * Lex JS/TS source (handling comments, strings, nested template literals, and regex literals)
 * to find all `import(...)` and `require(...)` call expressions and produce a comment-stripped copy.
 *
 * Fail-closed guarantees:
 *  - Any computed/dynamic `import(expr)` or `require(expr)` is recorded in `dynamicImports`.
 *  - Any ambiguous `/` regex-vs-division context (e.g. after `}`, `++`, `--`) or unterminated
 *    comment/string/template/regex fails closed via `dynamicImports`.
 *  - Independent raw fallback: any `import(` or `require(` occurrence in the source that cannot
 *    be proven to be a static string literal, non-call declaration/property, or inside an
 *    unambiguous comment/string/template-text/regex range fails closed.
 */
function scanModuleSource(source) {
  const s = String(source ?? "");
  const n = s.length;
  const relativeImports = [];
  const dynamicImports = [];
  const ignoredRanges = []; // [start, end) of proven comments, strings, template-text, regexes
  const safeCallStarts = new Set(); // offsets of proven-safe `import` / `require` identifiers
  const strippedChunks = [];
  let strippedCursor = 0;

  const markCommentRange = (start, end) => {
    ignoredRanges.push([start, end]);
    strippedChunks.push(s.slice(strippedCursor, start), " ");
    strippedCursor = end;
  };

  const skipWsAndComments = (idx) => {
    let i = idx;
    while (i < n) {
      const c = s[i];
      if (c === " " || c === "\t" || isLineTerminator(c)) { i++; continue; }
      if (c === "/" && s[i + 1] === "/") {
        i += 2;
        while (i < n && !isLineTerminator(s[i])) i++;
        continue;
      }
      if (c === "/" && s[i + 1] === "*") {
        i += 2;
        while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
        if (i >= n) return -1;
        i += 2;
        continue;
      }
      break;
    }
    return i;
  };

  /** Classify whether `/` at the current position starts a regex literal, division, or is ambiguous. */
  const slashKind = (prevTok, lastParenWasControl) => {
    if (!prevTok || prevTok.type === "start") return "regex";
    if (prevTok.type === "ident") {
      return REGEX_PREV_KEYWORDS.has(prevTok.value) ? "regex" : "div";
    }
    if (prevTok.type === "number" || prevTok.type === "string" || prevTok.type === "template" || prevTok.type === "regex") {
      return "div";
    }
    if (prevTok.type === "punct") {
      const v = prevTok.value;
      if (v === "]") return "div";
      if (v === ")") return lastParenWasControl ? "regex" : "div";
      if (v === "}" || v === "++" || v === "--") return "ambiguous";
      return "regex";
    }
    return "ambiguous";
  };

  const readTemplateChunk = (startIdx) => {
    let i = startIdx;
    while (i < n) {
      const c = s[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") {
        ignoredRanges.push([startIdx - 1, i + 1]);
        return { kind: "end", next: i + 1 };
      }
      if (c === "$" && s[i + 1] === "{") {
        ignoredRanges.push([startIdx - 1, i + 2]);
        return { kind: "expr", next: i + 2 };
      }
      i++;
    }
    return { kind: "unterminated", next: n };
  };

  const templateBraceDepths = [];
  const parenStack = []; // booleans: true if `(` followed `if`/`while`/`for`/`with`
  let braceDepth = 0;
  let prevTok = { type: "start", value: "" };
  let lastParenWasControl = false;
  let i = 0;

  while (i < n) {
    const c = s[i];
    if (c === " " || c === "\t" || isLineTerminator(c)) { i++; continue; }

    // Line comment
    if (c === "/" && s[i + 1] === "/") {
      const start = i;
      i += 2;
      while (i < n && !isLineTerminator(s[i])) i++;
      markCommentRange(start, i);
      continue;
    }

    // Block comment
    if (c === "/" && s[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++;
      if (i >= n) {
        dynamicImports.push(`unterminated block comment at offset ${start}`);
        break;
      }
      i += 2;
      markCommentRange(start, i);
      continue;
    }

    // Slash: regex literal vs division vs ambiguous
    if (c === "/") {
      const kind = slashKind(prevTok, lastParenWasControl);
      if (kind === "ambiguous") {
        dynamicImports.push(`ambiguous '/' after '${prevTok.value}' at offset ${i}`);
        i++;
        prevTok = { type: "punct", value: "/" };
        continue;
      }
      if (kind === "regex") {
        const start = i;
        i++;
        let inClass = false;
        let closed = false;
        while (i < n) {
          const ch = s[i];
          if (isLineTerminator(ch)) break;
          if (ch === "\\") {
            if (i + 1 >= n || isLineTerminator(s[i + 1])) break;
            i += 2;
            continue;
          }
          if (ch === "[" && !inClass) { inClass = true; i++; continue; }
          if (ch === "]" && inClass) { inClass = false; i++; continue; }
          if (ch === "/" && !inClass) {
            i++;
            while (i < n && /[a-zA-Z]/.test(s[i])) i++;
            closed = true;
            break;
          }
          i++;
        }
        if (!closed) {
          dynamicImports.push(`unterminated regex literal at offset ${start}`);
          break;
        }
        ignoredRanges.push([start, i]);
        prevTok = { type: "regex", value: "" };
        continue;
      }
      // Division operator (`/` or `/=`)
      if (s[i + 1] === "=") {
        i += 2;
        prevTok = { type: "punct", value: "/=" };
      } else {
        i++;
        prevTok = { type: "punct", value: "/" };
      }
      continue;
    }

    // Single or double-quoted string literal
    if (c === "'" || c === '"') {
      const start = i;
      const q = c;
      i++;
      let closed = false;
      while (i < n) {
        if (s[i] === "\\") { i += 2; continue; }
        if (s[i] === q) { i++; closed = true; break; }
        if (s[i] === "\n" || s[i] === "\r") break;
        i++;
      }
      if (!closed) {
        dynamicImports.push(`unterminated string literal at offset ${start}`);
        break;
      }
      ignoredRanges.push([start, i]);
      prevTok = { type: "string", value: q };
      continue;
    }

    // Template literal
    if (c === "`") {
      const start = i;
      const res = readTemplateChunk(i + 1);
      if (res.kind === "unterminated") {
        dynamicImports.push(`unterminated template literal at offset ${start}`);
        break;
      }
      i = res.next;
      if (res.kind === "expr") {
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        prevTok = { type: "punct", value: "${" };
      } else {
        prevTok = { type: "template", value: "`" };
      }
      continue;
    }

    // Braces (with template `${...}` resumption)
    if (c === "{") {
      braceDepth++;
      i++;
      prevTok = { type: "punct", value: "{" };
      continue;
    }
    if (c === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (templateBraceDepths.length && templateBraceDepths.at(-1) === braceDepth) {
        templateBraceDepths.pop();
        const start = i;
        const res = readTemplateChunk(i + 1);
        if (res.kind === "unterminated") {
          dynamicImports.push(`unterminated template literal at offset ${start}`);
          break;
        }
        i = res.next;
        if (res.kind === "expr") {
          templateBraceDepths.push(braceDepth);
          braceDepth++;
          prevTok = { type: "punct", value: "${" };
        } else {
          prevTok = { type: "template", value: "`" };
        }
        continue;
      }
      i++;
      prevTok = { type: "punct", value: "}" };
      continue;
    }

    // Parentheses (track control-statement parens so `if (x) /re/` vs `(a + b) / c` is exact)
    if (c === "(") {
      const isControl = prevTok.type === "ident" && CONTROL_PAREN_KEYWORDS.has(prevTok.value);
      parenStack.push(isControl);
      i++;
      prevTok = { type: "punct", value: "(" };
      continue;
    }
    if (c === ")") {
      lastParenWasControl = parenStack.length ? parenStack.pop() : false;
      i++;
      prevTok = { type: "punct", value: ")" };
      continue;
    }

    // Numbers (so `123 / 2` is division)
    if (c >= "0" && c <= "9") {
      while (i < n && /[\w.]/.test(s[i])) i++;
      prevTok = { type: "number", value: "" };
      continue;
    }

    // Identifiers & keywords
    if (IDENT_CHAR_RE.test(c)) {
      const start = i;
      while (i < n && IDENT_CHAR_RE.test(s[i])) i++;
      const word = s.slice(start, i);
      if (word === "import" || word === "require") {
        const isPropAccess = prevTok.type === "punct" && prevTok.value === ".";
        const isNonCallDecl = word === "require" && prevTok.type === "ident" && NON_CALL_PREV_WORDS.has(prevTok.value);
        if (isPropAccess || isNonCallDecl) {
          safeCallStarts.add(start);
        } else {
          const after = skipWsAndComments(i);
          if (after < 0) {
            dynamicImports.push(`${word}(<unterminated comment>)`);
          } else if (s[after] === "(") {
            const argStart = skipWsAndComments(after + 1);
            if (argStart < 0) {
              dynamicImports.push(`${word}(<unterminated>)`);
            } else if (s[argStart] === "'" || s[argStart] === '"') {
              const q = s[argStart];
              let j = argStart + 1;
              let closed = false;
              while (j < n) {
                if (s[j] === "\\") { j += 2; continue; }
                if (s[j] === q) { closed = true; break; }
                if (s[j] === "\n" || s[j] === "\r") break;
                j++;
              }
              if (!closed) {
                dynamicImports.push(`${word}(<unterminated string>)`);
              } else {
                const afterLit = skipWsAndComments(j + 1);
                if (afterLit >= 0 && (s[afterLit] === ")" || (word === "import" && s[afterLit] === ","))) {
                  const spec = s.slice(argStart + 1, j);
                  if (spec.startsWith("./") || spec.startsWith("../")) relativeImports.push(spec);
                  safeCallStarts.add(start);
                } else {
                  dynamicImports.push(`${word}(${s.slice(argStart, Math.min(n, argStart + 40))})`);
                }
              }
            } else {
              dynamicImports.push(`${word}(${s.slice(argStart, Math.min(n, argStart + 40))})`);
            }
          } else {
            safeCallStarts.add(start);
          }
        }
      }
      prevTok = { type: "ident", value: word };
      continue;
    }

    // Multi-char punctuators relevant to regex disambiguation (`++`, `--`, `=>`, `?.`)
    if ((c === "+" && s[i + 1] === "+") || (c === "-" && s[i + 1] === "-")) {
      prevTok = { type: "punct", value: s.slice(i, i + 2) };
      i += 2;
      continue;
    }
    if (c === "=" && s[i + 1] === ">") {
      prevTok = { type: "punct", value: "=>" };
      i += 2;
      continue;
    }
    if (c === "?" && s[i + 1] === "." && !(s[i + 2] >= "0" && s[i + 2] <= "9")) {
      prevTok = { type: "punct", value: "." };
      i += 2;
      continue;
    }

    prevTok = { type: "punct", value: c };
    i++;
  }

  strippedChunks.push(s.slice(strippedCursor));
  const commentStripped = strippedChunks.join("");

  // Independent fail-closed fallback: any raw `import(` or `require(` occurrence that is neither
  // inside a proven comment/string/template-text/regex range nor in `safeCallStarts` fails closed.
  if (!dynamicImports.length) {
    const isInsideIgnored = (pos) => {
      let lo = 0;
      let hi = ignoredRanges.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const [a, b] = ignoredRanges[mid];
        if (pos < a) hi = mid - 1;
        else if (pos >= b) lo = mid + 1;
        else return true;
      }
      return false;
    };
    const RAW_CALL_RE = /(?:^|[^\w$])(import|require)(?=\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n\r\u2028\u2029]*[\n\r\u2028\u2029]\s*)*\()/g;
    for (const m of s.matchAll(RAW_CALL_RE)) {
      const word = m[1];
      const pos = m.index + m[0].length - word.length;
      if (safeCallStarts.has(pos) || isInsideIgnored(pos)) continue;
      dynamicImports.push(`unverified ${word}( at offset ${pos}`);
      break;
    }
  }

  return { relativeImports, dynamicImports, commentStripped };
}

/** Analyze a JS/TS module for static/literal relative imports and any computed/dynamic import/require calls. */
export function analyzeModuleImports(source) {
  const { relativeImports, dynamicImports, commentStripped } = scanModuleSource(source);
  const rel = new Set(relativeImports);
  for (const m of commentStripped.matchAll(STATIC_IMPORT_RE)) {
    if (m[1]) rel.add(m[1]);
  }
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
const isRunnerHashedMjs = (p) => p.startsWith("runner/") && p.endsWith(".mjs");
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
    diffOut = git(repoRoot, "diff", "--name-only", "--no-renames", "-z", from, to);
  } catch (err) {
    return {
      needed: true,
      failClosed: true,
      reason: `cannot diff ${short(from)}..${short(to)}: ${firstLine(err)}`,
      changed: [],
      closureSize: 0,
    };
  }

  const diffPaths = diffOut.split("\0").filter(Boolean);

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
    // RR1 (`runner/server.mjs` hashRunnerFiles) now hashes the exact `runnerImportClosure`.
    // Keep `isRunnerHashedMjs` conservatively here so any changed `.mjs` under `runner/` (including
    // `runner/measure.mjs`) still fails closed to a runner restart (matches existing tests and older runners).
    if (isRunnerHashedMjs(p)) return true;
    if (p.startsWith("runner/") && !isTestOrDoc(p)) return true;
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
