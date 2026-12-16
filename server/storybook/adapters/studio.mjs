import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import { Composer, Lexer, Parser, isAlias, isMap, visit } from "yaml";
import { listRepoWorktrees } from "../../team-worktrees.mjs";

const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 2048;
const MAX_PATH_BYTES = 512;
const MAX_FILE_TOKENS = 16_384;
const MAX_TOTAL_TOKENS = 160_000;
const MAX_YAML_DEPTH = 32;
const MAX_MAP_KEYS = 2048;
const MAX_KEY_BYTES = 256;
const MAX_ERRORS = 256;
const MAX_ERROR_BYTES = 256 * 1024;
const MAX_GRAPH_ITEMS = 12_000;
const MAX_GRAPH_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_SCHEMA_NODES = 128;
const MAX_SCHEMA_LIST = 32;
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
  [/^entities\/[^/]+\/[^/]+\.ya?ml$/, "entity"],
  [/^narrative\/quests\/[^/]+\.ya?ml$/, "quest"],
  [/^narrative\/dialogue\/[^/]+\.ya?ml$/, "dialogue"],
  [/^narrative\/flags\/[^/]+\.ya?ml$/, "flags"],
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

function errorBuffer(folder) {
  const items = [];
  let bytes = 0;
  let limited = false;
  return {
    items,
    push(error) {
      if (limited) return;
      const next = jsonBytes(error);
      if (items.length === MAX_ERRORS - 1 || bytes + next > MAX_ERROR_BYTES - 4096) {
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

async function inventory(root, folder, errors) {
  const files = [];
  let count = 0;
  let limited = false;
  async function scan(prefix) {
    try {
      const directory = await fs.opendir(path.join(root, prefix));
      for await (const child of directory) {
        if (++count > MAX_ENTRIES) {
          if (!limited) fileError(errors, folder, "Studio entry count exceeds " + MAX_ENTRIES);
          limited = true;
          break;
        }
        const name = prefix + child.name;
        if (Buffer.byteLength(folder + "/" + name) > MAX_PATH_BYTES) {
          fileError(errors, folder, "Studio path exceeds " + MAX_PATH_BYTES + " bytes");
        } else if (child.isSymbolicLink()) {
          fileError(errors, folder + "/" + name, "Symbolic links are not supported in Studio");
        } else if (child.isDirectory()) {
          await scan(name + "/");
          if (limited) break;
        } else {
          files.push({ name, regular: child.isFile() });
        }
      }
    } catch (error) {
      if (!prefix && error.code === "ENOENT") return;
      fileError(errors, folder + (prefix ? "/" + prefix.slice(0, -1) : ""),
        "Could not read Studio directory (" + (error.code ?? error.message) + ")");
    }
  }
  await scan("");
  return files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function readYaml(file, budget) {
  const info = await fs.lstat(file);
  if (!info.isFile()) throw new Error("expected a regular YAML file");
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("expected a regular YAML file");
    if (stat.size > MAX_FILE_BYTES) throw new Error("YAML file exceeds " + MAX_FILE_BYTES + " bytes");
    if (budget.input + stat.size > MAX_TOTAL_BYTES) {
      throw new Error("Studio YAML total exceeds " + MAX_TOTAL_BYTES + " bytes");
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    budget.input += stat.size;
    if (offset > stat.size) throw new Error("YAML file grew during read");
    return bytes.toString("utf8", 0, offset);
  } finally {
    await handle.close();
  }
}

function* yamlTokens(source, budget) {
  const parser = new Parser();
  let count = 0;
  for (const token of new Lexer().lex(source)) {
    if (budget.tokens >= MAX_TOTAL_TOKENS) throw new Error("Studio YAML token budget exceeded");
    budget.tokens++;
    if (++count > MAX_FILE_TOKENS) throw new Error("YAML file token limit exceeded");
    yield* parser.next(token);
    if (parser.stack.length > MAX_YAML_DEPTH) throw new Error("YAML nesting limit exceeded");
  }
  yield* parser.end();
}

function parseYaml(source, budget) {
  const composer = new Composer({ stringKeys: true, uniqueKeys: false, merge: false });
  let doc;
  for (const next of composer.compose(yamlTokens(source, budget), true, source.length)) {
    if (doc) throw new Error("Expected one YAML document");
    doc = next;
  }
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  visit(doc, {
    Node(_key, node) {
      if (isAlias(node)) throw new Error("YAML aliases are not supported in Studio");
      if (!isMap(node)) return;
      if (node.items.length > MAX_MAP_KEYS) throw new Error("YAML mapping key limit exceeded");
      const keys = new Set();
      for (const { key } of node.items) {
        const name = key?.value ?? "";
        if (Buffer.byteLength(name) > MAX_KEY_BYTES) throw new Error("YAML key byte limit exceeded");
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

async function readRecords(root, folder, files, errors) {
  const kinds = await (schemaValidators ??= validators());
  const typeAjv = new Ajv({ strict: false, ownProperties: true, addUsedSchema: false });
  const types = new Map();
  const records = [];
  const budget = { input: 0, parsed: 0, tokens: 0 };
  for (const { name, regular } of files) {
    const layout = layouts.find(([pattern]) => pattern.test(name));
    if (!layout) continue;
    const kind = layout[1];
    const file = folder + "/" + name;
    const location = { file, pointer: "" };
    let data;
    try {
      if (!regular) throw new Error("expected a regular YAML file");
      const parsed = parseYaml(await readYaml(path.join(root, name), budget), budget);
      const bytes = jsonBytes(parsed);
      if (budget.parsed + bytes > MAX_TOTAL_BYTES) {
        throw new Error("Parsed Studio YAML total exceeds " + MAX_TOTAL_BYTES + " bytes");
      }
      budget.parsed += bytes;
      data = parsed;
    } catch (error) {
      errors.push(loadError("NAR010", subjectFor(kind, null, file), location,
        error.code ? "could not read YAML (" + error.code + ")" : error.message));
      continue;
    }
    const subject = subjectFor(kind, data, file);
    const issue = kind === "entity-type" ? projectSchemaIssue(data?.schema) : null;
    if (issue) errors.push(loadError("NAR010", subject, { file, pointer: issue.pointer }, issue.message));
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

class GraphLimitError extends Error {}

function makeGraph(records, errors) {
  const symbols = new Map();
  const flags = new Map();
  const bareFlags = new Map();
  const edges = [];
  const declarations = [];
  let bytes = 0;

  function account(entry, lookupKey = "") {
    bytes += jsonBytes(entry) + jsonBytes(lookupKey) + 16;
    if (edges.length + declarations.length >= MAX_GRAPH_ITEMS || bytes > MAX_GRAPH_BYTES) {
      throw new GraphLimitError("Studio graph limit exceeded");
    }
  }

  function declare(record, kind, id, data, pointer = "", parent = null, deleted = data.deleted === true) {
    const metadata = { kind, recordKind: record.kind, id, location: located(record, pointer), parent, deleted };
    account(metadata, id);
    const declaration = { ...metadata, data };
    declarations.push(declaration);
    return declaration;
  }

  for (const record of records) {
    if (!record.valid) continue;
    const { kind, id, data } = record;
    if (kind === "flags") {
      for (const [key, flag] of entries(data.flags)) {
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
      const nodeId = id + "#" + key;
      const child = declare(record, "dialogue-node", nodeId, node,
        "/nodes/" + segment(key), id, declaration.deleted);
      if (first) symbols.set(nodeId, child);
    }
  }

  function add(source, relation, target, ref, pointer, value, message) {
    const subject = { kind: source.kind, id: source.id };
    const location = located(source, source.location.pointer + pointer);
    const status = target?.deleted ? "deleted" : target ? "resolved" : "unresolved";
    const edge = { source: subject, relation, ref, target: target ? { kind: target.kind, id: target.id } : null,
      status, location, ...(value === undefined ? {} : { value }) };
    account(edge);
    edges.push(edge);
    if (status === "unresolved") errors.push(loadError("NAR004", subject, location,
      message ?? (relation.startsWith("flag-") && (bareFlags.get(ref)?.length ?? 0) > 1
        ? "Ambiguous flag reference " + JSON.stringify(ref)
        : "Unknown reference " + JSON.stringify(ref))));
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
      add(source, relation, null, ref, pointer, undefined,
        "Expected a " + entityKind + " reference, found " + JSON.stringify(target.kind));
      return;
    }
    add(source, relation, target, ref, pointer);
  }

  function flagLinks(source, relation, values, pointer) {
    for (const [ref, value] of entries(values)) {
      const matches = bareFlags.get(ref) ?? [];
      const id = ref.includes(".") ? ref : matches.length === 1 ? matches[0] : null;
      add(source, relation, flags.get(id), ref, pointer + "/" + segment(ref), value);
    }
  }

  function conditions(source, requires, pointer) {
    requires?.quests?.forEach((ref, i) => link(source, "requires-quest", ref, pointer + "/quests/" + i, "quest"));
    flagLinks(source, "flag-read", requires?.flags, pointer + "/flags");
  }

  for (const source of symbols.values()) {
    const { recordKind, id, data, parent, deleted } = source;
    if (deleted) continue;
    if (recordKind === "quest") {
      for (const key of ["giver", "area", "faction"]) link(source, key, data[key], "/" + key, "entity");
      link(source, "trigger", data.trigger, "/trigger", "dialogue-node");
      conditions(source, data.requires, "/requires");
      data.steps.forEach((step, i) => {
        const pointer = "/steps/" + i;
        link(source, "location", step.location, pointer + "/location", "entity");
        link(source, "dialogue", step.dialogue, pointer + "/dialogue", "dialogue");
        conditions(source, step.completeWhen, pointer + "/completeWhen");
      });
      data.outcomes.forEach((outcome, i) => {
        const pointer = "/outcomes/" + i;
        conditions(source, outcome.requires, pointer + "/requires");
        flagLinks(source, "flag-set", outcome.sets, pointer + "/sets");
        outcome.unlocks?.forEach((ref, j) => link(source, "unlocks", ref, pointer + "/unlocks/" + j, "quest"));
      });
    } else if (recordKind === "dialogue" && parent === null) {
      link(source, "speaker", data.speaker, "/speaker", "entity");
      link(source, "start", data.start, "/start", "dialogue-node", id);
    } else if (recordKind === "dialogue") {
      link(source, "speaker", data.speaker, "/speaker", "entity");
      link(source, "goto", data.goto, "/goto", "dialogue-node", parent);
      link(source, "starts-quest", data.startsQuest, "/startsQuest", "quest");
      flagLinks(source, "flag-set", data.sets, "/sets");
      data.choices?.forEach((choice, i) => {
        const pointer = "/choices/" + i;
        link(source, "choice", choice.to, pointer + "/to", "dialogue-node", parent);
        conditions(source, choice.requires, pointer + "/requires");
        flagLinks(source, "flag-set", choice.sets, pointer + "/sets");
      });
    } else {
      for (const key of ["faction", "home"]) link(source, key, data[key], "/" + key, "entity");
    }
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

async function writeCache(index, home, studioRoot) {
  const directory = path.resolve(home, "cache", index.squad);
  if (inside(studioRoot, directory) || inside(studioRoot, await canonical(directory))) {
    throw new Error("Storybook cache must be outside studio");
  }
  const payload = JSON.stringify(cacheData(index)) + "\n";
  if (Buffer.byteLength(payload) > MAX_CACHE_BYTES) return false;
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, ".story-index-" + randomUUID() + ".tmp");
  try {
    await fs.writeFile(temporary, payload, { flag: "wx" });
    await fs.rename(temporary, path.join(directory, "story-index.json"));
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return true;
}

/**
 * Rebuild from live files every time. The on-disk index is a derived snapshot.
 * Records retain invalid parsed documents. Declarations retain duplicates, while
 * symbols and flags resolve to the first valid declaration in file order.
 * Edges preserve the source pointer and authored target even if resolution fails.
 */
export async function loadStudioIndex({ repo, squad, studioDir = "studio",
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad") }) {
  if (typeof squad !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(squad)) throw new Error("Invalid Storybook Squad ID");
  const [main] = listRepoWorktrees(repo);
  if (!main || main.bare) throw new Error("Storybook Studio requires a main checkout");
  const checkout = await fs.realpath(main.path);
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
  const files = errors.items.length ? [] : await inventory(root, folder, errors);
  if (!errors.items.some((error) => error.location.file === folder) &&
      !files.some(({ name }) => /^studio\.ya?ml$/.test(name))) {
    const file = folder + "/studio.yaml";
    errors.push(loadError("NAR010", { kind: "studio", id: file }, { file, pointer: "" }, "Missing studio.yaml"));
  }
  const records = await readRecords(root, folder, files, errors);
  let graph;
  try {
    graph = makeGraph(records, errors);
  } catch (error) {
    if (!(error instanceof GraphLimitError)) throw error;
    fileError(errors, folder, error.message);
    // Partial declarations would turn valid references into false broken refs.
    graph = { declarations: [], symbols: {}, flags: {}, edges: [] };
  }
  const index = { schemaVersion: 2, squad, folder, files: files.filter(({ regular }) => regular)
    .map(({ name }) => folder + "/" + name), records, ...graph, errors: errors.items };
  if (!await writeCache(index, home, root)) fileError(errors, folder, "Studio cache byte limit exceeded");
  return index;
}

export const studioAdapter = { id: "studio", defaultRepoPath: null, readModel: "working-tree", load: loadStudioIndex };
