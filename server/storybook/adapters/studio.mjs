import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as yieldToIO } from "node:timers/promises";
import Ajv from "ajv";
import { Composer, Lexer, Parser, isAlias, isMap, visit } from "yaml";
import { isDismissalTimestamp } from "../../registry/audit.mjs";
import { listRepoWorktrees } from "../../team-worktrees.mjs";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_PARSED_BYTES = 10 * 1024 * 1024;
// A minimal YAML record takes roughly 48 bytes. Bound directory work even for empty files.
export const MAX_ENTRIES = Math.floor(MAX_TOTAL_BYTES / 48);
const MAX_PATH_BYTES = 512;
// Inventory read-ahead: directory listings in flight, and entries buffered ahead of the walk.
const LIST_IO = 16;
const LIST_BUFFER = 64 * 1024;
// Sample-style Studio files use about 0.32 lexer tokens per source byte.
const MAX_FILE_TOKENS = MAX_FILE_BYTES / 2;
const MAX_TOTAL_TOKENS = MAX_TOTAL_BYTES / 2;
const PARSE_BATCH = 4096;
const MAX_YAML_DEPTH = 32;
const MAX_MAP_KEYS = 2048;
const MAX_KEY_BYTES = 256;
const MAX_ERRORS = 256;
const MAX_ERROR_BYTES = 256 * 1024;
const MAX_GRAPH_ITEMS = 160_000;
const MAX_GRAPH_BYTES = 48 * 1024 * 1024;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const CACHE_BATCH_BYTES = 64 * 1024;
const MAX_SCHEMA_NODES = 256;
const MAX_SCHEMA_LIST = 128;
const PROJECT_SCHEMA_KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "enum", "const",
  "minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "title", "description", "default",
]);
const ENTITY_KINDS = new Map([["fac", "faction"], ["loc", "location"]]);
const ENTITY_LINK_KINDS = new Map([["faction", "faction"], ["home", "location"]]);

const schemaDir = new URL("../studio-schemas/", import.meta.url);
const layouts = [
  [/^studio\.ya?ml$/, "studio"],
  [/^schemas\/entity-types\/[^/]+\.ya?ml$/, "entity-type"],
  [/^narrative\/flags\/[^/]+\.ya?ml$/, "flags"],
  [/^entities\/[^/]+\/[^/]+\.ya?ml$/, "entity"],
  [/^narrative\/quests\/[^/]+\.ya?ml$/, "quest"],
  [/^narrative\/dialogue\/[^/]+\.ya?ml$/, "dialogue"],
  [/^findings\/dismissed\/[a-f0-9]{40}\.ya?ml$/, "dismissal"],
];

