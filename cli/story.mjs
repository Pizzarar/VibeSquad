import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseDocument, stringify } from "yaml";
import { importEfi } from "../server/storybook/import/efi.mjs";
import { studioAdapter } from "../server/storybook/adapters/studio.mjs";
import { runChecks } from "../server/storybook/checks/index.mjs";
import { describeBlocker, describeStep, findPath, flagLedger, PathError } from "../server/storybook/path.mjs";

const commands = {
  init: { args: "[--starter generic|rpg|action|empty]", min: 0, max: 0, options: ["starter"] },
  new: { args: "<quest|dialogue|entity|flag> <id>", min: 2, max: 2, options: [] },
  lint: { args: "[--rule NAR001]", min: 0, max: 0, options: ["rule"] },
  query: { args: "<id>", min: 1, max: 1, options: [] },
  refs: { args: "<id>", min: 1, max: 1, options: [] },
  find: { args: "<text>", min: 1, max: Infinity, options: [] },
  path: { args: "--to <id> [--from <id>] [--flags k=v,...]", min: 0, max: 0, options: ["to", "from", "flags"] },
  flags: { args: "[<flag>]", min: 0, max: 1, options: [] },
  build: { args: "[--out <file.json>]", min: 0, max: 0, options: ["out"] },
  import: { args: "efi --repo <path> [--ref <ref>] [--out <worktree>] [--dry-run]", min: 1, max: 1, options: ["repo", "ref", "out"], flags: ["dry-run"] },
};

const slugPattern = /^[a-z][a-z0-9_-]*$/;
const starters = ["generic", "rpg", "action", "empty"];
const usage = Object.entries(commands).map(([name, { args }]) => `  vs story ${name} ${args} [--json]`);

function checkoutRoot(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trimEnd();
  } catch {
    throw new Error("Run vs story from a Git worktree.");
  }
}

