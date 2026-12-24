import { posix } from "node:path";
import { adapterGraph } from "../schema.mjs";

const screenName = /(?:View|Page|Screen)$/;
// Whole pages that are not called one. Only a file's main component counts.
const entryFile = /^(?:src\/)?(?:main|index)\.[cm]?[jt]sx?$/;
const pageName = /(?:Dashboard|Desk|Settings)$/;
const crashCatcher = /ErrorBoundary$/; // Wraps the app; nobody opens it.
const capitalized = /^[A-Z][\w$]*$/;
const systemName = /(?:^|[\W_])(?:api|stores?|hooks?|services?|context)(?:[\W_]|$)|(?:Store|Context|Service|Api)$|^use[A-Z]/;
const noOp = /^(?:\(\)|[\w$]+|\([^)]*\))\s*=>\s*(?:\{\s*(?:return\s*(?:undefined|void\s+0)?\s*;?\s*)?\}|undefined|void\s+0)$/;

// A regular expression can only start where a value is expected.
const beforeRegex = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", ";", "=>", "return"]);

/**
 * Reads one token at a time. Failed looks ahead are remembered, so a file full of openings that never
 * close costs one pass, not one pass per opening.
 */
function tokenReader(source) {
  const space = /\s*/y;
  const word = /[\w$]+/y;
  const lineComment = /[^\r\n]*/y;
  const flags = /[a-z]*/y;
  const endOf = (pattern, at) => {
    pattern.lastIndex = at;
    pattern.exec(source);
    return pattern.lastIndex;
  };
  const endsLine = (char) => char === undefined || char === "\n" || char === "\r";
  const never = new Set(); // Closings that do not occur in the rest of the file.
  const openUntil = { '"': 0, "'": 0 }; // No string starting before this offset closes.
  let regexFailed; // Per offset: 1 when a regex cannot end from here, 2 the same from inside its [...].

  function closing(text, at) {
    if (never.has(text)) return;
    const found = source.indexOf(text, at);
    if (found >= 0) return found + text.length;
    never.add(text);
  }
  function string(start) {
    const quote = source[start];
    if (start < openUntil[quote]) return;
    let at = start + 1;
    while (!endsLine(source[at]) && source[at] !== quote) at += source[at] === "\\" ? 2 : 1;
    if (source[at] === quote) return at + 1;
    openUntil[quote] = at;
  }
  function regex(start) {
    if (source[start + 1] === "*" || source[start + 1] === "/") return;
    const walk = (visit) => {
      let state = 1;
      let at = start + 1;
      while (!endsLine(source[at]) && !(regexFailed?.[at] & state)) {
        visit?.(at, state);
        const char = source[at];
        if (char === "/" && state === 1) return endOf(flags, at + 1);
        if (char === "\\") {
          if (endsLine(source[at + 1])) return;
          at++;
        } else if (char === "[") state = 2;
        else if (char === "]") state = 1;
        at++;
      }
    };
    const end = walk();
    if (end) return end;
    regexFailed ??= new Uint8Array(source.length);
    walk((at, state) => { regexFailed[at] |= state; });
  }

  /** The token at or after `from`; `before` is the one in front of it. A template is only its opening backtick here. */
  return function read(from, before) {
    const start = endOf(space, from);
    const char = source[start];
    if (char === undefined) return;
    const next = source[start + 1];
    let end;
    if (char === "/") {
      if (next === "/") end = endOf(lineComment, start);
      else if (next === "*") end = closing("*/", start + 2);
      else if (!before || beforeRegex.has(before)) end = regex(start);
    } else if (char === '"' || char === "'") end = string(start) ?? (before === "=" ? closing(char, start + 1) : undefined);
    else if (char === "=" && next === ">") end = start + 2;
    else {
      word.lastIndex = start;
      if (word.test(source)) end = word.lastIndex;
    }
    return { start, end: end ?? start + 1 };
  };
}

const isComment = (raw) => raw.startsWith("//") || raw.startsWith("/*");

/** Where the template starting at `start` ends, following `${}` parts that hold templates of their own. */
function templateEnd(source, start, read) {
  const text = /\\[\s\S]|`|\$\{/g;
  // Each entry is an open template, holding how many braces are open in its current ${} part (0: in its text).
  const open = [0];
  let at = start + 1;
  let before;
  while (open.length) {
    if (!open.at(-1)) {
      text.lastIndex = at;
      const match = text.exec(source);
      if (!match) return;
      at = text.lastIndex;
      if (match[0] === "`") open.pop();
      else if (match[0] === "${") open[open.length - 1] = 1;
      before = match[0] === "${" ? "{" : match[0];
      continue;
    }
    const token = read(at, before);
    if (!token) return;
    at = token.end;
    const raw = source.slice(token.start, at);
    if (isComment(raw)) continue;
    before = raw;
    if (raw === "`") open.push(0);
    else if (raw === "{") open[open.length - 1]++;
    else if (raw === "}") open[open.length - 1]--;
  }
  return at;
}

