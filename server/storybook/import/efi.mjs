// One-way importer: EFI data (via efiAdapter.load at a pinned sha) -> Studio files (studio/…) in a linked worktree.
// Characters/places/items/enemies/skills become entities, each trader questline one quest, trader/squad barks single-node
// dialogues. No flags, no choices, no UI text. Output is byte-deterministic; re-running is a no-op.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { efiAdapter } from "../adapters/efi.mjs";
import { defaultBranch, makeReader, resolveRef } from "../git-read.mjs";

const slugPattern = /^[a-z][a-z0-9_-]*$/;
const NOT_BARKS = new Set(["data/questlines.json", "data/squad.json", "data/traders.json"]);
const TYPE_BY_KIND = { trader: "npc", squad: "npc", location: "loc", room: "room", enemy: "enemy", item: "item", skill: "skill" };
const TYPE_FIELDS = {
  npc: ["role", "callsign", "traits"], loc: [], room: ["tiers"], enemy: ["boss", "hp", "attack", "defense", "xp"],
  item: ["category", "tier", "base_value"], skill: [],
};

export function slugify(text) {
  let s = String(text).toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(s)) s = "x_" + s;
  return s;
}

const clean = (t) => String(t ?? "").replace(/^STORY-TODO:\s*/, "").trim();
const sorted = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

function uniqueSlug(used, wanted) {
  let slug = wanted, n = 2;
  while (used.has(slug)) slug = `${wanted}_${n++}`;
  used.add(slug);
  return slug;
}

