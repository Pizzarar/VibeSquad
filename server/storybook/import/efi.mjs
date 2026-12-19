// One-way importer: EFI data (via efiAdapter.load at a pinned sha) -> Studio files (studio/…) in a linked worktree.
// Characters/places/items/enemies/skills become entities, each trader questline one quest, trader/squad barks single-node
// dialogues. No flags, no choices, no UI text. Output is byte-deterministic; re-running is a no-op.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import { efiAdapter } from "../adapters/efi.mjs";
import { makeReader, resolveRef } from "../git-read.mjs";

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

/**
 * Stable slugs from source ids. A record's slug never depends on how many siblings share it: when the slug is a lossless
 * function of the source id (`exact`) it is used as is, otherwise it always carries `_<6-hex hash of the source id>`.
 * items: [{ id, base, exact, derived }]; `derived` names (dialogues, built from speaker + data path, so not injective) are never
 * exact: they always carry the hash, which keeps their IDs independent of siblings. Returns Map<id, slug>. Two different exact ids with the same base (derived names only)
 * all get the hash suffix and are reported; that is the only case where a sibling can change a slug.
 */
function assignSlugs(items, warnings, label) {
  const hash = (id) => createHash("sha1").update(String(id)).digest("hex").slice(0, 6);
  const exactGroups = new Map();
  for (const { id, base, exact } of items) if (exact) exactGroups.set(base, new Set([...(exactGroups.get(base) ?? []), id]));
  const out = new Map(), taken = new Map();
  for (const { id, base, exact, derived } of [...items].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))) {
    if (out.has(id)) continue;
    const tie = exact && exactGroups.get(base).size > 1;
    const slug = exact && !tie ? base : `${base}_${hash(id)}`;
    if (taken.has(slug) && taken.get(slug) !== id) throw new Error(`${label}: slug ${slug} is produced twice (source ids ${taken.get(slug)}, ${id}).`);
    taken.set(slug, id);
    out.set(id, slug);
    if (!exact && !derived) warnings.push(`${label}: id '${id}' is not a plain slug; imported as '${slug}'.`);
    else if (tie) warnings.push(`${label}: ids ${[...exactGroups.get(base)].sort().join(", ")} share name '${base}'; hash suffixes added.`);
  }
  return out;
}

