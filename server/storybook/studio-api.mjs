import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { addStorybookInboxCard } from "../inbox.mjs";
import { gitWatch } from "../git-watch.mjs";
import { MAX_ENTRIES, studioAdapter } from "./adapters/studio.mjs";
import { initStudio } from "../../cli/story.mjs";
import { runChecks } from "./checks/index.mjs";
import { findPath, PathError } from "./path.mjs";

export const STUDIO_ROUTE = /^\/api\/storybook\/([a-zA-Z0-9_-]{1,64})\/(index|node|findings|path|dismiss|send-to-lane|status|init)\/?$/;
const snapshots = new Map();
const MAX_SNAPSHOTS = 8;
// Allow both loader inventories (story and dismissals) plus the root.
const MAX_WATCH_ENTRIES = 2 * MAX_ENTRIES + 1;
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
// Metadata calls run with bounded concurrency; each directory digest combines its
// children in name order, so the result never depends on completion order.
const SIGNATURE_IO = 32;
// Scans and the loader share the filesystem threadpool; a scan during a build
// slows the build several times over. Hold the last value while a build for the
// root runs: a mid-build edit differs from it, so the next scan still reports it.
// A scan already in flight when a build starts stops at its next filesystem call
// or directory entry.
const building = new Map();
const lastSignature = new Map();
// Directory listings from the previous scan, keyed by root, then directory. A
// listing is reused only while the directory's inode, ctime and mtime match:
// creating, deleting or renaming an entry updates the directory's times. Listings
// read within SETTLED_MS of the directory's last change are never stored, so
// coarse timestamps (down to one second) cannot hide a second change in the same
// tick. Every entry is still charged against the budget, and every non-directory
// is still sampled, so in-place edits are seen. As a backstop for filesystems that
// skip directory times, listings older than REVALIDATE_MS are reread, at most
// REVALIDATE_PER_SCAN per scan so no single scan pays for the whole tree.
const SETTLED_MS = 1000;
const REVALIDATE_MS = 60_000;
const REVALIDATE_PER_SCAN = 512;
const listings = new Map();
const held = (root) => building.get(root) > 0 && lastSignature.has(root);
export const clearStudioCache = () => { snapshots.clear(); building.clear(); lastSignature.clear(); listings.clear(); };
// Test hooks: the signature walk, its scan budget, and the hold state.
export const studioWatchInternals = { signature: (root, limit) => scan(root, limit), signatureHeld: signature, building, lastSignature, listings };
const STOP = Symbol("studio-scan-held");
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
async function signature(root) {
  if (held(root)) return lastSignature.get(root);
  let value;
  try { value = await scan(root); } catch (error) {
    if (error !== STOP) throw error;
    return lastSignature.get(root);
  }
  lastSignature.set(root, value);
  if (lastSignature.size > 64) lastSignature.delete(lastSignature.keys().next().value);
  return value;
}

