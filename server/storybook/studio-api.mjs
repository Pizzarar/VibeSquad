import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitWatch } from "../git-watch.mjs";
import { listRepoWorktrees } from "../team-worktrees.mjs";
import { MAX_ENTRIES, studioAdapter } from "./adapters/studio.mjs";
import { runChecks } from "./checks/index.mjs";

export const STUDIO_ROUTE = /^\/api\/storybook\/([a-zA-Z0-9_-]{1,64})\/(index|node|findings|path|dismiss)\/?$/;
const snapshots = new Map();
const MAX_SNAPSHOTS = 8;
// Allow both loader inventories (story and dismissals) plus the root.
const MAX_WATCH_ENTRIES = 2 * MAX_ENTRIES + 1;
export const clearStudioCache = () => snapshots.clear();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Git's numstat misses same-length edits to dirty files. Sample metadata only,
// including untracked files, replacements and creation of the studio directory.
// Bound the watch independently of the loader and never descend through links.
// Metadata calls run with bounded concurrency; each directory digest combines its
// children in name order, so the result never depends on completion order.
const SIGNATURE_IO = 32;
// Scans and the loader share the filesystem threadpool; a scan during a build
// slows the build several times over. Hold the last value while a build for the
// root runs: a mid-build edit differs from it, so the next scan still reports it.
const building = new Map();
const lastSignature = new Map();
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function signature(root) {
  if (building.get(root) && lastSignature.has(root)) return lastSignature.get(root);
  const value = await scan(root);
  lastSignature.set(root, value);
  if (lastSignature.size > 64) lastSignature.delete(lastSignature.keys().next().value);
  return value;
}

async function scan(root) {
  let remaining = MAX_WATCH_ENTRIES;
  let active = 0;
  const queue = [];
  const slot = async (task) => {
    while (active >= SIGNATURE_IO) await new Promise((resolve) => queue.push(resolve));
    active++;
    try { return await task(); } finally { active--; queue.shift()?.(); }
  };
  const take = () => { if (--remaining < 0) fail(413, "studio watch limit exceeded"); };
  async function visit(file, depth) {
    if (depth > 32) fail(413, "studio watch limit exceeded");
    try {
      const stat = await slot(() => fs.promises.lstat(file, { bigint: true }));
      const self = [file, String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)];
      if (!stat.isDirectory()) return digest(self);
      // One readdir is far cheaper than opendir+iterate+close per directory. At most
      // SIGNATURE_IO listings are buffered at once, and the entry budget is charged
      // before any child is visited.
      const names = await slot(() => fs.promises.readdir(file));
      for (let i = 0; i < names.length; i++) take();
      names.sort();
      const children = [];
      // Chunks keep pending promises bounded for very wide directories.
      for (let i = 0; i < names.length; i += 256) {
        children.push(...await Promise.all(names.slice(i, i + 256).map((name) => visit(path.join(file, name), depth + 1))));
      }
      return digest([self, children]);
    } catch (error) {
      // Let the loader report unreadable subtrees and keep watching siblings.
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      return digest([file, error.code]);
    }
  }
  try {
    take();
    return await visit(root, 0);
  } catch (error) {
    if (error.code === "ENOENT") return "missing";
    throw error;
  }
}

async function snapshot(repo, key, seq) {
  const id = repo + "\0" + key;
  const current = snapshots.get(id);
  if (current?.seq === seq) return current.promise;
  // Do not overlap builds if a second edit arrives during a slow parse.
  if (current?.building) {
    await current.promise;
    return snapshot(repo, key, seq);
  }
  if (!current && snapshots.size >= MAX_SNAPSHOTS) {
    const oldest = [...snapshots].find(([, item]) => !item.building);
    if (!oldest) fail(503, "studio busy");
    snapshots.delete(oldest[0]);
  }
  const root = path.join(repo, "studio");
  building.set(root, (building.get(root) ?? 0) + 1);
  const promise = (async () => {
    try {
      const index = await studioAdapter.load({ repo, squad: key });
      const findings = await runChecks(index, studioAdapter);
      return { index, findings };
    } finally {
      if (building.get(root) > 1) building.set(root, building.get(root) - 1); else building.delete(root);
    }
  })();
  snapshots.delete(id);
  const entry = { seq, promise, building: true };
  snapshots.set(id, entry);
  try {
    const result = await promise;
    entry.building = false;
    return result;
  } catch (error) {
    if (snapshots.get(id)?.promise === promise) snapshots.delete(id);
    throw error;
  }
}

function dismissal(body) {
  const { id, reason } = body ?? {};
  if (typeof id !== "string" || !/^[0-9a-f]{40}$/.test(id)) fail(400, "invalid finding id");
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) fail(400, "reason required (max 2000 characters)");
  return { id, reason: reason.trim() };
}