const entries = (value) => Object.entries(value ?? {});
const segment = (key) => key.replace(/~/g, "~0").replace(/\//g, "~1");
const located = (record, pointer) => ({ file: record.location.file, pointer });
const inside = (dir, candidate) => {
  const relative = path.relative(dir, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
};

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

class LoadLimit extends Error {}

function errorBuffer(folder) {
  const items = [];
  let bytes = 0;
  let limited = false;
  let reason;
  return {
    items,
    get truncated() { return reason !== undefined; },
    markTruncated(message) { reason ??= message; },
    truncation() {
      return loadError("NAR010", { kind: "studio", id: folder }, { file: folder, pointer: "" },
        "Studio index truncated: " + reason + ". Reference checks skipped; project schema validation may be incomplete.");
    },
    push(error) {
      if (limited) return;
      const next = jsonBytes(error);
      if (items.length === MAX_ERRORS - 3 || bytes + next > MAX_ERROR_BYTES - 4096) {
        limited = true;
        items.push(loadError("NAR010", { kind: "studio", id: folder }, { file: folder, pointer: "" },
          "Studio diagnostic limit reached; additional errors omitted"));
        return;
      }
      bytes += next;
      items.push(error);
    },
  };
}

function loadError(rule, subject, location, message) {
  return { rule, subject, location, message: message.slice(0, 512) };
}

let schemaValidators;
async function validators() {
  const ajv = new Ajv({ strict: true, strictRequired: false, ownProperties: true });
  ajv.addFormat("date-time", isDismissalTimestamp);
  const schemas = await Promise.all(["common", ...layouts.map(([, kind]) => kind)].map(async (kind) => {
    const schema = JSON.parse(await fs.readFile(new URL(kind + ".schema.json", schemaDir), "utf8"));
    ajv.addSchema(schema);
    return [kind, schema.$id];
  }));
  return new Map(schemas.map(([kind, id]) => [kind, ajv.getSchema(id)]));
}

function subjectFor(kind, data, file) {
  const id = data?.id ?? data?.namespace ?? data?.type;
  return { kind, id: typeof id === "string" ? id : file };
}

function schemaErrors(validate, data, subject, location, errors) {
  if (validate(data)) return true;
  for (const error of validate.errors) {
    // Ajv emits a summary after the specific failure in a conditional branch.
    if (error.keyword === "if") continue;
    const key = error.params.missingProperty ?? error.params.additionalProperty ?? error.params.propertyName;
    const pointer = error.instancePath + (key === undefined ? "" : "/" + segment(key));
    errors.push(loadError("NAR010", subject, { ...location, pointer }, error.message));
  }
  return false;
}

function fileError(errors, file, message, kind = "studio") {
  errors.push(loadError("NAR010", { kind, id: file }, { file, pointer: "" }, message));
}

// A listing from the Studio watch: `type` is d(irectory), f(ile), l(ink) or o(ther).
const cachedDirent = ({ name, type }) => ({
  name, isSymbolicLink: () => type === "l", isDirectory: () => type === "d", isFile: () => type === "f",
});

async function inventory(root, folder, errors, dismissalErrors, listed) {
  const files = [];
  const visited = new Map();
  const story = { count: 0, errors };
  const dismissals = { count: 0, errors: dismissalErrors };

  function inspect(name, child, scope) {
    if (++scope.count > MAX_ENTRIES) {
      scope.errors.markTruncated("Studio entry count exceeds " + MAX_ENTRIES);
      return false;
    }
    const file = folder + "/" + name;
    if (Buffer.byteLength(file) > MAX_PATH_BYTES) {
      scope.errors.markTruncated("Studio path exceeds " + MAX_PATH_BYTES + " bytes");
      fileError(scope.errors, file, "Studio path exceeds " + MAX_PATH_BYTES + " bytes");
    } else if (child.isSymbolicLink()) {
      fileError(scope.errors, file, "Symbolic links are not supported in Studio");
    } else if (child.isDirectory()) {
      return true;
    } else {
      files.push({ name, regular: child.isFile() });
    }
    return false;
  }

  function directoryError(name, error, scope) {
    scope.errors.markTruncated("a Studio directory could not be read");
    fileError(scope.errors, name ? folder + "/" + name : folder,
      "Could not read Studio directory (" + (error.code ?? error.message) + ")");
  }

  // Directory listings are read ahead with at most LIST_IO in flight, while the
  // walk below stays depth-first, serial and in listing order. Entry charging,
  // truncation and diagnostics therefore match a plain walk; only I/O overlaps.
  // A listing is queued once its parent's listing is consumed, so read-ahead
  // stays one level ahead of the walk. Buffered entries are capped: at the cap a
  // listing pauses with its directory open, and the walk streams the remainder
  // from that point, charging each entry as it arrives. No entry is read twice.
  // `listed(absoluteDir)` may supply a listing the caller already validated.
  const known = (name) => listed?.(path.join(root, name));
  const ahead = new Map();
  const queue = [];
  let active = 0;
  let buffered = 0;
  let closed = false;
  function pump() {
    while (!closed && active < LIST_IO && queue.length) start(queue.shift());
  }
  function start(task) {
    task.promise ??= (async () => {
      active++;
      const entries = [];
      try {
        const directory = await fs.opendir(path.join(root, task.name));
        const iterator = directory[Symbol.asyncIterator]();
        let rest;
        try {
          for (;;) {
            if (closed || buffered >= LIST_BUFFER) {
              rest = iterator;
              break;
            }
            const { value, done } = await iterator.next();
            if (done) break;
            buffered++;
            entries.push(value);
          }
        } finally {
          if (!rest) await iterator.return?.();
        }
        return { entries, rest };
      } catch (error) {
        return { entries, error };
      } finally {
        active--;
        pump();
      }
    })();
    return task.promise;
  }
  function readAhead(name, children) {
    for (const child of children) {
      if (!child.isDirectory() || child.isSymbolicLink()) continue;
      const relative = name ? name + "/" + child.name : child.name;
      if (visited.get(relative) === false || ahead.has(relative) || known(relative)) continue;
      const task = { name: relative };
      ahead.set(relative, task);
      queue.push(task);
    }
    pump();
  }
  async function listing(name) {
    const cached = known(name);
    if (cached) return { entries: cached.map(cachedDirent) };
    const task = ahead.get(name) ?? { name };
    ahead.delete(name);
    const result = await start(task);
    buffered -= result.entries.length;
    return result;
  }

  async function enter(name, child, scope) {
    const relative = name ? name + "/" + child.name : child.name;
    const previous = visited.get(relative);
    if (previous === true || (previous === undefined && inspect(relative, child, scope))) {
      await scan(relative, scope);
    }
    return scope.count <= MAX_ENTRIES;
  }

  async function scan(name, scope) {
    if (scope.count > MAX_ENTRIES) return;
    try {
      const { entries, rest, error } = await listing(name);
      try {
        readAhead(name, entries);
        let more = true;
        for (const child of entries) {
          if (!(more = await enter(name, child, scope))) break;
        }
        // A listing paused at the buffer cap: stream the rest of the directory.
        if (rest && more) {
          for await (const child of { [Symbol.asyncIterator]: () => rest }) {
            if (!await enter(name, child, scope)) break;
          }
        }
      } finally {
        await rest?.return?.();
      }
      if (error) throw error;
    } catch (error) {
      if (name || error.code !== "ENOENT") directoryError(name, error, scope);
    }
  }

  // Probe known paths before enumerating bulk directories. A visited directory
  // stays eligible for the bulk walk only if we have yet to scan its contents.
  async function prioritize(relative, scope, { scanDirectory = true } = {}) {
    let name = "";
    for (const part of relative.split("/")) {
      name = name ? name + "/" + part : part;
      if (visited.has(name)) {
        if (!visited.get(name)) return;
        continue;
      }
      let child;
      try {
        child = await fs.lstat(path.join(root, name));
      } catch (error) {
        if (error.code !== "ENOENT") directoryError(name, error, scope);
        visited.set(name, false);
        return;
      }
      const isDirectory = inspect(name, child, scope);
      visited.set(name, isDirectory);
      if (!isDirectory) return;
    }
    if (scanDirectory) {
      await scan(relative, scope);
      visited.set(relative, false);
    }
  }

  await prioritize("studio.yaml", story, { scanDirectory: false });
  await prioritize("studio.yml", story, { scanDirectory: false });
  await prioritize("schemas/entity-types", story);
  await prioritize("narrative/flags", story);
  await prioritize("findings/dismissed", dismissals);
  try {
    await scan("", story);
  } finally {
    // Truncation can leave read-ahead queued or in flight; let it close its handles.
    closed = true;
    queue.length = 0;
    await Promise.all([...ahead.values()].map(async (task) => (await task.promise)?.rest?.return?.()));
  }
  return files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function studioConfigMissing(root) {
  for (const name of ["studio.yaml", "studio.yml"]) {
    try {
      await fs.lstat(path.join(root, name));
      return false;
    } catch (error) {
      if (error.code !== "ENOENT") return false;
    }
  }
  return true;
}

async function readYaml(file, budget) {
  const info = await fs.lstat(file);
  if (!info.isFile()) throw new Error("expected a regular YAML file");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("expected a regular YAML file");
    if (stat.size > MAX_FILE_BYTES) throw new LoadLimit("YAML file exceeds " + MAX_FILE_BYTES + " bytes");
    if (budget.input + stat.size > MAX_TOTAL_BYTES) {
      throw new LoadLimit("Studio YAML total exceeds " + MAX_TOTAL_BYTES + " bytes");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    budget.input += stat.size;
    if (offset > stat.size) throw new LoadLimit("YAML file grew during read");
    return bytes.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

async function parseYaml(source, budget) {
  const parser = new Parser();
  const composer = new Composer({ stringKeys: true, uniqueKeys: false, merge: false });
  let doc;
  function accept(next) {
    if (doc) throw new Error("Expected one YAML document");
    doc = next;
  }

  let count = 0;
  for (const token of new Lexer().lex(source)) {
    if (budget.tokens >= MAX_TOTAL_TOKENS) throw new LoadLimit("Studio YAML token budget exceeded");
    budget.tokens++;
    if (++count > MAX_FILE_TOKENS) throw new LoadLimit("YAML file token limit exceeded");
    for (const cst of parser.next(token)) {
      for (const next of composer.next(cst)) accept(next);
    }
    if (parser.stack.length > MAX_YAML_DEPTH) throw new LoadLimit("YAML nesting limit exceeded");
    if (count % PARSE_BATCH === 0) await yieldToIO();
  }
  for (const cst of parser.end()) {
    for (const next of composer.next(cst)) accept(next);
  }
  for (const next of composer.end(true, source.length)) accept(next);
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) throw new Error("YAML aliases are not supported in Studio");
      if (!isMap(node)) return;
      if (node.items.length > MAX_MAP_KEYS) throw new LoadLimit("YAML mapping key limit exceeded");
      const keys = new Set();
      for (const { key } of node.items) {
        const name = key?.value ?? "";
        if (Buffer.byteLength(name) > MAX_KEY_BYTES) throw new LoadLimit("YAML key byte limit exceeded");
        if (keys.has(name)) throw new Error("Duplicate YAML key " + JSON.stringify(name));
        keys.add(name);
      }
    },
  });
  return doc.toJS({ maxAliasCount: 0 });
}

// Inspect schema positions before passing any project input to Ajv's meta-validator or compiler.
function projectSchemaIssue(schema) {
  const stack = [[schema, "/schema"]];
  let checked = 0;
  while (stack.length) {
    const [value, pointer] = stack.pop();
    if (++checked > MAX_SCHEMA_NODES) {
      return { pointer: "/schema", message: "Project schema exceeds " + MAX_SCHEMA_NODES + " schema nodes" };
    }
    if (Array.isArray(value)) return { pointer, message: "Project schemas require a single schema at this position" };
    if (!value || typeof value !== "object") continue;
    for (const [key, child] of entries(value)) {
      const next = pointer + "/" + segment(key);
      if (!PROJECT_SCHEMA_KEYWORDS.has(key)) {
        return { pointer: next, message: "Project schema keyword " + key + " is not supported" };
      }
      if (key === "properties" && child && typeof child === "object" && !Array.isArray(child)) {
        // Property names are authored field names. Only their values are schemas.
        for (const [name, property] of entries(child)) stack.push([property, next + "/" + segment(name)]);
      } else if (key === "items" || key === "additionalProperties") {
        stack.push([child, next]);
      } else if (key === "type" || key === "enum" || key === "required") {
        if (Array.isArray(child) && (child.length > MAX_SCHEMA_LIST || child.some(isComposite))) {
          return { pointer: next, message: "Project schema " + key + " must use at most " + MAX_SCHEMA_LIST + " scalar values" };
        }
      } else if (key === "const" && isComposite(child)) {
        return { pointer: next, message: "Project schema const must be a scalar value" };
      }
    }
  }
  return null;
}

function isComposite(value) {
  return value !== null && typeof value === "object";
}

async function readRecords(root, folder, files, errors, dismissalErrors) {
  const kinds = await (schemaValidators ??= validators());
  const typeAjv = new Ajv({ strict: false, ownProperties: true, addUsedSchema: false, loopEnum: 32, loopRequired: 32 });
  const types = new Map();
  const records = [];
  const story = { input: 0, parsed: 0, tokens: 0 };
  const dismissals = { input: 0, parsed: 0, tokens: 0 };
  // Config, types and flag declarations get the budget before bulk narrative records.
  const scheduled = files.map((file) => ({ ...file, priority: layouts.findIndex(([pattern]) => pattern.test(file.name)) }))
    .filter(({ priority }) => priority !== -1).sort((a, b) => a.priority - b.priority);
  for (const { name, regular, priority } of scheduled) {
    const kind = layouts[priority][1];
    const budget = kind === "dismissal" ? dismissals : story;
    const recordErrors = kind === "dismissal" ? dismissalErrors : errors;
    const file = folder + "/" + name;
    const location = { file, pointer: "" };
    let data;
    try {
      if (!regular) throw new Error("expected a regular YAML file");
      const parsed = await parseYaml(await readYaml(path.join(root, name), budget), budget);
      const bytes = jsonBytes(parsed);
      if (budget.parsed + bytes > MAX_PARSED_BYTES) {
        throw new LoadLimit("Parsed Studio YAML total exceeds " + MAX_PARSED_BYTES + " bytes");
      }
      budget.parsed += bytes;
      data = parsed;
    } catch (error) {
      if (error instanceof LoadLimit || error.code) {
        recordErrors.markTruncated(error.code ? "could not read " + file + " (" + error.code + ")" : error.message);
      }
      errors.push(loadError("NAR010", subjectFor(kind, null, file), location,
        error.code ? "could not read YAML (" + error.code + ")" : error.message));
      continue;
    }
    const subject = subjectFor(kind, data, file);
    const issue = kind === "entity-type" ? projectSchemaIssue(data?.schema) : null;
    if (issue) {
      errors.push(loadError("NAR010", subject, { file, pointer: issue.pointer }, issue.message));
    }
    let valid = !issue && schemaErrors(kinds.get(kind), data, subject, location, errors);
    if (valid && kind === "entity-type") {
      try {
        const validate = typeAjv.compile(data.schema);
        if (!types.has(data.type)) types.set(data.type, validate);
      } catch (error) {
        valid = false;
        errors.push(loadError("NAR010", subject, { file, pointer: "/schema" }, error.message));
      }
    }
    records.push({ ...subject, location, data, valid });
  }
  for (const record of records) {
    if (!record.valid || record.kind !== "entity") continue;
    const { id, type, deleted } = record.data;
    if (!id.startsWith(type + ".")) {
      record.valid = false;
      errors.push(loadError("NAR010", { kind: "entity", id }, located(record, "/id"),
        "Entity ID prefix must match its type " + JSON.stringify(type)));
    }
    if (!record.valid || deleted) continue;
    const validate = types.get(record.data.type);
    if (validate) record.valid = schemaErrors(validate, record.data,
      { kind: record.kind, id: record.id }, record.location, errors);
  }
  return records;
}

async function makeGraph(records, errors) {
  const symbols = new Map();
  const flags = new Map();
  const bareFlags = new Map();
  const edges = [];
  const declarations = [];
  let bytes = 0;

  function account(entry, lookupKey = "") {
    bytes += jsonBytes(entry) + jsonBytes(lookupKey) + 16;
    if (edges.length + declarations.length >= MAX_GRAPH_ITEMS || bytes > MAX_GRAPH_BYTES) {
      throw new LoadLimit("Studio graph limit exceeded");
    }
  }

  function declare(record, kind, id, data, pointer = "", parent = null, deleted = data.deleted === true) {
    const metadata = { kind, recordKind: record.kind, id, location: located(record, pointer), parent, deleted };
    account(metadata, id);
    const declaration = { ...metadata, data };
    declarations.push(declaration);
    return declaration;
  }

  const invalidSymbols = new Map();
  const invalidFlags = new Set();
  let batch = 0;
  for (const record of records) {
    if (++batch % 128 === 0) await yieldToIO();
    const { kind, id, data } = record;
    if (!record.valid) {
      if (kind === "flags" && typeof data?.namespace === "string" &&
          isComposite(data.flags) && !Array.isArray(data.flags)) {
        for (const key of Object.keys(data.flags ?? {})) {
          if (++batch % 128 === 0) await yieldToIO();
          // A qualified reference cannot name a flag with a dot in its key.
          if (key.includes(".")) continue;
          invalidFlags.add(data.namespace + "." + key);
          invalidFlags.add(key);
        }
      } else if (typeof data?.id === "string" && ["entity", "quest", "dialogue"].includes(kind)) {
        const ids = invalidSymbols.get(kind) ?? new Set();
        ids.add(id);
        invalidSymbols.set(kind, ids);
      }
      continue;
    }
    if (kind === "flags") {
      for (const [key, flag] of entries(data.flags)) {
        if (++batch % 128 === 0) await yieldToIO();
        const flagId = data.namespace + "." + key;
        const declaration = declare(record, "flag", flagId, flag, "/flags/" + segment(key));
        if (flags.has(flagId)) continue;
        flags.set(flagId, declaration);
        const matches = bareFlags.get(key) ?? [];
        matches.push(flagId);
        bareFlags.set(key, matches);
      }
    }
    if (!["entity", "quest", "dialogue"].includes(kind)) continue;
    const declaration = declare(record, kind === "entity" ? (ENTITY_KINDS.get(data.type) ?? data.type) : kind, id, data);
    const first = !symbols.has(id);
    if (first) symbols.set(id, declaration);
    if (kind !== "dialogue") continue;
    for (const [key, node] of entries(data.nodes)) {
      if (++batch % 128 === 0) await yieldToIO();
      const nodeId = id + "#" + key;
      const child = declare(record, "dialogue-node", nodeId, node,
        "/nodes/" + segment(key), id, declaration.deleted);
      if (first) symbols.set(nodeId, child);
    }
  }

  function edgeFor(source, relation, target, ref, pointer, value, message) {
    const subject = { kind: source.kind, id: source.id };
    const location = located(source, source.location.pointer + pointer);
    const status = target?.deleted ? "deleted" : target ? "resolved" : "unresolved";
    const edge = { source: subject, relation, ref, target: target ? { kind: target.kind, id: target.id } : null,
      status, location, ...(value === undefined ? {} : { value }) };
    if (status === "unresolved") {
      edge.message = message ?? (relation.startsWith("flag-") && (bareFlags.get(ref)?.length ?? 0) > 1
        ? "Ambiguous flag reference " + JSON.stringify(ref)
        : "Unknown reference " + JSON.stringify(ref));
    }
    return edge;
  }

  function link(source, relation, ref, pointer, expected, tree) {
    if (ref === undefined) return;
    const id = tree && !ref.includes("#") ? tree + "#" + ref : ref;
    let target = symbols.get(id);
    if (expected === "dialogue-node" && !target) {
      const parent = symbols.get(id.split("#")[0]);
      if (parent?.recordKind === "dialogue" && parent.deleted) target = { kind: expected, recordKind: "dialogue", id, deleted: true };
    }
    if (expected === "entity" && target?.recordKind !== "entity") target = null;
    if (expected && expected !== "entity" && (target?.kind !== expected || target?.recordKind === "entity")) target = null;
    const entityKind = expected === "entity" ? ENTITY_LINK_KINDS.get(relation) : null;
    if (entityKind && target && target.kind !== entityKind) {
      return edgeFor(source, relation, null, ref, pointer, undefined,
        "Expected a " + entityKind + " reference, found " + JSON.stringify(target.kind));
    }
    const invalid = expected === "dialogue-node"
      ? !symbols.has(id.split("#")[0]) && invalidSymbols.get("dialogue")?.has(id.split("#")[0])
      : invalidSymbols.get(expected)?.has(id);
    return edgeFor(source, relation, target, ref, pointer, undefined,
      invalid ? "Reference target is invalid " + JSON.stringify(ref) : undefined);
  }

  function* flagLinks(source, relation, values, pointer) {
    for (const [ref, value] of entries(values)) {
      const matches = bareFlags.get(ref) ?? [];
      const id = ref.includes(".") ? ref : matches.length === 1 ? matches[0] : null;
      const invalid = matches.length < 2 && invalidFlags.has(ref);
      yield edgeFor(source, relation, flags.get(id), ref, pointer + "/" + segment(ref), value,
        invalid ? "Reference target is invalid " + JSON.stringify(ref) : undefined);
    }
  }

  function* conditions(source, requires, pointer) {
    for (const [i, ref] of (requires?.quests ?? []).entries()) {
      yield link(source, "requires-quest", ref, pointer + "/quests/" + i, "quest");
    }
    yield* flagLinks(source, "flag-read", requires?.flags, pointer + "/flags");
  }

  function* linksFor(source) {
    const { recordKind, id, data, parent, deleted } = source;
    if (deleted) return;
    if (recordKind === "quest") {
      for (const key of ["giver", "area", "faction"]) yield link(source, key, data[key], "/" + key, "entity");
      yield link(source, "trigger", data.trigger, "/trigger", "dialogue-node");
      yield* conditions(source, data.requires, "/requires");
      for (const [i, step] of data.steps.entries()) {
        const pointer = "/steps/" + i;
        yield link(source, "location", step.location, pointer + "/location", "entity");
        yield link(source, "dialogue", step.dialogue, pointer + "/dialogue", "dialogue");
        yield* conditions(source, step.completeWhen, pointer + "/completeWhen");
      }
      for (const [i, outcome] of data.outcomes.entries()) {
        const pointer = "/outcomes/" + i;
        yield* conditions(source, outcome.requires, pointer + "/requires");
        yield* flagLinks(source, "flag-set", outcome.sets, pointer + "/sets");
        for (const [j, ref] of (outcome.unlocks ?? []).entries()) {
          yield link(source, "unlocks", ref, pointer + "/unlocks/" + j, "quest");
        }
      }
    } else if (recordKind === "dialogue" && parent === null) {
      yield link(source, "speaker", data.speaker, "/speaker", "entity");
      yield link(source, "start", data.start, "/start", "dialogue-node", id);
    } else if (recordKind === "dialogue") {
      yield link(source, "speaker", data.speaker, "/speaker", "entity");
      yield link(source, "goto", data.goto, "/goto", "dialogue-node", parent);
      yield link(source, "starts-quest", data.startsQuest, "/startsQuest", "quest");
      yield* flagLinks(source, "flag-set", data.sets, "/sets");
      for (const [i, choice] of (data.choices ?? []).entries()) {
        const pointer = "/choices/" + i;
        yield link(source, "choice", choice.to, pointer + "/to", "dialogue-node", parent);
        yield* conditions(source, choice.requires, pointer + "/requires");
        yield* flagLinks(source, "flag-set", choice.sets, pointer + "/sets");
      }
    } else {
      for (const key of ["faction", "home"]) yield link(source, key, data[key], "/" + key, "entity");
    }
  }

  for (const source of symbols.values()) {
    if (++batch % 128 === 0) await yieldToIO();
    for (const edge of linksFor(source)) {
      if (!edge) continue;
      account(edge);
      edges.push(edge);
      if (++batch % 128 === 0) await yieldToIO();
    }
  }

  for (const edge of edges) {
    if (edge.status !== "unresolved") continue;
    if (++batch % 128 === 0) await yieldToIO();
    errors.push(loadError("NAR004", edge.source, edge.location, edge.message));
    delete edge.message;
  }
  return { declarations, symbols: Object.fromEntries(symbols), flags: Object.fromEntries(flags), edges };
}

async function canonical(candidate) {
  try {
    return await fs.realpath(candidate);
  } catch (error) {
    if (error.code !== "ENOENT" || path.dirname(candidate) === candidate) throw error;
    return path.join(await canonical(path.dirname(candidate)), path.basename(candidate));
  }
}

function cacheData(index) {
  const recordNumbers = new Map(index.records.map((record, number) => [record.location.file, number]));
  const declarationNumbers = new Map(index.declarations.map((declaration, number) => [declaration, number]));
  const references = (lookup) => Object.fromEntries(entries(lookup)
    .map(([id, declaration]) => [id, declarationNumbers.get(declaration)]));
  return {
    ...index,
    declarations: index.declarations.map(({ data, ...declaration }) => ({
      ...declaration, record: recordNumbers.get(declaration.location.file),
    })),
    symbols: references(index.symbols),
    flags: references(index.flags),
  };
}

function* cacheChunks(data) {
  yield "{";
  let fieldSeparator = "";
  for (const [key, value] of entries(data)) {
    yield fieldSeparator + JSON.stringify(key) + ":";
    fieldSeparator = ",";
    if (Array.isArray(value)) {
      yield "[";
      for (let i = 0; i < value.length; i++) yield (i ? "," : "") + JSON.stringify(value[i]);
      yield "]";
    } else if (value && typeof value === "object") {
      yield "{";
      let separator = "";
      for (const [name, item] of entries(value)) {
        yield separator + JSON.stringify(name) + ":" + JSON.stringify(item);
        separator = ",";
      }
      yield "}";
    } else {
      yield JSON.stringify(value);
    }
  }
  yield "}\n";
}

async function writeCache(index, home, studioRoot) {
  const directory = path.resolve(home, "cache", index.squad);
  if (inside(studioRoot, directory) || inside(studioRoot, await canonical(directory))) {
    throw new Error("Storybook cache must be outside studio");
  }
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, ".story-index-" + randomUUID() + ".tmp");
  let oversized = false;
  try {
    const handle = await fs.open(temporary, "wx");
    try {
      let total = 0;
      let bytes = 0;
      let batch = "";
      for (const chunk of cacheChunks(cacheData(index))) {
        const size = Buffer.byteLength(chunk);
        total += size;
        if (total > MAX_CACHE_BYTES) {
          oversized = true;
          break;
        }
        batch += chunk;
        bytes += size;
        if (bytes >= CACHE_BATCH_BYTES) {
          await handle.writeFile(batch);
          batch = "";
          bytes = 0;
        }
      }
      if (!oversized && batch) await handle.writeFile(batch);
    } finally {
      await handle.close();
    }
    if (oversized) {
      const { schemaVersion, squad, folder } = index;
      const error = loadError("NAR010", { kind: "studio", id: folder }, { file: folder, pointer: "" },
        "Studio cache byte limit exceeded; the index was not cached");
      index.errors = [...index.errors.slice(0, MAX_ERRORS - 1), error];
      await fs.writeFile(temporary, JSON.stringify({
        schemaVersion, squad, folder, truncated: true, files: [], records: [],
        declarations: [], symbols: {}, flags: {}, edges: [], errors: [error],
      }) + "\n");
    }
    await fs.rename(temporary, path.join(directory, "story-index.json"));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/**
 * Rebuild from live files every time. The on-disk index is a derived snapshot.
 * Records retain invalid parsed documents. Declarations retain duplicates, while
 * symbols and flags resolve to the first valid declaration in file order.
 * Edges preserve the source pointer and authored target even if resolution fails.
 * `listed(absoluteDir)`, when given, returns `[{ name, type }]` for a directory the
 * caller has already listed and validated (the Studio watch), or undefined to read it.
 */
export async function loadStudioIndex({ repo, squad, studioDir = "studio", localWorktree = false, mainResolved = false, listed,
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad") }) {
  if (typeof squad !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(squad)) throw new Error("Invalid Storybook Squad ID");
  // `mainResolved`: the caller already holds the main checkout path, so no git runs here.
  const direct = localWorktree || mainResolved;
  const [main] = direct ? [] : listRepoWorktrees(repo);
  if (!direct && (!main || main.bare)) throw new Error("Storybook Studio requires a main checkout");
  const checkout = await fs.realpath(direct ? repo : main.path);
  if (typeof studioDir !== "string" || path.win32.isAbsolute(studioDir) ||
      /^[a-z]:/i.test(studioDir) || studioDir.split(/[\\/]/).includes("..")) {
    throw new Error("Studio folder must be inside the main checkout");
  }
  const root = path.resolve(checkout, studioDir);
  if (root === checkout || !inside(checkout, root)) throw new Error("Studio folder must be inside the main checkout");
  const folder = path.relative(checkout, root).split(path.sep).join("/");
  if (Buffer.byteLength(folder) > MAX_PATH_BYTES) throw new Error("Studio folder path exceeds " + MAX_PATH_BYTES + " bytes");
  const errors = errorBuffer(folder);
  let directory = checkout;
  for (const part of folder.split("/")) {
    directory = path.join(directory, part);
    try {
      const info = await fs.lstat(directory);
      if (info.isSymbolicLink()) {
        fileError(errors, folder, "Symbolic links are not supported in the Studio folder path");
        break;
      }
      if (!info.isDirectory()) {
        fileError(errors, folder, "Could not read Studio directory (ENOTDIR)");
        break;
      }
    } catch (error) {
      if (error.code !== "ENOENT") fileError(errors, folder, "Could not read Studio directory (" + error.code + ")");
      break;
    }
  }
  const rootBlocked = errors.items.length > 0;
  let dismissalLimit;
  const dismissalErrors = {
    push: errors.push,
    markTruncated(message) { dismissalLimit ??= message; },
  };
  const files = rootBlocked ? [] : await inventory(root, folder, errors, dismissalErrors, listed);
  if (!rootBlocked && !files.some(({ name }) => /^studio\.ya?ml$/.test(name)) && await studioConfigMissing(root)) {
    const file = folder + "/studio.yaml";
    errors.push(loadError("NAR010", { kind: "studio", id: file }, { file, pointer: "" }, "Missing studio.yaml"));
  }
  const records = await readRecords(root, folder, files, errors, dismissalErrors);
  let graph = { declarations: [], symbols: {}, flags: {}, edges: [] };
  if (!errors.truncated) {
    try {
      graph = await makeGraph(records, errors);
    } catch (error) {
      if (!(error instanceof LoadLimit)) throw error;
      errors.markTruncated(error.message);
    }
  }
  const diagnostics = errors.truncated ? [errors.truncation(), ...errors.items] : [...errors.items];
  if (dismissalLimit) {
    diagnostics.push(loadError("NAR010", { kind: "studio", id: folder },
      { file: folder + "/findings/dismissed", pointer: "" },
      "Studio dismissals incomplete: " + dismissalLimit));
  }
  const index = { schemaVersion: 2, squad, folder, truncated: errors.truncated, files: files.filter(({ regular }) => regular)
    .map(({ name }) => folder + "/" + name), records, ...graph, errors: diagnostics };
  if (!localWorktree) await writeCache(index, home, root);
  return index;
}

export const studioAdapter = { id: "studio", defaultRepoPath: null, readModel: "working-tree", load: loadStudioIndex };