function tokenize(source) {
  // Keep source locations and matched delimiters. Comments, strings, templates and regular
  // expressions form single tokens so their contents cannot be mistaken for code. A quote that
  // does not close on its line is an apostrophe in page text, unless it is a value after "=".
  const read = tokenReader(source);
  const tokens = [];
  const stack = [];
  const opening = new Map([["(", ")"], ["{", "}"], ["[", "]"]]);
  let line = 1;
  let offset = 0;
  let templates = true;
  for (let token = read(0); token; token = read(offset, tokens.at(-1)?.raw)) {
    while (offset < token.start) if (source[offset++] === "\n") line++;
    let { end } = token;
    if (source[offset] === "`" && templates) {
      const whole = templateEnd(source, offset, read);
      if (whole) end = whole;
      else templates = false; // Nothing closes it, so read the rest of the file as plain code.
    }
    const raw = source.slice(offset, end);
    if (!isComment(raw)) {
      const index = tokens.length;
      tokens.push({ raw, line, start: offset, end, parent: stack.at(-1) });
      if (opening.has(raw)) stack.push(index);
      if (opening.get(tokens[stack.at(-1)]?.raw) === raw) tokens[stack.pop()].close = index;
    }
    while (offset < end) if (source[offset++] === "\n") line++;
  }
  return tokens;
}