// Only fixed components below the canonical main checkout. Create one directory
// at a time. On Linux, anchor each step to the open parent, even across renames.
function writeDismissal(repo, id, reason) {
  const dismissed = { by: "owner", at: new Date().toISOString(), reason };
  const descriptors = [];
  function anchor(directory) {
    if (process.platform !== "linux") return directory;
    const fd = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    descriptors.push(fd);
    return "/proc/self/fd/" + fd;
  }
  try {
    let dir = anchor(repo);
    let expected = repo;
    for (const name of ["studio", "findings", "dismissed"]) {
      expected = path.join(expected, name);
      dir = path.join(dir, name);
      if (name !== "studio") {
        try { fs.mkdirSync(dir); } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      if (!fs.lstatSync(dir).isDirectory()) fail(409, "unsafe dismissal directory");
      dir = anchor(dir);
      if (fs.realpathSync(dir) !== expected) fail(409, "unsafe dismissal directory");
    }

    for (const ext of [".yaml", ".yml"]) {
      if (fs.lstatSync(path.join(dir, id + ext), { throwIfNoEntry: false })) fail(409, "dismissal already exists");
    }
    // JSON is YAML 1.2. Exclusive creation also refuses hard links, dangling
    // symlinks and a concurrent dismissal without touching the existing file.
    fs.writeFileSync(path.join(dir, id + ".yaml"), JSON.stringify({ schemaVersion: 1, ...dismissed }) + "\n", { flag: "wx" });
    return { id, dismissed };
  } catch (error) {
    if (error.status) throw error;
    fail(409, "cannot create dismissal");
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
  }
}

// NAR009 links to a step or outcome. These live inside the quest record,
// while the graph stores their edges on the quest with a JSON Pointer.
function questFindingNode(index, finding) {
  if (!finding || !["quest-step", "quest-outcome"].includes(finding.subject.kind)) return;
  const { subject, location } = finding;
  const [parent, slug] = subject.id.split("#");
  const quest = index.symbols[parent];
  const match = /^\/(steps|outcomes)\/(\d+)$/.exec(location?.pointer);
  if (!match || quest?.kind !== "quest" || quest.location.file !== location.file) return;
  const data = quest.data[match[1]]?.[match[2]];
  if (data?.id !== slug) return;
  return { ...subject, recordKind: "quest", parent, data, location, deleted: quest.deleted };
}

export async function studioRequest({ key, action, query, resolve, read, signal }) {
  const since = query.get("since");
  if (since !== null && (action !== "index" || !/^[a-z0-9]{1,48}:\d{1,16}$/.test(since))) fail(400, "invalid cursor");
  const id = query.get("id");
  if (action === "node" && (query.getAll("id").length !== 1 || id.length > 512 ||
      !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*(?:#[a-z][a-z0-9_-]*)?$/.test(id))) fail(400, "invalid node id");
  const input = action === "dismiss" ? dismissal(await read()) : null;
  const project = await resolve();
  if (!project) fail(404, "unknown studio project");
  const { repoPath } = project;
  const main = fs.lstatSync(path.join(repoPath, ".git")).isDirectory()
    ? repoPath : listRepoWorktrees(repoPath)[0]?.path;
  if (!main) fail(404, "missing main checkout");
  const repo = await fs.promises.realpath(main);
  const root = path.join(repo, "studio");
  if (action === "path") return { project: key, supported: false, steps: [] };

  const { seq, changed } = await gitWatch(root, since, { signature, signal });
  if (signal.aborted) return;
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) fail(409, "unsafe studio directory");
  if (since && !changed) return { seq, changed };
  const { index, findings } = await snapshot(repo, key, seq);
  const { truncated } = index;
  if (action === "index") return { seq, changed, truncated, index, findings };
  if (action === "findings") return { seq, truncated, findings };
  // A partial load retains diagnostics and records but has no reference graph.
  // Neither lookups nor dismissals can rely on the resulting finding set.
  if (truncated) fail(409, index.errors[0].message);
  if (action === "node") {
    const related = findings.filter(f => f.subject.id === id);
    const node = index.symbols[id] ?? index.flags[id] ?? questFindingNode(index, related[0]);
    if (!node) fail(404, "unknown node");
    const outbound = node.recordKind === "quest" && node.parent
      ? index.edges.filter(e => e.source.id === node.parent && e.location.pointer.startsWith(node.location.pointer + "/"))
      : index.edges.filter(e => e.source.id === id);
    return { seq, node, inbound: index.edges.filter(e => e.target?.id === id), outbound, findings: related };
  }
  if (!input) fail(405, "method not allowed");
  if (!findings.some(f => f.id === input.id)) fail(404, "unknown finding");
  const result = writeDismissal(repo, input.id, input.reason);
  snapshots.delete(repo + "\0" + key);
  return result;
}