function entityFiles(entities, files, warnings, idMap) {
  const used = { npc: new Set(), loc: new Set(), room: new Set(), enemy: new Set(), item: new Set(), skill: new Set() };
  const byId = new Map(); // `${type}.${efiId}` -> studio entity data (squad+trader share one npc)
  for (const kind of ["trader", "squad", "location", "room", "enemy", "item", "skill"]) {
    for (const e of sorted(entities.filter((x) => x.kind === kind))) {
      const type = TYPE_BY_KIND[kind];
      const key = `${type}:${e.id}`;
      let data = byId.get(key);
      const d = e.data ?? {};
      if (!data) {
        const slug = uniqueSlug(used[type], slugify(e.id));
        data = { schemaVersion: 1, id: `${type}.${slug}`, type, name: clean(e.display) || e.id };
        byId.set(key, data);
        idMap.set(`${kind === "squad" ? "trader" : kind}:${e.id}`, data.id);
        if (kind === "squad") idMap.set(`squad:${e.id}`, data.id);
      } else idMap.set(`${kind}:${e.id}`, data.id);
      const notes = [];
      if (kind === "trader") { data.role = "trader"; if (d.description) notes.push(clean(d.description)); }
      if (kind === "squad") {
        data.callsign = d.callsign ?? e.display;
        if (!data.role) data.role = "squad";
        if (d.bio) notes.push(clean(d.bio));
        if (d.trait_text) data.traits = clean(d.trait_text);
      }
      if (kind === "location" || kind === "item") if (d.description) notes.push(clean(d.description));
      for (const f of TYPE_FIELDS[type]) if (!(f in data) && d[f] != null && typeof d[f] !== "object") data[f] = d[f];
      if (notes.length) data.notes = [data.notes, ...notes].filter(Boolean).join("\n");
    }
  }
  for (const data of [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const [type, slug] = data.id.split(".");
    files.set(`studio/entities/${type}/${slug}.yaml`, stringify(order(data, ["schemaVersion", "id", "type", "name"])));
  }
  return byId;
}

function order(obj, first) {
  const out = {};
  for (const k of first) if (k in obj) out[k] = obj[k];
  for (const k of Object.keys(obj).sort()) if (!(k in out)) out[k] = obj[k];
  return out;
}

function taskText(task, name) {
  const q = task?.qty != null ? `${task.qty} × ` : "";
  switch (task?.type) {
    case "deliver": return `Deliver ${q}${name("item", task.item_id)}`;
    case "extract": return `Extract from ${name("location", task.location)}${task.qty != null ? ` ${task.qty} times` : ""}`;
    case "kill": return `Kill ${q}${name("enemy", task.enemy_id)}`;
    case "reach": return `Reach ${name("room", task.room)}${task.level != null ? ` level ${task.level}` : ""}`;
    default: return task?.type ? String(task.type) : "";
  }
}

function questFiles(entities, files, idMap, warnings) {
  const display = new Map(entities.map((e) => [`${e.kind}:${e.id}`, e.display]));
  const name = (kind, id) => (id == null ? "?" : clean(display.get(`${kind}:${id}`) ?? id));
  const byTrader = new Map();
  for (const s of entities.filter((e) => e.kind === "quest_step")) {
    const t = s.data.trader;
    if (!byTrader.has(t)) byTrader.set(t, []);
    byTrader.get(t).push(s);
  }
  let count = 0;
  for (const trader of [...byTrader.keys()].sort()) {
    const giver = idMap.get(`trader:${trader}`);
    if (!giver) { warnings.push(`questline ${trader}: no trader entity, skipped`); continue; }
    const steps = byTrader.get(trader).sort((a, b) => (a.data.index - b.data.index) || (a.id < b.id ? -1 : 1));
    const slug = slugify(`${trader}_questline`);
    const quest = {
      schemaVersion: 1, id: `quest.${slug}`, title: `${name("trader", trader)} questline`, giver,
      steps: steps.map((s) => {
        const t = s.data.task ?? {};
        const step = { id: slugify(s.id), text: [clean(s.display), taskText(t, name)].filter(Boolean).join(": ") };
        const loc = t.type === "extract" ? idMap.get(`location:${t.location}`) : t.type === "reach" ? idMap.get(`room:${t.room}`) : null;
        if (loc) step.location = loc;
        return step;
      }),
      outcomes: [{ id: "complete", ending: true }],
    };
    files.set(`studio/narrative/quests/${slug}.yaml`, stringify(quest));
    count++;
  }
  return count;
}

function parsePath(dp) {
  try { const v = JSON.parse(dp); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

function dialogueFiles(entities, files, idMap, warnings) {
  const used = new Set();
  let count = 0, skipped = 0;
  for (const l of sorted(entities.filter((e) => e.kind === "line"))) {
    const d = l.data;
    const entitySpeaker = ["trader", "squad"].includes(d.speakerKind);
    if (!entitySpeaker || NOT_BARKS.has(d.file ?? l.source?.path) || !d.text) {
      if (!entitySpeaker && d.rowClass === "story" && d.speakerKind !== "system") skipped++;
      continue;
    }
    const speaker = idMap.get(`${d.speakerKind}:${d.speakerId}`) ?? idMap.get(`trader:${d.speakerId}`);
    if (!speaker) { warnings.push(`bark ${l.id}: speaker ${d.speakerId} has no entity, skipped`); continue; }
    const parts = d.origin === "csv" ? parsePath(d.data_path).slice(1).filter((p) => p !== d.speakerId) : l.id.split(":");
    const base = d.origin === "csv"
      ? [d.speakerId, ...(parts.length ? parts : [path.basename(d.file ?? "bark", path.extname(d.file ?? "")), d.line])]
      : parts;
    const slug = uniqueSlug(used, slugify(base.join("_")));
    files.set(`studio/narrative/dialogue/${slug}.yaml`, stringify({
      schemaVersion: 1, id: `dlg.${slug}`, speaker, start: "line", nodes: { line: { text: String(d.text), end: true } },
    }));
    count++;
  }
  return { count, skipped };
}

function typeSchemas(files, present) {
  const props = {
    npc: { role: "string", callsign: "string", traits: "string" }, loc: {}, room: { tiers: "integer" },
    enemy: { boss: "boolean", hp: "integer", attack: "integer", defense: "integer", xp: "integer" },
    item: { category: "string", tier: "integer", base_value: "number" }, skill: {},
  };
  for (const type of [...present].sort()) {
    const properties = Object.fromEntries(Object.entries(props[type]).map(([k, t]) => [k, { type: t }]));
    files.set(`studio/schemas/entity-types/${type}.yaml`, stringify({ schemaVersion: 1, type, schema: { type: "object", properties } }));
  }
}

/** Pure: entities -> Map<repo-relative path, content>. */
export function buildStudioFiles(entities) {
  const files = new Map(), warnings = [], idMap = new Map();
  files.set("studio/.gdignore", "");
  files.set("studio/studio.yaml", stringify({ schemaVersion: 1, godotRoot: "..", packs: ["narrative"] }));
  const byId = entityFiles(entities, files, warnings, idMap);
  typeSchemas(files, new Set([...byId.values()].map((d) => d.type)));
  const quests = questFiles(entities, files, idMap, warnings);
  const { count: dialogues, skipped } = dialogueFiles(entities, files, idMap, warnings);
  const counts = { entities: byId.size, quests, dialogues, barksSkippedNoEntitySpeaker: skipped };
  return { files: new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1))), counts, warnings };
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Refuse the main checkout and any checkout of main/master/the default branch. Returns the worktree root and branch. */
export async function assertSafeOut(repo, out) {
  const fail = (m) => { throw new Error(`Refusing --out ${out}: ${m}`); };
  let root, branch, common, gitDir;
  try {
    root = fs.realpathSync(git(out, "rev-parse", "--show-toplevel"));
    gitDir = fs.realpathSync(path.resolve(root, git(root, "rev-parse", "--git-dir")));
    common = fs.realpathSync(path.resolve(root, git(root, "rev-parse", "--git-common-dir")));
  } catch { fail("not a Git worktree."); }
  if (fs.realpathSync(path.resolve(out)) !== root) fail("pass the worktree root.");
  const repoCommon = fs.realpathSync(path.resolve(repo, git(repo, "rev-parse", "--git-common-dir")));
  if (common !== repoCommon) fail("not a worktree of --repo.");
  if (gitDir === common) fail("this is the main checkout; use a linked worktree on a new branch.");
  try { branch = git(root, "symbolic-ref", "--short", "HEAD"); } catch { fail("detached HEAD."); }
  const protectedNames = new Set(["main", "master", await defaultBranch(repo)]);
  if (protectedNames.has(branch)) fail(`it has ${branch} checked out.`);
  return { root, branch };
}

/**
 * Import EFI data from `repo` at `ref` into `out` (a linked worktree). With dryRun nothing is written and `out` is optional.
 * Returns { sha, counts, warnings, files:[{path,status:'new'|'changed'|'same'}], written }.
 */
export async function importEfi({ repo, ref, out, dryRun = false }) {
  if (!repo) throw new Error("--repo is required.");
  let target = null;
  if (out) target = await assertSafeOut(repo, out);
  else if (!dryRun) throw new Error("--out <worktree> is required unless --dry-run.");
  const sha = await resolveRef(repo, ref);
  const { entities, warnings: loadWarnings } = await efiAdapter.load(makeReader(repo, sha), sha);
  const built = buildStudioFiles(entities);
  const files = [];
  for (const [rel, content] of built.files) {
    let status = "new";
    if (target) {
      try { status = fs.readFileSync(path.join(target.root, rel), "utf8") === content ? "same" : "changed"; } catch { /* absent */ }
    }
    files.push({ path: rel, status });
    if (!dryRun && target && status !== "same") {
      const file = path.join(target.root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
  }
  const written = dryRun ? 0 : files.filter((f) => f.status !== "same").length;
  return { sha, branch: target?.branch ?? null, dryRun, counts: built.counts, warnings: [...loadWarnings, ...built.warnings], files, written };
}