const rawAt = (tokens, index) => tokens[index]?.raw;
const literal = (raw) => raw && (/^["']/.test(raw) || (raw.startsWith("`") && !raw.includes("${")))
  ? raw.slice(1, -1) : undefined;

function valueAt(tokens, index) {
  const first = tokens[index];
  if (!first) return [];
  return first.raw === "{" && first.close != null
    ? tokens.slice(index + 1, first.close) : [first];
}

function componentValue(tokens) {
  const values = tokens.map(({ raw }) => raw);
  const name = values[0] === "<" ? values[1] : values[0];
  return capitalized.test(name ?? "") ? name : undefined;
}

function importBindings(tokens, index) {
  const bindings = [];
  let i = index + 1;
  // `import "./setup"` binds nothing, but it does load the file.
  const bare = literal(rawAt(tokens, i));
  if (bare) return { specifier: bare, bindings, line: tokens[index].line };
  if (rawAt(tokens, i) === "type") return null;
  if (/^[\w$]+$/.test(rawAt(tokens, i) ?? "")) bindings.push([tokens[i++].raw, "default"]);
  if (rawAt(tokens, i) === ",") i++;
  if (rawAt(tokens, i) === "{") {
    const close = tokens[i].close;
    for (i++; close != null && i < close; i++) {
      if (tokens[i].raw === ",") continue;
      if (tokens[i].raw === "type" && rawAt(tokens, i + 1) !== "as") {
        while (i < close && tokens[i].raw !== ",") i++;
        continue;
      }
      const imported = tokens[i].raw;
      let local = imported;
      if (rawAt(tokens, i + 1) === "as") {
        local = tokens[i + 2]?.raw;
        i += 2;
      }
      if (local) bindings.push([local, imported]);
    }
    if (close != null) i = close + 1;
  } else if (rawAt(tokens, i) === "*" && rawAt(tokens, i + 1) === "as") {
    if (tokens[i + 2]) bindings.push([tokens[i + 2].raw, "*"]);
    i += 3;
  }
  const specifier = rawAt(tokens, i) === "from" && literal(rawAt(tokens, i + 1));
  return specifier && bindings.length ? { specifier, bindings, line: tokens[index].line } : null;
}

function defaultExportBinding(tokens, index) {
  const callee = rawAt(tokens, index) === "React" && rawAt(tokens, index + 1) === "." ? index + 2 : index;
  let nameIndex = index;
  let end = index;
  if (["memo", "forwardRef"].includes(rawAt(tokens, callee)) && rawAt(tokens, callee + 1) === "(") {
    nameIndex = callee + 2;
    const close = tokens[callee + 1].close;
    const afterName = nameIndex + 1;
    if (close == null || (afterName !== close && rawAt(tokens, afterName) !== ",")) return;
    end = close;
  }
  const name = rawAt(tokens, nameIndex);
  if (!capitalized.test(name ?? "")) return;
  const following = tokens[end + 1];
  if (!following || following.raw === ";" ||
      (following.line > tokens[end].line && !/^[.(\[\x60?+*/%<>=!&|^,-]/.test(following.raw) &&
        !["as", "satisfies", "in", "instanceof"].includes(following.raw))) return name;
}

function collectNamedExports(tokens, index, names) {
  const close = tokens[index].close;
  if (close == null || rawAt(tokens, close + 1) === "from") return;
  for (let i = index + 1; i < close; i++) {
    const name = tokens[i].raw;
    if (capitalized.test(name) && ["{", ","].includes(rawAt(tokens, i - 1)) &&
        [",", "}", "as"].includes(rawAt(tokens, i + 1))) names.add(name);
  }
}

function openTag(tokens, index) {
  const tag = rawAt(tokens, index + 1);
  if (!/^[\w$][\w$-]*$/.test(tag ?? "")) return;
  const attrs = new Map();
  let spread = false;
  let i = index + 2;
  while (tokens[i]) {
    const raw = tokens[i].raw;
    if (raw === ">" || (raw === "/" && rawAt(tokens, i + 1) === ">")) return { tag, attrs, spread, end: i };
    if (raw === "{" && tokens[i].close != null) {
      spread ||= [1, 2, 3].every((offset) => rawAt(tokens, i + offset) === ".");
      i = tokens[i].close + 1;
      continue;
    }
    if (!/^[\w$-]+$/.test(raw)) return;
    let name = raw;
    i++;
    while (rawAt(tokens, i) === "-" || rawAt(tokens, i) === ":") {
      name += tokens[i].raw + (rawAt(tokens, i + 1) ?? "");
      i += 2;
    }
    if (rawAt(tokens, i) !== "=") {
      attrs.set(name, []);
      continue;
    }
    const value = tokens[++i];
    if (!value) return;
    attrs.set(name, valueAt(tokens, i));
    i = (value.raw === "{" ? value.close ?? i : i) + 1;
  }
}

function routeObject(tokens, index) {
  const close = tokens[index].close;
  if (close == null || !["path", "index", "id", "element", "Component", "children", "loader"].includes(
    literal(rawAt(tokens, index + 1)) ?? rawAt(tokens, index + 1))) return;
  // Only how a value starts is ever read. Keeping all of it, or looking inside it, would read nested objects once per level.
  const props = new Map();
  for (let i = index + 1; i < close; i = (tokens[i].close ?? i) + 1) {
    const name = literal(tokens[i].raw) ?? tokens[i].raw;
    if (rawAt(tokens, i + 1) === ":") {
      const start = i + 2;
      i = start;
      while (i < close && rawAt(tokens, i) !== ",") i = (tokens[i].close ?? i) + 1;
      props.set(name, tokens.slice(start, Math.min(i, start + 2)));
      if (i >= close) break;
    }
  }
  if ((props.has("path") || props.has("index")) && (props.has("element") || props.has("Component") || props.has("children"))) return props;
}

const jsxExpressionStart = new Set(["return", "=>", "(", "{", "[", "=", ":", "?", "&", "|", ",", ">", ";"]);

function enclosingComponent(module, index) {
  const owner = module.declarations.findLast(({ name, callable, start, end }) =>
    start < index && end >= index && (callable || capitalized.test(name)));
  return owner && capitalized.test(owner.name) ? owner : undefined;
}

function sourceModule(file, source) {
  const tokens = tokenize(source);
  const imports = [];
  const declarations = [];
  const namedExports = new Set();
  let defaultBinding;
  const tags = [];
  const routes = [];
  const calls = [];
  const jsxStack = [];
  const jsxFile = /\.[jt]sx$|\.[cm]?js$/.test(file);
  const objectRoutes = [];
  for (let i = 0; i < tokens.length; i++) {
    const { raw, line, parent } = tokens[i];
    const next = rawAt(tokens, i + 1);
    if (raw === "import") {
      const binding = importBindings(tokens, i);
      if (binding) imports.push(binding);
    }
    if (raw === "export" && parent == null) {
      if (next === "default") defaultBinding = defaultExportBinding(tokens, i + 2);
      if (next === "{") collectNamedExports(tokens, i + 1, namedExports);
    }
    if (["function", "class", "const", "let"].includes(raw) && /^[\w$]+$/.test(next ?? "")) {
      const defaultExport = rawAt(tokens, i - 1) === "default";
      let end = i + 2;
      const callable = raw === "function" || raw === "class";
      if (callable) {
        let typeDepth = 0;
        while (tokens[end]) {
          const token = tokens[end].raw;
          if (!typeDepth && ["{", ";", "="].includes(token)) break;
          // Another declaration before any body: this one could not be read.
          if (["function", "class"].includes(token) && tokens[end - 1].raw !== "extends") break;
          if (token === "<") typeDepth++;
          if (token === ">" && typeDepth) typeDepth--;
          end = (tokens[end].close ?? end) + 1;
        }
        end = tokens[end]?.close ?? end;
      } else {
        while (tokens[end] && ![";", "export", "const", "let", "function"].includes(tokens[end].raw)) {
          if (tokens[end].line > line && ["}", "return"].includes(tokens[end].raw)) break;
          end = (tokens[end].close ?? end) + 1;
        }
        end--;
      }
      const exported = defaultExport || rawAt(tokens, i - 1) === "export" ||
        (rawAt(tokens, i - 1) === "async" && rawAt(tokens, i - 2) === "export");
      // An unmatched delimiter (for example inside a regex literal) cannot
      // establish a scope for the rest of the file.
      let scope = parent;
      while (scope != null && tokens[scope].close == null) scope = tokens[scope].parent;
      declarations.push({ name: next, line, start: i, end, defaultExport, exported, topLevel: scope == null, callable });
    }
    if (raw === "<" && jsxFile) {
      const frame = jsxStack.at(-1);
      const child = frame && frame.end < i && frame.parent === tokens[i].parent;
      if (next === "/" && child && (rawAt(tokens, i + 2) === (frame.tag || ">"))) {
        jsxStack.pop();
      } else if (next !== "/" && (child || !i || jsxExpressionStart.has(rawAt(tokens, i - 1)))) {
        const jsx = next === ">" ? { tag: "", end: i + 1 } : openTag(tokens, i);
        // A generic arrow's type parameters can look like a bare JSX tag.
        if (jsx && (child || rawAt(tokens, jsx.end + 1) !== "(" || jsx.attrs?.size)) {
          if (jsx.tag) {
            const text = source.slice(tokens[jsx.end + (tokens[jsx.end].raw === "/" ? 1 : 0)].end);
            const content = tokens[jsx.end].raw === ">" ? text.match(/^([^<>{}\r\n]{1,200})</)?.[1]?.trim() : undefined;
            const form = frame?.end < i ? frame.form : undefined;
            tags.push({ ...jsx, index: i, line, content, form });
          }
          const parentRoute = frame?.route;
          const route = jsx.tag === "Route" ? { attrs: jsx.attrs, line, index: i, parent: parentRoute } : undefined;
          if (route) routes.push(route);
          // Each open tag carries its nearest form and route, so deep nesting is not searched again per tag.
          if (tokens[jsx.end].raw === ">") jsxStack.push({ ...jsx, parent: tokens[i].parent,
            route: route ?? parentRoute, form: jsx.tag === "form" ? jsx : frame?.form });
        }
      }
    }
    if (raw === "{") {
      const attrs = routeObject(tokens, i);
      while (objectRoutes.at(-1)?.close < i) objectRoutes.pop();
      if (attrs) {
        const route = { attrs, line, index: i, close: tokens[i].close, parent: objectRoutes.at(-1) };
        routes.push(route);
        objectRoutes.push(route);
      }
    }
    if (/^(?:navigate|setView|setTab|setActive\w*|push)$/.test(raw) && next === "(") {
      const target = literal(rawAt(tokens, i + 2));
      if (target) calls.push({ name: raw, target, line, index: i });
    }
  }
  for (const declaration of declarations) {
    if (!declaration.topLevel) continue;
    if (declaration.name === defaultBinding) declaration.defaultExport = true;
    if (declaration.defaultExport || namedExports.has(declaration.name)) declaration.exported = true;
  }
  const declared = new Map();
  for (const declaration of declarations) if (!declared.has(declaration.name)) declared.set(declaration.name, declaration);
  const defaultDeclaration = declarations.find(({ defaultExport }) => defaultExport);
  return { file, source, tokens, imports, declarations, declared, defaultDeclaration, tags, routes, calls, screens: new Map(), bindings: new Map() };
}

const stem = (file) => posix.basename(file).replace(/\.[^.]+$/, "");
const normalizedName = (name) => name.replace(screenName, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
const extensions = ["tsx", "jsx", "ts", "js", "mts", "mjs", "cts", "cjs"];
function resolveImport(modules, file, specifier) {
  const base = specifier.startsWith(".") ? posix.join(posix.dirname(file), specifier)
    : specifier.startsWith("@/") ? "src/" + specifier.slice(2) : null;
  if (base == null) return;
  const bare = base.replace(/\.[cm]?[jt]sx?$/, "");
  return modules.get(base) ?? extensions.map((ext) => modules.get(bare + "." + ext)).find(Boolean) ??
    extensions.map((ext) => modules.get(bare + "/index." + ext)).find(Boolean);
}

function addScreen(graph, module, name, line = 1) {
  if (!module.screens.has(name)) module.screens.set(name, graph.node("screen", name, module.file, line));
  return module.screens.get(name);
}

const attr = (attrs, name) => literal(attrs.get(name)?.[0]?.raw);
function routePath({ attrs, parent }) {
  const own = attr(attrs, "path");
  if (own?.startsWith("/")) return own;
  const base = parent?.path ?? "/";
  if (attrs.has("index")) return base;
  return own == null ? undefined : posix.join(base, own);
}
const jsxControl = (tag, attrs) => ["button", "a", "Link", "NavLink"].includes(tag) ||
  (tag === "input" && ["button", "submit"].includes(attr(attrs, "type")?.toLowerCase()));
const placeholder = (value) => !value || value === "#" || /^javascript:\s*void/i.test(value);

function activeHandler(value, module) {
  if (!value?.length) return false;
  const textOf = (tokens) => module.source.slice(tokens[0].start, tokens.at(-1).end);
  const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "").trim();
  const text = withoutComments(textOf(value));
  if (/^(?:undefined|null|false)$/.test(text) || noOp.test(text)) return false;
  if (value.length !== 1) return true;
  const declaration = module.declarations.find(({ name }) => name === text);
  if (!declaration) return true;
  const { start, end } = declaration;
  const tokens = module.tokens.slice(start, end + 1);
  if (tokens[0].raw === "function") {
    const body = tokens.findIndex(({ raw }) => raw === "{");
    return body < 0 || !noOp.test("() => " + withoutComments(textOf(tokens.slice(body))));
  }
  const equal = tokens.findIndex(({ raw }) => raw === "=");
  return equal < 0 || equal === tokens.length - 1 || !noOp.test(withoutComments(textOf(tokens.slice(equal + 1))));
}

function activeAction(value, module) {
  const path = literal(value?.[0]?.raw);
  return path === undefined ? activeHandler(value, module) : Boolean(path.trim());
}

/** Which top-level declaration mentions which, across files. `null` stands for code outside any declaration. */
function references(modules) {
  const refs = new Map();
  // A screen named after its file, whose declaration could not be read: the whole file stands in for it.
  const stand = new Map();
  const undeclared = (module, name) => {
    if (!module.screens.has(name)) return;
    if (!stand.has(module)) stand.set(module, { name });
    return stand.get(module);
  };
  for (const module of modules.values()) {
    const own = new Map(module.declarations.filter(({ topLevel }) => topLevel).map((decl) => [decl.name, decl]));
    const blocks = [...own.values()].sort((a, b) => a.start - b.start);
    let at = 0;
    let importing = false;
    for (let i = 0; i < module.tokens.length; i++) {
      const { raw, line } = module.tokens[i];
      while (blocks[at]?.end < i) at++;
      const from = blocks[at]?.start <= i ? blocks[at] : null;
      if (!from && raw === "import" && rawAt(module.tokens, i + 1) !== "(") importing = true;
      else if (importing && /^["']/.test(raw)) importing = false;
      if (importing || [".", "?."].includes(rawAt(module.tokens, i - 1))) continue;
      const binding = module.bindings.get(raw);
      const target = binding ? binding.target : own.has(raw) ? module : undefined;
      if (!target) continue;
      const decl = target === module && !binding ? own.get(raw)
        : target.declarations.find((item) => binding.imported === "default" ? item.defaultExport : item.topLevel && item.name === binding.imported)
          ?? undeclared(target, binding.imported === "default" ? stem(target.file) : binding.imported);
      if (!decl || decl === from || (!from && rawAt(module.tokens, i - 1) === "default")) continue;
      // `export { Name }` and `export default Name` publish a component; they do not open it.
      if (!from && ["{", ","].includes(rawAt(module.tokens, i - 1)) && ["}", ",", "as"].includes(rawAt(module.tokens, i + 1)) && !binding) continue;
      if (!refs.has(from ?? module)) refs.set(from ?? module, new Map());
      const list = refs.get(from ?? module);
      if (!list.has(decl)) list.set(decl, { module: target, file: module.file, line });
    }
  }
  return refs;
}

const idKeys = new Set(["id", "key", "path", "value"]);
const titleKeys = new Set(["label", "title", "name"]);
const bodyKeys = new Set(["Body", "body", "Component", "component", "element", "render", "view", "screen", "content"]);

// An entry opens one of the first components its body names. Tables nested in tables share their contents, so
// reading every body to its end would read the innermost one once per level.
const bodyLimit = 64;

/**
 * `{ label: "Usage", Body: UsageDashboard }`: an entry in a menu or tab table names the screen it opens.
 * `canOpen` tells which names could be a screen at all; the others do not count towards the limit.
 */
function namedScreens(module, canOpen) {
  const { tokens } = module;
  const names = [];
  const before = new Uint32Array(tokens.length + 1); // How many of `names` come before each token.
  tokens.forEach(({ raw }, i) => {
    before[i] = names.length;
    if (capitalized.test(raw) && ![".", "?."].includes(rawAt(tokens, i - 1)) && canOpen(raw)) names.push(raw);
  });
  before[tokens.length] = names.length;
  const found = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].raw !== "{" || tokens[i].close == null) continue;
    let title;
    let body;
    let id = false; // Without one it is any object with a title and some content, not a table entry.
    let key = true;
    for (let at = i + 1; at < tokens[i].close; at = (tokens[at].close ?? at) + 1) {
      const { raw } = tokens[at];
      if (raw === ",") { key = true; continue; }
      if (!key) continue;
      key = false;
      const name = literal(raw) ?? raw;
      const next = rawAt(tokens, at + 1);
      if (idKeys.has(name) && next === ":") id = true;
      if (titleKeys.has(name) && next === ":" && [",", "}"].includes(rawAt(tokens, at + 3))) title = literal(rawAt(tokens, at + 2));
      if (!bodyKeys.has(name) || ![":", "("].includes(next)) continue;
      let end = at + 1;
      while (end < tokens[i].close && tokens[end].raw !== ",") end = (tokens[end].close ?? end) + 1;
      body = { start: at + 2, end };
    }
    if (!title?.trim() || !body) continue;
    const from = before[Math.min(body.start, body.end)];
    found.push({ title: title.trim(), id, line: tokens[i].line,
      names: [...new Set(names.slice(from, Math.min(before[body.end], from + bodyLimit)))] });
  }
  return found;
}

/**
 * A tab table is often filled by code that only gets imported, so nothing mentions its screens by name.
 * Follow the imports up from the table to the first screen that loads it.
 */
function linkTables(graph, modules, refs, entries) {
  const importers = new Map();
  for (const module of modules.values()) for (const { specifier } of module.imports) {
    const target = resolveImport(modules, module.file, specifier);
    if (!target) continue;
    if (!importers.has(target)) importers.set(target, new Set());
    importers.get(target).add(module);
  }
  const mentionedBy = new Map();
  for (const [from, list] of refs) for (const [decl] of list) {
    if (!mentionedBy.has(decl)) mentionedBy.set(decl, new Set());
    mentionedBy.get(decl).add(from);
  }
  const home = new Map([...modules.values()].flatMap((module) => module.declarations.map((decl) => [decl, module])));
  function screensLoading(module) {
    const found = new Set();
    const seen = new Set();
    const queue = module.declarations.filter(({ topLevel }) => topLevel);
    for (let step = queue.shift(); step; step = queue.shift()) {
      if (seen.has(step)) continue;
      seen.add(step);
      const screen = home.get(step)?.screens.get(step.name);
      if (screen) found.add(screen);
      else queue.push(...mentionedBy.get(step) ?? []);
    }
    return found;
  }
  const loading = new Map();
  for (const { module, screen, line } of entries) {
    if (!loading.has(module)) {
      let found = new Set();
      const seen = new Set([module]);
      for (let level = [module]; level.length && !found.size;) {
        level = [...new Set(level.flatMap((item) => [...importers.get(item) ?? []]))].filter((item) => !seen.has(item));
        // The entry file may open one table on a page of its own; the app itself is the better answer.
        if (level.some((item) => !entryFile.test(item.file))) level = level.filter((item) => !entryFile.test(item.file));
        for (const item of level) {
          seen.add(item);
          for (const owner of screensLoading(item)) found.add(owner);
        }
      }
      loading.set(module, found);
    }
    for (const owner of loading.get(module)) if (!graph.linked(owner, screen)) graph.edge(owner, screen, "nav", module.file, line, "Tab");
  }
}

/**
 * A screen with no link in may still open through something not followed here: a lazy import, a re-export,
 * a name in a string, or a file whose brackets could not be matched. Those are "couldn't tell", not dead ends.
 */
function markUnsure(graph, modules) {
  const waiting = [];
  for (const module of modules.values()) for (const screen of module.screens.values()) {
    if (graph.unlinked(screen)) waiting.push({ module, screen, name: screen.label, file: stem(module.file) });
  }
  if (!waiting.length) return;
  for (const module of modules.values()) {
    const words = new Set();
    const paths = new Set();
    let unread = false;
    let importing = false;
    module.tokens.forEach(({ raw, close }, i) => {
      if (["(", "{", "["].includes(raw) && close == null) unread = true;
      if (raw === "import" && !["(", "."].includes(rawAt(module.tokens, i + 1))) importing = true;
      if (!importing) for (const word of raw.match(/[\w$]+/g) ?? []) words.add(word);
      if (!importing && /^["'`]/.test(raw)) paths.add(stem(raw.slice(1, -1)));
      if (importing && /^["']/.test(raw)) importing = false;
    });
    for (const { module: own, screen, name, file } of waiting) {
      // Another component with the same name is a mention of itself.
      if (own === module || module.screens.has(name)) continue;
      if (words.has(name) || paths.has(file) || (unread && module.source.includes(name))) graph.unsure(screen);
    }
  }
}