async function fileInfo(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

// Inspect each directory before using it, including paths already in the checkout.
async function directoryAt(root, relative, create = false) {
  let directory = root;
  for (const part of relative.split(path.sep).filter(part => part && part !== ".")) {
    directory = path.join(directory, part);
    const info = await fileInfo(directory);
    if (info?.isDirectory()) continue;
    if (info || !create) throw new Error(`Expected a directory at ${path.relative(root, directory)}.`);
    try {
      await fs.mkdir(directory);
    } catch (error) {
      if (error.code !== "EEXIST" || !(await fs.lstat(directory)).isDirectory()) throw error;
    }
  }
  return directory;
}

async function writeAtomic(file, content, replace = false) {
  const temporary = path.join(path.dirname(file), `.vs-story-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, "wx");
  try {
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    if (replace) await fs.rename(temporary, file);
    else await fs.link(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function initStudio(repo, starter = "generic") {
  await directoryAt(repo, "studio", true);
  const config = path.join(repo, "studio", "studio.yaml");
  if (await fileInfo(config) || await fileInfo(path.join(repo, "studio", "studio.yml"))) {
    throw new Error("Studio is already initialized.");
  }
  const files = [];
  async function install(file, content) {
    try {
      await writeAtomic(file, content);
      files.push(path.relative(repo, file));
    } catch (error) {
      if (error.code !== "EEXIST" || !(await fs.lstat(file)).isFile()) throw error;
    }
  }
  await install(path.join(repo, "studio", ".gdignore"), "");
  if (starter !== "empty") {
    const directory = await directoryAt(repo, path.join("studio", "schemas", "entity-types"), true);
    const source = new URL(`../server/storybook/studio-schemas/starters/${starter}/`, import.meta.url);
    for (const name of (await fs.readdir(source)).sort()) {
      if (!name.endsWith(".yaml")) continue;
      await install(path.join(directory, name), await fs.readFile(new URL(name, source)));
    }
  }
  await writeAtomic(config, stringify({ schemaVersion: 1, godotRoot: "..", packs: ["narrative"] }));
  files.push(path.relative(repo, config));
  return { starter, files };
}

function scaffold(kind, input) {
  const [prefix, identifier, extra] = input.split(".");
  if (extra !== undefined || !slugPattern.test(prefix) || (identifier !== undefined && !slugPattern.test(identifier))) {
    throw new Error(`Invalid Studio ID ${JSON.stringify(input)}.`);
  }
  const slug = identifier ?? prefix;
  const title = slug.replace(/[-_]+/g, " ");
  const data = { schemaVersion: 1 };
  if (kind === "quest" && (!identifier || prefix === "quest")) {
    const id = "quest." + slug;
    return { id, file: `narrative/quests/${slug}.yaml`, data: {
      ...data, id, title, steps: [{ id: "start", text: title }], outcomes: [{ id: "complete" }],
    } };
  }
  if (kind === "dialogue" && (!identifier || prefix === "dlg")) {
    const id = "dlg." + slug;
    return { id, file: `narrative/dialogue/${slug}.yaml`, data: {
      ...data, id, start: "start", nodes: { start: { text: title, end: true } },
    } };
  }
  if (kind === "entity" && identifier) {
    return { id: input, file: `entities/${prefix}/${slug}.yaml`, data: { ...data, id: input, type: prefix, name: title } };
  }
  if (kind === "flag") {
    const namespace = identifier ? prefix : "global";
    const flag = { type: "bool", default: false };
    return { id: namespace + "." + slug, file: `narrative/flags/${namespace}.yaml`, key: slug, flag,
      data: { ...data, namespace, flags: { [slug]: flag } } };
  }
  throw new Error("Use a quest slug or quest.<slug>, a dialogue slug or dlg.<slug>, or an entity <type>.<slug>.");
}

function requireComplete(index) {
  if (index.truncated) throw Object.assign(new Error(index.errors[0].message), { truncated: true });
}

function studioConfig(index) {
  const config = index.records.find(record => record.kind === "studio" && record.valid);
  if (!config) throw new Error("A valid studio.yaml is required. Run vs story lint for details or vs story init to create Studio.");
  return config.data;
}

async function createStudioFile(repo, index, kind, input) {
  studioConfig(index);
  const draft = scaffold(kind, input);
  const duplicate = index.records.some(record => record.data?.id === draft.id) ||
    Object.hasOwn(index.flags, draft.id);
  if (duplicate) throw new Error(`ID already declared: ${draft.id}`);
  const relative = path.join("studio", draft.file);
  const directory = await directoryAt(repo, path.dirname(relative), true);
  let target = path.join(repo, relative);
  const yml = target.replace(/\.yaml$/, ".yml");
  if (await fileInfo(yml)) target = yml;
  if (kind !== "flag") {
    await writeAtomic(target, stringify(draft.data));
  } else {
    // Flag declarations share a namespace file. Serialize CLI updates to it.
    const lock = path.join(directory, `.${path.basename(draft.file)}.lock`);
    await fs.mkdir(lock);
    try {
      const info = await fileInfo(target);
      if (!info) {
        await writeAtomic(target, stringify(draft.data));
      } else {
        if (!info.isFile() || !index.records.some(record => record.valid && record.kind === "flags" &&
            record.data.namespace === draft.data.namespace && record.location.file === path.relative(repo, target).split(path.sep).join("/"))) {
          throw new Error("The flag namespace file is invalid. Run vs story lint for details.");
        }
        const document = parseDocument(await fs.readFile(target, "utf8"));
        if (document.errors.length || document.get("namespace") !== draft.data.namespace) {
          throw new Error("The flag namespace file changed. Check it with vs story lint.");
        }
        if (document.hasIn(["flags", draft.key])) throw new Error(`ID already declared: ${draft.id}`);
        document.setIn(["flags", draft.key], draft.flag);
        await writeAtomic(target, document.toString(), true);
      }
    } finally {
      await fs.rmdir(lock);
    }
  }
  return { id: draft.id, file: path.relative(repo, target) };
}

function flagId(index, id) {
  if (Object.hasOwn(index.flags, id)) return id;
  const matches = Object.keys(index.flags).filter(key => key.endsWith("." + id));
  if (matches.length > 1) throw new Error(`Ambiguous flag ${id}. Use one of ${matches.join(", ")}.`);
  return matches[0];
}

function lookup(index, id) {
  const node = Object.hasOwn(index.symbols, id) ? index.symbols[id] : index.flags[flagId(index, id)];
  if (!node) throw new Error(`Unknown Studio ID ${id}.`);
  return node;
}

function findText(index, text) {
  const term = text.toLowerCase();
  const matches = [];
  for (const node of Object.values(index.symbols)) {
    if (node.deleted) continue;
    const { title, name, text, steps, choices } = node.data;
    const lines = [title, name, text];
    if (node.recordKind === "quest") lines.push(...steps.map(step => step.text));
    if (node.kind === "dialogue-node" && node.recordKind === "dialogue") {
      lines.push(...(choices ?? []).map(choice => choice.text));
    }
    for (const line of lines) {
      if (typeof line === "string" && line.toLowerCase().includes(term)) {
        matches.push({ id: node.id, location: node.location, text: line });
      }
    }
  }
  return matches;
}

async function buildStory(repo, index, output) {
  const config = studioConfig(index);
  const relative = path.relative(repo, output === undefined
    ? path.resolve(repo, "studio", config.godotRoot, "story.json")
    : path.resolve(repo, output));
  const [first] = relative.toLowerCase().split(path.sep);
  if (first === ".." || first === ".git" || first === "studio" || path.isAbsolute(relative) || path.extname(relative) !== ".json") {
    throw new Error("Build output must be a .json file inside the worktree and outside studio/ and .git/.");
  }
  await directoryAt(repo, path.dirname(relative));
  const target = path.join(repo, relative);
  const info = await fileInfo(target);
  if (info && !info.isFile()) throw new Error("Build output must be a regular file.");
  const story = { schemaVersion: 1, quests: {}, dialogues: {}, entities: {}, flags: {} };
  for (const { kind, id, data, valid } of index.records) {
    if (!valid || data.deleted) continue;
    if (kind === "quest") story.quests[id] = data;
    if (kind === "dialogue") story.dialogues[id] = data;
    if (kind === "entity") story.entities[id] = data;
  }
  story.flags = Object.fromEntries(Object.values(index.flags).map(({ id, data }) => [id, data]));
  await writeAtomic(target, JSON.stringify(story, null, 2) + "\n", Boolean(info));
  return { file: relative, schemaVersion: story.schemaVersion, quests: Object.keys(story.quests).length,
    dialogues: Object.keys(story.dialogues).length, entities: Object.keys(story.entities).length, flags: Object.keys(story.flags).length };
}

const showEdge = edge => `${edge.source.id} ${edge.relation} ${edge.target?.id ?? edge.ref} (${edge.status}, ${edge.location.file}${edge.location.pointer})`;

export async function commandStory(argv, {
  cwd = process.cwd(), out = s => process.stdout.write(s), err = s => process.stderr.write(s),
} = {}) {
  const json = argv.slice(0, argv.includes("--") ? argv.indexOf("--") : argv.length).includes("--json");
  const leadingJson = argv[0] === "--json" && argv.length > 1;
  const [name, ...rest] = leadingJson ? argv.slice(1) : argv;
  const args = leadingJson ? ["--json", ...rest] : rest;
  const command = Object.hasOwn(commands, name) ? commands[name] : null;
  const print = (value, lines) => out((json ? JSON.stringify(value, null, 2) : lines.join("\n")) + "\n");
  function fail(error, code) {
    if (json) print({ error: error.message, ...(error.truncated ? { truncated: true } : {}), ...(error instanceof PathError ? { code: error.code } : {}) }, []);
    else err(`vs story: ${error.message}\n`);
    return code;
  }
  const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (!name || ["help", "-h", "--help", "--json"].includes(name) || options.includes("--help") || options.includes("-h")) {
    print({ usage }, usage);
    return 0;
  }

  let values, positionals;
  try {
    if (!command) throw new Error(`Unknown command ${name}. Try vs story --help.`);
    ({ values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      json: { type: "boolean" },
      ...Object.fromEntries((command.flags ?? []).map(flag => [flag, { type: "boolean" }])),
      ...Object.fromEntries(command.options.map(option => [option, { type: "string" }])),
    } }));
    if (positionals.length < command.min || positionals.length > command.max ||
        (name === "path" && !values.to) || (values.rule && !/^NAR0(?:0[1-9]|1[0-2])$/.test(values.rule)) ||
        (name === "import" && (positionals[0] !== "efi" || !values.repo)) ||
        (values.starter !== undefined && !starters.includes(values.starter))) {
      throw new Error(`Usage: vs story ${name} ${command.args} [--json]`);
    }
  } catch (error) {
    return fail(error, 2);
  }

  if (name === "import") {
    try {
      const result = await importEfi({ repo: path.resolve(cwd, values.repo), ref: values.ref,
        out: values.out && path.resolve(cwd, values.out), dryRun: values["dry-run"] });
      const kinds = {};
      for (const file of result.files) kinds[file.status] = (kinds[file.status] ?? 0) + 1;
      print(result, [
        `${result.dryRun ? "Dry run: would import" : "Imported"} EFI ${result.sha.slice(0, 8)}${result.branch ? ` into branch ${result.branch}` : ""}`,
        ...Object.entries(result.counts).map(([key, value]) => `  ${key}: ${value}`),
        `  files: ${result.files.length} (${Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(", ")})`,
        ...Object.entries(result.files.reduce((groups, file) => {
          const key = file.path.split("/").slice(0, file.path.startsWith("studio/entities/") ? 3 : 2).join("/");
          groups[key] = (groups[key] ?? 0) + 1;
          return groups;
        }, {})).map(([key, count]) => `  ${key}: ${count}`),
        ...result.warnings.map(warning => `warning: ${warning}`),
        `note: ${result.note}`,
      ]);
      return 0;
    } catch (error) {
      return fail(error, 1);
    }
  }

  try {
    const repo = checkoutRoot(cwd);
    const project = path.basename(repo).toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 128) || "local";
    if (name === "init") {
      const result = await initStudio(repo, values.starter);
      print(result, result.files.map(file => `Created ${file}`));
      return 0;
    }
    const index = await studioAdapter.load({ repo, squad: project, localWorktree: true });
    if (name === "lint" || name === "build") {
      const audit = await runChecks(index, studioAdapter);
      const findings = values.rule ? audit.filter(finding => finding.rule === values.rule) : audit;
      const errors = findings.some(finding => finding.severity === "error");
      const lines = findings.map(finding =>
        `${finding.rule} ${finding.severity} ${finding.location.file}${finding.location.pointer} ${finding.message}`);
      if (name === "lint" || index.truncated || errors) {
        if (index.truncated && !findings.some(finding => finding.message === index.errors[0].message)) {
          lines.unshift(index.errors[0].message);
        }
        print({ truncated: index.truncated, findings }, lines.length ? lines : ["No findings."]);
        return index.truncated || errors ? 1 : 0;
      }
      const result = await buildStory(repo, index, values.out);
      print(result, [`Built ${result.file}`]);
      return 0;
    }

    requireComplete(index);
    const [first, second] = positionals;
    if (name === "new") {
      const result = await createStudioFile(repo, index, first, second);
      print(result, [`Created ${result.id} in ${result.file}`]);
    } else if (name === "query" || name === "refs") {
      const node = name === "query" ? lookup(index, first) : null;
      const id = node?.id ?? (Object.hasOwn(index.symbols, first) ? first : flagId(index, first) ?? first);
      const inbound = index.edges.filter(edge => edge.target?.id === id || (!edge.target && edge.ref === id));
      if (name === "refs") {
        print({ id, inbound }, inbound.length ? inbound.map(showEdge) : [`No references to ${id}.`]);
      } else {
        const outbound = index.edges.filter(edge => edge.source.id === id);
        print({ node, inbound, outbound }, [`${id} (${node.location.file}${node.location.pointer})`,
          JSON.stringify(node.data, null, 2), ...[...inbound, ...outbound].map(showEdge)]);
      }
    } else if (name === "path") {
      // The same model backs /api/storybook/:project/path and the Studio simulator's Jump to.
      const result = { project, ...findPath(index, { to: values.to, from: values.from, flags: values.flags }) };
      const head = `${result.start.node ?? result.start.id} (${result.start.source}) → ${result.target.id}`;
      const needs = Object.entries(result.needs ?? {}).map(([id, value]) => `${id}=${JSON.stringify(value)}`);
      print(result, result.found
        ? [head, ...result.steps.map((step, i) => `${i + 1}. ${describeStep(step)}`), `Needs: ${needs.join(", ") || "no flags"}`]
        : [`${head}: no path${result.limited ? " within the search limit" : ""}.`, ...result.blockers.map(item => `- ${describeBlocker(item)}`)]);
      return result.found ? 0 : 1;
    } else if (name === "find") {
      const matches = findText(index, positionals.join(" "));
      print({ matches }, matches.length ? matches.map(match => `${match.id} ${match.text}`) : ["No matches."]);
    } else {
      const flags = flagLedger(index, first).filter(Boolean);
      print({ flags }, flags.length ? flags.flatMap(flag => [
        `${flag.id} (${flag.type}, default ${JSON.stringify(flag.default)})`,
        ...[...flag.sets, ...flag.reads].map(showEdge),
      ]) : ["No flags."]);
    }
    return 0;
  } catch (error) {
    return fail(error, 1);
  }
}