async function scan(root, limit = MAX_WATCH_ENTRIES) {
  let remaining = limit;
  let active = 0;
  const queue = [];
  const reuse = listings.get(root) ?? new Map();
  const next = new Map();
  const started = Date.now();
  let revalidated = 0;
  const slot = async (task) => {
    while (active >= SIGNATURE_IO) await new Promise((resolve) => queue.push(resolve));
    active++;
    try {
      if (held(root)) throw STOP;
      return await task();
    } finally { active--; queue.shift()?.(); }
  };
  const take = () => { if (--remaining < 0) fail(413, "studio watch limit exceeded"); };
  // Stream the listing: each entry is charged as it arrives, so a directory far
  // larger than the budget stops at the budget rather than being buffered first.
  const list = (file) => slot(async () => {
    const dir = await fs.promises.opendir(file);
    const found = [];
    try {
      for await (const entry of dir) {
        if (held(root)) throw STOP;
        take();
        const link = entry.isSymbolicLink();
        found.push({ name: entry.name, link, type: link ? "l" : entry.isDirectory() ? "d" : entry.isFile() ? "f" : "o" });
      }
    } finally { await dir.close().catch(() => {}); }
    return found;
  });
  async function visit(file, depth, link = false) {
    if (depth > 32) fail(413, "studio watch limit exceeded");
    try {
      const stat = await slot(() => fs.promises.lstat(file, { bigint: true }));
      const self = [file, String(stat.ino), String(stat.ctimeNs), String(stat.mtimeNs), String(stat.size)];
      // Symlinks and Windows junctions are leaves: their own metadata only, never the target.
      if (link || stat.isSymbolicLink() || !stat.isDirectory()) return digest(self);
      const key = self.join("\0");
      let cached = reuse.get(file);
      if (cached?.key !== key || (started - cached.at > REVALIDATE_MS && revalidated++ < REVALIDATE_PER_SCAN)) cached = null;
      let entries = cached?.entries;
      if (entries) {
        for (let i = 0; i < entries.length; i++) take();
      } else {
        const at = Date.now();
        entries = await list(file);
        entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const changed = Number(stat.ctimeMs > stat.mtimeMs ? stat.ctimeMs : stat.mtimeMs);
        if (at - changed > SETTLED_MS) cached = { key, entries, at };
      }
      if (cached) next.set(file, cached);
      const children = [];
      // Chunks keep pending promises bounded for very wide directories.
      for (let i = 0; i < entries.length; i += 256) {
        children.push(...await Promise.all(entries.slice(i, i + 256).map((e) => visit(path.join(file, e.name), depth + 1, e.link))));
      }
      return digest([self, children]);
    } catch (error) {
      // Let the loader report unreadable subtrees and keep watching siblings.
      if (!["EACCES", "EPERM"].includes(error.code)) throw error;
      return digest([file, error.code]);
    }
  }
  let value;
  try {
    take();
    value = await visit(root, 0);
  } catch (error) {
    if (error.code === "ENOENT") value = "missing"; else throw error;
  }
  listings.delete(root);
  listings.set(root, next);
  if (listings.size > 64) listings.delete(listings.keys().next().value);
  return value;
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
      // The loader reuses listings the last completed watch scan validated. An entry
      // created or removed after that scan changes the next scan's signature, so a
      // stale listing only ever delays a change to the following cursor, exactly like
      // an edit made during the build.
      const listed = (dir) => listings.get(root)?.get(dir)?.entries;
      const index = await studioAdapter.load({ repo, squad: key, mainResolved: true, listed });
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

const FINDING_ID = /^[0-9a-f]{40}$/;
const NODE_ID = /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*(?:#[a-z][a-z0-9_-]*)?$/;

const MAX_FLAG_PRESET = 2048;
// GET /path?to=<id>[&from=<id>][&flags=k=v,...]: one value each, IDs in the node grammar, a bounded preset.
function pathQuery(query) {
  const single = (name) => {
    const values = query.getAll(name);
    if (values.length > 1) fail(400, `specify ${name} at most once`);
    return values[0];
  };
  const to = single("to");
  const from = single("from");
  const flags = single("flags");
  if (typeof to !== "string" || to.length > 512 || !NODE_ID.test(to)) fail(400, "invalid path target");
  if (from !== undefined && (from.length > 512 || !NODE_ID.test(from))) fail(400, "invalid path start");
  if (flags !== undefined && flags.length > MAX_FLAG_PRESET) fail(400, `flag preset too long (max ${MAX_FLAG_PRESET} characters)`);
  return { to, from, flags };
}

function handoff(body) {
  const { laneId, nodeId, findingId } = body ?? {};
  if (typeof laneId !== "string" || !laneId.trim() || laneId.length > 256) fail(400, "laneId required");
  if (findingId !== undefined) {
    if (nodeId !== undefined || typeof findingId !== "string" || !FINDING_ID.test(findingId)) {
      fail(400, "specify exactly one valid nodeId or findingId");
    }
  } else if (typeof nodeId !== "string" || nodeId.length > 512 || !NODE_ID.test(nodeId)) {
    fail(400, "specify exactly one valid nodeId or findingId");
  }
  return { laneId, nodeId, findingId };
}

function dismissal(body) {
  const { id, reason } = body ?? {};
  if (typeof id !== "string" || !FINDING_ID.test(id)) fail(400, "invalid finding id");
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
    // JSON is YAML 1.2. Write a complete private file, then publish it with a hard
    // link: link() refuses an existing name (including links and dangling symlinks)
    // without touching it, and readers never see a partial record. A concurrent
    // request that loses the race gets 409 and the winner's file is intact.
    const body = JSON.stringify({ schemaVersion: 1, ...dismissed }) + "\n";
    const final = path.join(dir, id + ".yaml");
    const temp = path.join(dir, "." + id + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp");
    fs.writeFileSync(temp, body, { flag: "wx" });
    try {
      try { fs.linkSync(temp, final); } catch (error) {
        if (error.code === "EEXIST") fail(409, "dismissal already exists");
        // Filesystems without hard links: exclusive create still never overwrites.
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(error.code)) throw error;
        fs.writeFileSync(final, body, { flag: "wx" });
      }
    } finally { fs.rmSync(temp, { force: true }); }
    return { id, dismissed };
  } catch (error) {
    if (error.status) throw error;
    fail(409, error.code === "EEXIST" ? "dismissal already exists" : "cannot create dismissal");
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
  }
}

// Quest steps and outcomes live inside the quest record, while the graph
// stores their edges on the quest with a JSON Pointer. Resolve them by node ID.
function questNode(index, nodeId) {
  const [parent, slug, ...rest] = String(nodeId ?? "").split("#");
  const quest = index.symbols[parent];
  if (!slug || rest.length || quest?.kind !== "quest") return;
  for (const [group, kind] of [["steps", "quest-step"], ["outcomes", "quest-outcome"]]) {
    const i = quest.data?.[group]?.findIndex?.(item => item?.id === slug);
    if (i === undefined || i < 0) continue;
    const location = { file: quest.location.file, pointer: `/${group}/${i}` };
    return { id: nodeId, kind, recordKind: "quest", parent, data: quest.data[group][i], location, deleted: quest.deleted };
  }
}

// The main checkout from filesystem pointers alone: a request never spawns git.
// `.git` is a directory (main), or a file `gitdir: <dir>` whose optional
// `commondir` names the shared git dir; the main checkout holds that directory.
async function mainCheckout(repoPath) {
  const dot = path.join(repoPath, ".git");
  if ((await fs.promises.lstat(dot)).isDirectory()) return repoPath;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(dot, "utf8"))?.[1];
  if (!pointer) return;
  const gitdir = path.resolve(repoPath, pointer);
  const common = await fs.promises.readFile(path.join(gitdir, "commondir"), "utf8")
    .then((text) => path.resolve(gitdir, text.trim()), () => gitdir);
  return path.basename(common) === ".git" ? path.dirname(common) : undefined;
}