export function scanReact(files, truncated) {
  const graph = adapterGraph("react", truncated);
  const modules = new Map([...files].map(([file, source]) => [file, sourceModule(file, source)]));
  const routeRecords = [];
  const routeTargets = new Map();
  const tableEntries = [];

  for (const module of modules.values()) {
    const name = stem(module.file);
    const app = /^(?:src\/)?App\.[cm]?[jt]sx?$/i.test(module.file);
    const pageFile = screenName.test(name) || /(?:^|\/)(?:pages|screens|views)\//i.test(module.file);
    const topLevel = module.declarations.filter((decl) => decl.topLevel && capitalized.test(decl.name));
    const primary = topLevel.find((decl) => decl.exported && decl.name === name) ??
      topLevel.find((decl) => decl.defaultExport);
    module.primary = primary?.name;
    // When a file exposes its main component alongside a private View, treat the
    // View as part of the exported component instead of giving it its own screen.
    const hasPrivateView = topLevel.some((decl) => !decl.exported && screenName.test(decl.name));
    for (const decl of topLevel) {
      if (crashCatcher.test(decl.name)) continue;
      if ((screenName.test(decl.name) && (decl.exported || !primary || decl === primary)) ||
          (decl === primary && (hasPrivateView || pageName.test(decl.name))) ||
          (pageFile && (decl === primary || decl.name === name)) ||
          (app && decl.name === "App")) addScreen(graph, module, decl.name, decl.line);
    }
    if ((pageFile || app) && !module.screens.size && module.tags.length) addScreen(graph, module, name, module.tags[0].line);
    if (app) for (const node of module.screens.values()) graph.entry(node);
    for (const { specifier, bindings, line } of module.imports) {
      const target = resolveImport(modules, module.file, specifier);
      for (const [local, imported] of bindings) module.bindings.set(local, { target, imported, line });
    }
  }

  function component(module, name, create = false) {
    if (!name) return;
    const binding = module.bindings.get(name);
    const target = binding ? binding.target : module;
    if (!target || crashCatcher.test(name)) return;
    const declared = binding?.imported === "default"
      ? target.defaultDeclaration : target.declared.get(binding?.imported ?? name);
    const resolved = declared?.name ?? (binding?.imported === "default" ? stem(target.file) : binding?.imported ?? name);
    return target.screens.get(resolved) ?? (binding?.imported === "default" && target.screens.size === 1
      ? target.screens.values().next().value : undefined) ??
      (create && (declared || binding) ? addScreen(graph, target, resolved, declared?.line ?? 1) : undefined);
  }

  for (const module of modules.values()) {
    const entry = entryFile.test(module.file);
    if (entry) for (const tag of module.tags) {
      if (!capitalized.test(tag.tag)) continue;
      const screen = component(module, tag.tag, true);
      if (screen) graph.entry(screen);
    }
    for (const route of module.routes) {
      const { attrs, line, index, parent } = route;
      const path = routePath(route);
      route.path = path ?? parent?.path;
      const name = componentValue(attrs.get("element") ?? attrs.get("Component") ?? attrs.get("component") ?? []);
      const screen = component(module, name, true);
      if (!screen && path == null) continue;
      const node = graph.node("screen", screen?.label ?? path ?? "Route", module.file, line,
        { ...(path && { route: path }), meta: { routeDeclaration: true, ...(attrs.has("index") && { index: true }) } }, [module.file, "route", index]);
      route.node = node;
      routeRecords.push(node);
      if (path) {
        if (!routeTargets.has(path)) routeTargets.set(path, []);
        routeTargets.get(path).push(node);
        if (path === "/") graph.entry(node);
      }
      graph.edge(node, screen, "nav", module.file, line, "Route element");
      const owner = parent?.node ?? module.screens.values().next().value;
      graph.edge(owner, node, "nav", module.file, line, "Route");
    }
  }

  for (const module of modules.values()) {
    const canOpen = (name) => !crashCatcher.test(name) && (module.bindings.has(name)
      ? Boolean(module.bindings.get(name).target) : module.screens.has(name) || module.declared.has(name));
    for (const { title, id, names, line } of namedScreens(module, canOpen)) {
      const known = names.map((name) => component(module, name)).find(Boolean);
      const screen = known ?? (id ? names.map((name) => component(module, name, true)).find(Boolean) : undefined);
      if (!screen) continue;
      screen.meta = { title, ...screen.meta };
      graph.entry(screen);
      tableEntries.push({ module, screen, line });
    }
  }

  const components = [...modules.values()].flatMap(({ screens }) => [...screens.values()]);
  const byName = new Map();
  for (const node of components) {
    const name = normalizedName(node.label);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(node);
  }
  function link(from, target, kind, file, line, label) {
    const matches = kind === "state" ? byName.get(normalizedName(target)) : routeTargets.get(target.split(/[?#]/)[0]);
    for (const node of matches ?? []) graph.edge(from, node, kind, file, line, label);
  }

  for (const module of modules.values()) {
    const { file, screens, bindings } = module;
    function ownerAt(index) {
      const owner = enclosingComponent(module, index);
      return (owner && screens.get(owner.name)) ?? screens.get(module.primary) ??
        (screens.size === 1 ? screens.values().next().value : undefined);
    }
    for (const [local, { target, imported, line }] of bindings) {
      if (!target || !systemName.test(target.file.replace(/\.[^.]+$/, "")) && !systemName.test(local)) continue;
      const name = stem(target.file);
      const system = graph.node("system", name, target.file,
        target.declarations.find((decl) => decl.name === imported || (imported === "default" && decl.defaultExport))?.line ?? 1);
      for (const screen of screens.values()) graph.edge(screen, system, "state", file, line, local);
    }
    const controls = [];
    for (const { tag, attrs, line, index, content, form, spread } of module.tags) {
      const owner = ownerAt(index);
      graph.edge(owner, component(module, tag), "nav", file, line, "Render");
      if (!jsxControl(tag, attrs)) continue;
      const label = attr(attrs, "aria-label") || attr(attrs, "title") || content || tag;
      const node = graph.node("control", label, file, line, owner ? { parentId: owner.id } : {}, [file, index]);
      const to = attrs.get("to");
      const destinationValue = tag === "a" ? attrs.get("href") : ["Link", "NavLink"].includes(tag)
        ? (!to?.length || ["null", "undefined"].includes(to[0].raw) ? attrs.get("href") : to)
        : undefined;
      const destination = literal(destinationValue?.[0]?.raw);
      const dynamicDestination = destinationValue?.length && destination === undefined &&
        !["undefined", "null", "false"].includes(destinationValue[0].raw);
      const type = attr(attrs, "type")?.toLowerCase();
      const submits = ["button", "input"].includes(tag) && type === "submit";
      const defaultSubmit = tag === "button" && !["button", "reset", "submit"].includes(type);
      const click = activeHandler(attrs.get("onClick"), module);
      const wiredSubmit = (submits || defaultSubmit) && (activeAction(attrs.get("formAction"), module) ||
        activeHandler(form?.attrs.get("onSubmit"), module) || activeAction(form?.attrs.get("action"), module));
      // A menu trigger can open through CSS hover or focus without a JSX handler.
      const menuTrigger = tag === "button" && ["menu", "true"].includes(attr(attrs, "aria-haspopup"));
      const opensPopover = ["popoverTarget", "popovertarget", "commandfor", "commandFor"].some((key) => attrs.has(key));
      const wired = click || wiredSubmit || (!submits && (spread || menuTrigger || opensPopover ||
        ["onPress", "onSelect", "onDoubleClick", "onPointerDown", "onMouseDown", "onKeyDown"].some((key) => activeHandler(attrs.get(key), module)) ||
        dynamicDestination || !placeholder(destination)));
      // A button that is always off says so itself; it is not a missing connection.
      const alwaysOff = attrs.has("disabled") && !attrs.get("disabled")?.length;
      if (!wired && !alwaysOff) graph.issue(node, "unwired-control");
      if (!placeholder(destination)) link(node, destination, "nav", file, line, tag);
      for (const key of ["onClick", "onPress", "onSelect"]) {
        const handler = attrs.get(key);
        if (handler?.length) controls.push({ node, start: handler[0].start, end: handler.at(-1).end });
      }
    }
    for (const { name, target, line, index } of module.calls) {
      const position = module.tokens[index].start;
      const from = controls.find(({ start, end }) => start <= position && position < end)?.node ?? ownerAt(index);
      link(from, target, name.startsWith("set") ? "state" : "nav", file, line, name);
    }
  }
  // A screen is often opened by a plain component or a lookup table. Follow those to the next screen, and never
  // call a screen a dead end while some other code still mentions it.
  const refs = references(modules);
  const screenOf = (module, decl) => module.screens.get(decl.name);
  for (const [from, list] of refs) {
    for (const [decl, { module }] of list) {
      const screen = screenOf(module, decl);
      if (screen && from !== decl) graph.entry(screen);
    }
  }
  for (const module of modules.values()) {
    for (const decl of module.declarations) {
      const screen = decl.topLevel && screenOf(module, decl);
      if (!screen) continue;
      const seen = new Set([decl]);
      const queue = [...refs.get(decl) ?? []].map(([to, at]) => ({ to, at, first: at }));
      for (let step = queue.shift(); step; step = queue.shift()) {
        const { to, at, first } = step;
        if (seen.has(to)) continue;
        seen.add(to);
        const next = screenOf(at.module, to);
        if (next) {
          if (!graph.linked(screen, next)) graph.edge(screen, next, "nav", first.file, first.line, "Opens");
        } else for (const [after, where] of refs.get(to) ?? []) queue.push({ to: after, at: where, first });
      }
    }
  }
  linkTables(graph, modules, refs, tableEntries);
  markUnsure(graph, modules);
  graph.duplicates(routeRecords.filter(({ meta }) => !meta.index), ({ route }) => route?.replace(/\/+$/, "") || (route ? "/" : undefined));
  graph.duplicates(components, ({ label }) => label.toLowerCase());
  return graph.finish();
}
