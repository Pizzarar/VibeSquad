import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Ajv from "ajv";
import { parseDocument } from "yaml";
import { listRepoWorktrees } from "../../team-worktrees.mjs";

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

function loadError(rule, subject, location, message) {
  return { rule, subject, location, message };
}

let schemaValidators;
async function validators() {
  const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, ownProperties: true });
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

async function inventory(directory, prefix = "") {
  const children = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const child of children) {
    const name = prefix + child.name;
    if (child.isDirectory()) files.push(...await inventory(path.join(directory, child.name), name + "/"));
    else files.push({ name, regular: child.isFile() });
  }
  return files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

async function readRecords(root, folder, files, errors) {
  const kinds = await (schemaValidators ??= validators());
  const typeAjv = new Ajv({ allErrors: true, strict: false, ownProperties: true, addUsedSchema: false });
  const types = new Map();
  const records = [];
  for (const { name, regular } of files) {
    const layout = layouts.find(([pattern]) => pattern.test(name));
    if (!layout) continue;
    const kind = layout[1];
    const file = folder + "/" + name;
    const location = { file, pointer: "" };
    let data;
    try {
      if (!regular) throw new Error("expected a regular YAML file");
      const doc = parseDocument(await fs.readFile(path.join(root, name), "utf8"), { stringKeys: true });
      if (doc.errors.length) throw new Error(doc.errors.map((error) => error.message).join("\n"));
      const parsed = doc.toJS();
      // Reject recursive YAML values before schema traversal or cache serialization.
      JSON.stringify(parsed);
      data = parsed;
    } catch (error) {
      errors.push(loadError("NAR010", subjectFor(kind, null, file), location,
        error.code ? "could not read YAML (" + error.code + ")" : error.message));
      continue;
    }
    const subject = subjectFor(kind, data, file);
    let valid = schemaErrors(kinds.get(kind), data, subject, location, errors);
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
    if (!record.valid || record.kind !== "entity" || record.data.deleted) continue;
    const validate = types.get(record.data.type);
    if (validate) record.valid = schemaErrors(validate, record.data,
      { kind: record.kind, id: record.id }, record.location, errors);
  }
  return records;
}

function makeGraph(records, errors) {
  const symbols = new Map();
  const flags = new Map();
  const bareFlags = new Map();
  const edges = [];
  const declarations = [];

  function declare(record, kind, id, data, pointer = "", parent = null, deleted = data.deleted === true) {
    const declaration = { kind, recordKind: record.kind, id, data, location: located(record, pointer), parent, deleted };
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
    const declaration = declare(record, kind === "entity" ? (data.type === "fac" ? "faction" : data.type) : kind, id, data);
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

  function add(source, relation, target, ref, pointer, value) {
    const subject = { kind: source.kind, id: source.id };
    const location = located(source, source.location.pointer + pointer);
    const status = target?.deleted ? "deleted" : target ? "resolved" : "unresolved";
    edges.push({ source: subject, relation, ref, target: target ? { kind: target.kind, id: target.id } : null,
      status, location, ...(value === undefined ? {} : { value }) });
    if (status === "unresolved") errors.push(loadError("NAR004", subject, location,
      relation.startsWith("flag-") && (bareFlags.get(ref)?.length ?? 0) > 1
        ? "Ambiguous flag reference " + JSON.stringify(ref)
        : "Unknown reference " + JSON.stringify(ref)));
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

async function writeCache(index, home, studioRoot) {
  const directory = path.resolve(home, "cache", index.squad);
  if (inside(studioRoot, await canonical(directory))) throw new Error("Storybook cache must be outside studio");
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, ".story-index-" + randomUUID() + ".tmp");
  try {
    await fs.writeFile(temporary, JSON.stringify(index) + "\n", { flag: "wx" });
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
 */
export async function loadStudioIndex({ repo, squad, studioDir = "studio",
  home = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad") }) {
  if (typeof squad !== "string" || !/^[a-z0-9_-]+$/i.test(squad)) throw new Error("Invalid Storybook Squad ID");
  const [main] = listRepoWorktrees(repo);
  if (!main || main.bare) throw new Error("Storybook Studio requires a main checkout");
  const checkout = await fs.realpath(main.path);
  const root = await canonical(path.resolve(checkout, studioDir));
  if (root === checkout || !inside(checkout, root)) throw new Error("Studio folder must be inside the main checkout");
  const folder = path.relative(checkout, root).split(path.sep).join("/");
  const errors = [];
  let files = [];
  try {
    files = await inventory(root);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!files.some(({ name }) => /^studio\.ya?ml$/.test(name))) {
    const file = folder + "/studio.yaml";
    errors.push(loadError("NAR010", { kind: "studio", id: file }, { file, pointer: "" }, "Missing studio.yaml"));
  }
  const records = await readRecords(root, folder, files, errors);
  const index = { schemaVersion: 1, squad, folder, files: files.filter(({ regular }) => regular)
    .map(({ name }) => folder + "/" + name), records, ...makeGraph(records, errors), errors };
  await writeCache(index, home, root);
  return index;
}

export const studioAdapter = { id: "studio", defaultRepoPath: null, readModel: "working-tree", load: loadStudioIndex };