export async function studioRequest({ key, action, query, resolve, read, signal, rootDir, origin }) {
  const since = query.get("since");
  if (since !== null && (action !== "index" || !/^[a-z0-9]{1,48}:\d{1,16}$/.test(since))) fail(400, "invalid cursor");
  const id = query.get("id");
  if (action === "node" && (query.getAll("id").length !== 1 || id.length > 512 ||
      !NODE_ID.test(id))) fail(400, "invalid node id");
  if (action === "findings" && id !== null && (query.getAll("id").length !== 1 || !FINDING_ID.test(id))) {
    fail(400, "invalid finding id");
  }
  const walk = action === "path" ? pathQuery(query) : null;
  const input = action === "dismiss" ? dismissal(await read()) : null;
  const send = action === "send-to-lane" ? handoff(await read()) : null;
  const project = await resolve();
  if (!project) fail(404, "unknown studio project");
  const { repoPath } = project;
  const main = await mainCheckout(repoPath);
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
  // No debounce: the scoped poll bumps at most once per completed scan, so there is no event burst to coalesce.
  const { seq, changed } = await gitWatch(root, since, { signature, signal, debounceMs: 0 });
  if (signal.aborted) return;
  const { initialized } = directoryStatus();
  if (since && !changed) return { seq, changed };
  const { index, findings } = await snapshot(repo, key, seq);
  const { truncated } = index;
  if (action === "index") return { seq, changed, truncated, initialized, index, findings };
  if (action === "findings") {
    if (id === null) return { seq, truncated, findings };
    const finding = findings.find(f => f.id === id);
    if (!finding) fail(404, "unknown finding");
    return { seq, truncated, finding };
  }
  // A partial load retains diagnostics and records but has no reference graph.
  // Neither lookups nor dismissals can rely on the resulting finding set.
  if (truncated) fail(409, index.errors[0].message);
  if (walk) {
    // The same model backs `vs story path` and the Studio simulator's Jump to.
    try {
      return { project: key, seq, ...findPath(index, walk) };
    } catch (error) {
      if (error instanceof PathError) throw Object.assign(exposed(400, error.message), { pathCode: error.code });
      throw error;
    }
  }
  if (send) {
    const finding = send.findingId ? findings.find(f => f.id === send.findingId) : null;
    if (send.findingId && !finding) fail(404, "unknown finding");
    const nodeId = send.nodeId;
    const node = nodeId && (index.symbols[nodeId] ?? index.flags[nodeId] ?? questNode(index, nodeId));
    if (nodeId && !node) fail(404, "unknown node");
    const subject = finding?.subject ?? { id: node.id, kind: node.kind };
    const location = finding ? finding.location : node.location;
    // Use the exact Studio read endpoint so this URL works before a UI consumer is available.
    if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/.test(origin ?? "")) {
      fail(400, "invalid Storybook server origin");
    }
    let deepLink;
    try {
      const url = new URL(`/api/storybook/${key}/${finding ? "findings" : "node"}`, origin);
      url.searchParams.set("id", finding?.id ?? subject.id);
      deepLink = url.href;
    } catch {
      fail(400, "invalid Storybook server origin");
    }
    const handoff = await addStorybookInboxCard({
      project: key, laneId: send.laneId, subject, location, deepLink, finding: finding ?? null,
      label: node?.data?.title || node?.data?.name || subject.id,
    }, rootDir);
    return { ok: true, ...handoff };
  }
  if (action === "node") {
    const related = findings.filter(f => f.subject.id === id);
    const node = index.symbols[id] ?? index.flags[id] ?? questNode(index, id);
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