function entityFiles(entities, files, warnings, idMap) {
  const slugs = {};
  for (const type of new Set(Object.values(TYPE_BY_KIND))) {
    const ids = entities.filter((x) => TYPE_BY_KIND[x.kind] === type).map((x) => ({ id: x.id, base: slugify(x.id), exact: slugify(x.id) === x.id }));
    slugs[type] = assignSlugs(ids, warnings, `${type} entities`);
  }
  const byId = new Map(); // `${type}.${efiId}` -> studio entity data (squad+trader share one npc)
  for (const kind of ["trader", "squad", "location", "room", "enemy", "item", "skill"]) {
    for (const e of sorted(entities.filter((x) => x.kind === kind))) {
      const type = TYPE_BY_KIND[kind];
      const key = `${type}:${e.id}`;
      let data = byId.get(key);
      const d = e.data ?? {};
      if (!data) {
        const slug = slugs[type].get(e.id);
        data = { schemaVersion: 1, id: `${type}.${slug}`, type, name: clean(e.display) || e.id };
        byId.set(key, data);
        idMap.set(`${kind}:${e.id}`, data.id);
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
  const questSlugs = assignSlugs([...byTrader.keys()].map((t) => ({ id: t, base: slugify(`${t}_questline`), exact: slugify(t) === t })), warnings, "questlines");
  for (const trader of [...byTrader.keys()].sort()) {
    const giver = idMap.get(`trader:${trader}`);
    if (!giver) { warnings.push(`questline ${trader}: no trader entity, skipped`); continue; }
    const steps = byTrader.get(trader).sort((a, b) => (a.data.index - b.data.index) || (a.id < b.id ? -1 : 1));
    const slug = questSlugs.get(trader);
    const stepSlugs = assignSlugs(steps.map((s) => ({ id: s.id, base: slugify(s.id), exact: slugify(s.id) === s.id })), warnings, `quest ${slug} steps`);
    const quest = {
      schemaVersion: 1, id: `quest.${slug}`, title: `${name("trader", trader)} questline`, giver,
      steps: steps.map((s) => {
        const t = s.data.task ?? {};
        const head = [clean(s.display), taskText(t, name)].filter(Boolean).join(": ");
        const story = clean(s.data.story);
        const step = { id: stepSlugs.get(s.id), text: story ? `${head}. ${story}` : head };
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
  let skipped = 0;
  const barks = [], keyCount = new Map();
  for (const l of sorted(entities.filter((e) => e.kind === "line"))) {
    const d = l.data;
    const entitySpeaker = ["trader", "squad"].includes(d.speakerKind);
    if (d.rowClass === "ui" || !entitySpeaker || NOT_BARKS.has(d.file ?? l.source?.path) || !d.text) {
      if (d.rowClass !== "ui" && !entitySpeaker && d.rowClass === "story" && d.speakerKind !== "system") skipped++;
      continue;
    }
    const speaker = idMap.get(`${d.speakerKind}:${d.speakerId}`) ?? idMap.get(`trader:${d.speakerId}`);
    if (!speaker) { warnings.push(`bark ${l.id}: speaker ${d.speakerId} has no entity, skipped`); continue; }
    const normText = String(d.text).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const dataPath = d.origin === "csv" ? parsePath(d.data_path) : [];
    const parts = d.origin === "csv" ? dataPath.slice(1).filter((p) => p !== d.speakerId) : l.id.split(":");
    // Names and keys never contain the CSV/source line number. With a data_path the key is speaker + path (a text edit keeps
    // the ID); without one it is the normalized text. Exact duplicates get an occurrence index below.
    const base = d.origin !== "csv" ? parts
      : parts.length ? [d.speakerId, ...parts] : dataPath.length ? [d.speakerId, ...dataPath] // never fall back to text when a path exists
      : [d.speakerId, normText.replace(/ /g, "_").slice(0, 40) || "bark"];
    const joined = base.join("_");
    const key = d.origin === "csv"
      ? [d.speakerKind, d.speakerId, dataPath.length ? JSON.stringify(dataPath) : `text:${normText}`].join("|")
      : l.id;
    const seen = keyCount.get(key) ?? 0;
    keyCount.set(key, seen + 1);
    barks.push({ id: seen ? `${key}#${seen}` : key, base: slugify(joined), exact: false, derived: true, speaker, text: String(d.text) });
  }
  const slugs = assignSlugs(barks, warnings, "dialogues");
  for (const b of barks) {
    const slug = slugs.get(b.id);
    files.set(`studio/narrative/dialogue/${slug}.yaml`, stringify({
      schemaVersion: 1, id: `dlg.${slug}`, speaker: b.speaker, start: "line", nodes: { line: { text: b.text, end: true } },
    }));
  }
  return { count: barks.length, skipped };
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

const PROTECTED_BRANCHES = ["main", "master", "trunk"];
export const IMPORT_BRANCH = /^storybook\/studio-import-[A-Za-z0-9._-]+$/;

/** origin/HEAD's branch name (same rule as git-read.defaultBranch), falling back to main. */
function defaultBranchSync(repo) {
  try {
    const m = /^origin\/(.+)$/.exec(git(repo, "rev-parse", "--abbrev-ref", "origin/HEAD"));
    if (m && m[1] !== "HEAD") return m[1];
  } catch { /* no origin/HEAD */ }
  return "main";
}

/**
 * Accept only a linked worktree of --repo that has a dedicated `storybook/studio-import-*` branch checked out. The main
 * checkout, main/master/the default branch (however it is named or detected), detached HEADs and foreign repos are refused.
 */
export function assertSafeOut(repo, out) {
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
  if (PROTECTED_BRANCHES.includes(branch) || branch === defaultBranchSync(repo)) fail(`${branch} is the default or a protected branch.`);
  if (!IMPORT_BRANCH.test(branch)) fail(`branch ${branch} is not a dedicated storybook/studio-import-* branch.`);
  return { root, branch };
}

/** Resolve a repo-relative destination under `root`, rejecting any symlinked or non-regular component. */
function resolveDest(root, rel) {
  const parts = rel.split("/");
  let cur = root;
  for (const [i, part] of parts.entries()) {
    const next = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(next); } catch (e) { if (e.code === "ENOENT") return { file: path.join(root, rel), exists: false }; throw e; }
    if (st.isSymbolicLink()) throw new Error(`Refusing to write through symlink ${path.relative(root, next)}.`);
    if (i === parts.length - 1 && st.isFile() && st.nlink > 1) throw new Error(`Refusing to overwrite hard-linked file ${rel}.`);
    if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) throw new Error(`Unexpected non-${i < parts.length - 1 ? "directory" : "file"} at ${path.relative(root, next)}.`);
    cur = next;
  }
  const real = fs.realpathSync(cur);
  if (real !== cur && !real.startsWith(root + path.sep)) throw new Error(`Destination ${rel} resolves outside the worktree.`);
  return { file: cur, exists: true };
}

function writeContained(root, rel, content) {
  const dir = path.dirname(rel);
  let cur = root;
  for (const part of dir.split("/")) {
    cur = path.join(cur, part);
    try { fs.mkdirSync(cur); } catch (e) { if (e.code !== "EEXIST") throw e; }
    const st = fs.lstatSync(cur);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Refusing to write through ${path.relative(root, cur)}.`);
  }
  const target = resolveDest(root, rel).file; // symlink / hard-link / non-regular checks on the final component
  const parent = path.dirname(target);
  const checkParent = () => {
    const st = fs.lstatSync(parent);
    if (st.isSymbolicLink() || !st.isDirectory() || !(fs.realpathSync(parent) + path.sep).startsWith(root + path.sep)) {
      throw new Error(`Refusing to write through ${path.relative(root, parent)}.`);
    }
  };
  // Never open the target for truncation: write a fresh temp file beside it, then rename over it.
  // RESIDUAL RACE: Node has no openat/renameat, so the path strings are re-resolved by open and rename. The parent is
  // re-checked immediately before each, but a concurrent local process with write access to the import worktree that swaps
  // a directory for a symlink in that gap can still redirect one write. Out of scope; do not run imports into shared trees.
  const temp = path.join(parent, `.studio-import-${randomBytes(8).toString("hex")}.tmp`);
  let tempStat = null, dirFd = null, dirStat = null;
  const parentReal = fs.realpathSync(parent);
  try {
    checkParent();
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    try { tempStat = fs.fstatSync(fd); fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
    dirStat = fs.lstatSync(parent);
    // Hold the parent open: if the directory is renamed after this point the temp file moves with it, and the held handle
    // (not the original path string) is how cleanup still finds it.
    try { dirFd = fs.openSync(parent, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); } catch { /* cleanup falls back to the recorded realpath */ }
    testHooks.afterTemp?.(parent);
    checkParent();
    fs.renameSync(temp, target);
    tempStat = null;
  } finally {
    try {
      if (tempStat) removeTemp(path.basename(temp), tempStat, dirFd, parentReal, dirStat, root);
    } finally {
      if (dirFd !== null) fs.closeSync(dirFd);
    }
  }
}

/**
 * Remove our temp file by name: through the held directory handle (Linux /proc), else the parent realpath recorded at temp
 * creation, else (the directory was renamed and /proc is unavailable) by finding the directory again under `root` via its
 * recorded dev/ino. A file is only unlinked when its dev/ino match the temp file we created.
 */
function removeTemp(name, stat, dirFd, parentReal, dirStat, root) {
  const tryDir = (dir) => {
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (st.dev === stat.dev && st.ino === stat.ino) { fs.unlinkSync(file); return true; }
    } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e; }
    return false;
  };
  if (dirFd !== null && !testHooks.noProcfs && tryDir(`/proc/self/fd/${dirFd}`)) return;
  if (tryDir(parentReal)) return;
  const find = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === ".git") continue;
      const sub = path.join(dir, e.name);
      const st = fs.lstatSync(sub);
      if (st.dev === dirStat.dev && st.ino === dirStat.ino && tryDir(sub)) return true;
      if (find(sub)) return true;
    }
    return false;
  };
  find(root);
}

/** Test seam: lets a test move the parent directory between temp creation and rename. */
export const testHooks = { afterTemp: null, noProcfs: false };

export const STALE_NOTE = "Re-import never deletes files: anything EFI removed stays in studio/ until deleted by hand.";

/**
 * Import EFI data from `repo` at `ref` into `out` (a linked worktree). With dryRun nothing is written and `out` is optional.
 * Returns { sha, counts, warnings, files:[{path,status:'new'|'changed'|'same'}], written }.
 */
export async function importEfi({ repo, ref, out, dryRun = false }) {
  if (!repo) throw new Error("--repo is required.");
  let target = null;
  if (out) target = assertSafeOut(repo, out);
  else if (!dryRun) throw new Error("--out <worktree> is required unless --dry-run.");
  const sha = await resolveRef(repo, ref);
  const { entities, warnings: loadWarnings } = await efiAdapter.load(makeReader(repo, sha), sha);
  const built = buildStudioFiles(entities);
  if (target) { // the load was async: the checkout may have changed under us
    const again = assertSafeOut(repo, out);
    if (again.root !== target.root || again.branch !== target.branch) throw new Error(`Refusing --out ${out}: the worktree changed during the import.`);
  }
  const files = [];
  for (const [rel, content] of built.files) { // validate every destination before writing anything
    let status = "new";
    if (target) {
      const dest = resolveDest(target.root, rel);
      if (dest.exists) status = fs.readFileSync(dest.file, "utf8") === content ? "same" : "changed";
    }
    files.push({ path: rel, status });
  }
  if (!dryRun && target) for (const f of files) if (f.status !== "same") writeContained(target.root, f.path, built.files.get(f.path));
  const written = dryRun ? 0 : files.filter((f) => f.status !== "same").length;
  return { sha, branch: target?.branch ?? null, dryRun, counts: built.counts, warnings: [...loadWarnings, ...built.warnings], files, written, note: STALE_NOTE };
}
