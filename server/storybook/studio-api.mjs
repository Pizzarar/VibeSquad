import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gitWatch } from "../git-watch.mjs";
import { listRepoWorktrees } from "../team-worktrees.mjs";
import { MAX_ENTRIES, studioAdapter } from "./adapters/studio.mjs";
import { initStudio } from "../../cli/story.mjs";
import { runChecks } from "./checks/index.mjs";

export const STUDIO_ROUTE = /^\/api\/storybook\/([a-zA-Z0-9_-]{1,64})\/(index|node|findings|path|dismiss|status|init)\/?$/;
const snapshots = new Map();
const MAX_SNAPSHOTS = 8;
// Allow both loader inventories (story and dismissals) plus the root.
const MAX_WATCH_ENTRIES = 2 * MAX_ENTRIES + 1;
export const clearStudioCache = () => snapshots.clear();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const exposed = (status, message) => Object.assign(new Error(message), { status, expose: true });
const INIT_WRITE_REASONS = { EACCES: "permission denied", EPERM: "permission denied", EROFS: "the checkout is read-only", ENOSPC: "the disk is full" };

// Map the Init failures we can name to accurate messages; anything else stays generic (no host paths) and is logged.
export function initError(error, directoryStatus) {
  if (error?.status) return error; // already an API error (e.g. an unsafe studio/ entry)
  let initialized = false;
  try { initialized = directoryStatus().initialized; } catch {}
  // Only a studio.yaml/yml that now exists means a concurrent Init won; a starter-file collision does not.
  if (initialized) return exposed(409, "Studio is already initialized.");
  const collision = /^Expected a directory at (studio(?:[\\/][\w.-]+)*)\.$/.exec(error?.message ?? "")?.[1];
  if (collision) {
    return exposed(409, `Could not create Studio: ${collision.replaceAll("\\", "/")} is a file, not a folder. Move it aside, then retry.`);
  }
  if (error?.code === "EEXIST" || error?.code === "ENOTDIR") {
    return exposed(409, "Could not create Studio: a starter path inside studio/ is taken by something that is not a file. Move it aside, then retry.");
  }
  const reason = INIT_WRITE_REASONS[error?.code];
  if (reason) return exposed(500, `Could not create studio/ in this Squad's main checkout: ${reason}. Check that the folder is writable, then retry.`);
  console.error("[storybook] studio init failed:", error);
  return exposed(500, "Could not create studio/ in this Squad's main checkout. Retry; if it keeps failing, check the VibeSquad server log.");
}

// Git's numstat misses same-length edits to dirty files. Sample metadata only,
// including untracked files, replacements and creation of the studio directory.
// Bound the watch independently of the loader and never descend through links.
async function signature(root) {
  const hash = createHash("sha256");
  let remaining = MAX_WATCH_ENTRIES;
  async function visit(file, depth) {
    if (--remaining < 0 || depth > 32) fail(413, "studio watch limit exceeded");
    try {
      const stat = await fs.promises.lstat(file, { bigint: true });
      hash.update(JSON.stringify([file, String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)]));
      if (!stat.isDirectory()) return;
      const dir = await fs.promises.opendir(file);
      for await (const entry of dir) await visit(path.join(file, entry.name), depth + 1);
    } catch (error) {
      // Let the loader report unreadable subtrees and keep watching siblings.
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      hash.update(JSON.stringify([file, error.code]));
    }
  }
  try {
    await visit(root, 0);
    return hash.digest("hex");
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
  const promise = (async () => {
    const index = await studioAdapter.load({ repo, squad: key });
    const findings = await runChecks(index, studioAdapter);
    return { index, findings };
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

function questStepNode(index, id) {
  const [parent, slug] = id.split("#");
  if (!slug) return;
  const quest = index.symbols[parent];
  if (quest?.kind !== "quest") return;
  const step = quest.data.steps.findIndex(item => item.id === slug);
  if (step < 0) return;
  return {
    id, kind: "quest-step", recordKind: "quest", parent, data: quest.data.steps[step],
    location: { ...quest.location, pointer: "/steps/" + step }, deleted: quest.deleted,
  };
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
  const directoryStatus = () => {
    const directory = fs.lstatSync(root, { throwIfNoEntry: false });
    if (directory && !directory.isDirectory()) fail(409, "unsafe studio directory");
    const present = Boolean(directory);
    // Only a regular config file counts: the loader cannot read a directory or link named studio.yaml.
    const configs = present ? ["studio.yaml", "studio.yml"].map(name =>
      ({ name, entry: fs.lstatSync(path.join(root, name), { throwIfNoEntry: false }) })).filter(({ entry }) => entry) : [];
    return {
      present,
      initialized: configs.some(({ entry }) => entry.isFile()),
      blockedConfig: configs.find(({ entry }) => !entry.isFile())?.name ?? null,
    };
  };
  if (action === "status") return { present: directoryStatus().present };
  if (action === "init") {
    const status = directoryStatus();
    if (status.initialized) fail(409, "Studio is already initialized.");
    if (status.blockedConfig) {
      throw exposed(409, `Could not create Studio: studio/${status.blockedConfig} is not a regular file. Move it aside, then retry.`);
    }
    if (signal.aborted) return;
    try {
      return await initStudio(repo);
    } catch (error) {
      throw initError(error, directoryStatus);
    }
  }
  if (action === "path") return { project: key, supported: false, steps: [] };

  const { seq, changed } = await gitWatch(root, since, { signature, signal });
  if (signal.aborted) return;
  const { initialized } = directoryStatus();
  if (since && !changed) return { seq, changed };
  const { index, findings } = await snapshot(repo, key, seq);
  const { truncated } = index;
  if (action === "index") return { seq, changed, truncated, initialized, index, findings };
  if (action === "findings") return { seq, truncated, findings };
  // A partial load retains diagnostics and records but has no reference graph.
  // Neither lookups nor dismissals can rely on the resulting finding set.
  if (truncated) fail(409, index.errors[0].message);
  if (action === "node") {
    const related = findings.filter(f => f.subject.id === id);
    const node = index.symbols[id] ?? index.flags[id] ?? questFindingNode(index, related[0]) ?? questStepNode(index, id);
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
