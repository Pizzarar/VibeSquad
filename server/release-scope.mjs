import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isForbiddenRealHome, isForbiddenRepoTeams } from "./test-guard.mjs";

export function scopeManifestName(project, version) {
  return `${String(project).toLowerCase()}-${version}.scope.json`;
}

export function scopeManifestPathFor(root, project, version) {
  return join(root, "docs", "releases", scopeManifestName(project, version));
}

export function extractLanesFromSubjects(subjects) {
  const lanes = new Set();
  for (const subject of subjects) {
    for (const match of subject.matchAll(/\(@([a-z0-9][a-z0-9_-]*)\b/gi)) lanes.add("@" + match[1].toLowerCase());
  }
  return [...lanes].sort();
}

function git(exec, cwd, args) {
  return String(exec("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "").trimEnd();
}

export function findLastReleaseTag({ exec = execFileSync, cwd }) {
  try {
    return git(exec, cwd, ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]);
  } catch (error) {
    if (/No names found|No tags can describe|No annotated tags/i.test(error.stderr || error.message)) return "";
    throw error;
  }
}

export function listFirstParentMerges({ baseTag, ref = "HEAD", exec = execFileSync, cwd }) {
  const range = baseTag ? `${baseTag}..${ref}` : ref;
  const log = git(exec, cwd, ["log", "--first-parent", "--merges", "--format=%H%x1f%s", range]);
  return log.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, ...subject] = line.split("\x1f");
    return { sha, subject: subject.join("\x1f") };
  });
}

// Mirror teams-file.mjs lookup without its writer/runner dependencies (server-only release fixtures).
function teamsPath(cwd) {
  const override = process.env.VIBESQUAD_TEAMS_FILE;
  if (override && existsSync(override)) return resolve(override);
  const home = resolve(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"));
  const file = join(home, "teams.json");
  if (!process.env.VIBESQUAD_IGNORE_HOME_TEAMS && !isForbiddenRealHome(home) && existsSync(file)) return file;
  const local = join(cwd, "teams.json");
  if (!isForbiddenRepoTeams(local) && existsSync(local)) return local;
  return join(cwd, "teams.example.json");
}

function applicableFreeze(freeze, version) {
  if (freeze == null) return null;
  if (freeze.release && typeof freeze.release !== "string") throw new Error("Invalid releaseFreeze.release; needs owner go");
  if (freeze.release && freeze.release !== version) return null;
  const { commit, at, items = [], release = "" } = freeze;
  if (!commit || typeof commit !== "string" || !Array.isArray(items) || items.some((item) => typeof item !== "string")) {
    throw new Error("Invalid releaseFreeze; needs owner go");
  }
  return { commit, at, items, release };
}

export function readReleaseFreeze({ teamsJsonPath, teamId, version }) {
  if (!teamsJsonPath || !existsSync(teamsJsonPath)) return null;
  const { teams } = JSON.parse(readFileSync(teamsJsonPath, "utf8").replace(/^\uFEFF/, ""));
  const team = teams.find((t) => t.id.toLowerCase() === teamId.toLowerCase());
  return applicableFreeze(team?.direction?.releaseFreeze, version);
}

function outsideFreeze(sha) {
  throw new Error(`${sha} outside releaseFreeze; needs owner go`);
}

export function assertWithinReleaseFreeze({ releaseFreeze, head, mergesAfterFreeze = [] }) {
  if (!releaseFreeze || releaseFreeze.commit === head) return;
  if (!mergesAfterFreeze.length) outsideFreeze(head);
  const allowed = new Set(releaseFreeze.items || []);
  for (const { sha, subject } of mergesAfterFreeze) {
    const refs = subject.match(/(?<![\w@./:-])(?:idea-\d+|plan:[\w./-]+|decision:[\w-]+)(?![\w./-]|:\S)/g) || [];
    if (!refs.some((ref) => allowed.has(ref))) outsideFreeze(sha);
  }
}

// Merge-only logs hide direct commits and divergent bases. Check the full first-parent chain.
export function enforceReleaseFreeze({ project, version, head, releaseFreeze, exec = execFileSync, cwd = process.cwd() }) {
  const freeze = releaseFreeze == null
    ? readReleaseFreeze({ teamsJsonPath: teamsPath(cwd), teamId: project, version })
    : applicableFreeze(releaseFreeze, version);
  if (!freeze || freeze.commit === head) return freeze;
  if (!/^[a-f0-9]{7,40}$/i.test(freeze.commit)) outsideFreeze(head);
  let base;
  try {
    base = git(exec, cwd, ["rev-parse", "--verify", `${freeze.commit}^{commit}`]);
  } catch (cause) {
    throw new Error(`Cannot resolve ${freeze.commit}: outside releaseFreeze; needs owner go`, { cause });
  }
  if (base === head) return freeze;
  const history = git(exec, cwd, ["log", "--first-parent", "--format=%H%x1f%P%x1f%s", `${base}..${head}`]);
  let expected = head;
  const mergesAfterFreeze = history.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, parents, ...subject] = line.split("\x1f");
    if (sha !== expected || !parents?.includes(" ")) outsideFreeze(sha);
    expected = parents.split(" ")[0];
    return { sha, subject: subject.join("\x1f") };
  });
  if (expected !== base) outsideFreeze(head);
  assertWithinReleaseFreeze({ releaseFreeze: freeze, head, mergesAfterFreeze });
  return freeze;
}

// Subjects can quote host paths. Use fixed patterns, never the staging machine's home or cwd.
function publicSubject(subject) {
  return subject.replace(/(?:\b[a-z]:[\\/]|\\\\|\/(?:home|Users|root|tmp|private|var|mnt)\/)[^\s,;)]+/gi, "<host-path>");
}

// The owner's 'at' timestamp is metadata, not part of the scope.
export function canonicalManifestJson({ project, version, channel, frozenCommit, baseTag, merges, lanes, releaseFreeze }) {
  return JSON.stringify({
    schemaVersion: 1, project, version, channel, frozenCommit, baseTag,
    merges: merges.map(({ sha, subject }) => ({ sha, subject: publicSubject(subject) })),
    lanes,
    releaseFreeze: releaseFreeze ? {
      commit: releaseFreeze.commit, items: [...(releaseFreeze.items || [])].sort(), release: releaseFreeze.release || "",
    } : null,
  }, null, 2) + "\n";
}

const digest = (json) => createHash("sha256").update(json).digest("hex");

export function buildScopeManifest({ project, version, channel, frozenCommit, releaseFreeze = null, exec, cwd, baseTag = findLastReleaseTag({ exec, cwd }) }) {
  const freeze = enforceReleaseFreeze({ project, version, head: frozenCommit, releaseFreeze, exec, cwd });
  const merges = listFirstParentMerges({ baseTag, ref: frozenCommit, exec, cwd });
  const lanes = extractLanesFromSubjects(merges.map(({ subject }) => subject));
  const json = canonicalManifestJson({ project, version, channel, frozenCommit, baseTag, merges, lanes, releaseFreeze: freeze });
  return { payload: JSON.parse(json), json, sha256: digest(json) };
}

// A digest in the record also binds fields that cannot be derived from Git, such as the base tag.
export function recordedScopeHash(manifestPath) {
  if (!manifestPath.endsWith(".scope.json")) return null;
  const recordPath = manifestPath.slice(0, -".scope.json".length) + ".md";
  if (!existsSync(recordPath)) return null;
  const section = readFileSync(recordPath, "utf8").split(/^## Scope manifest\r?$/m)[1]?.split(/^## /m)[0];
  if (!section || section.trim() === "_pending_") return null;
  const hash = section.match(/^- manifestSha256: `([a-f0-9]{64})`\r?$/m)?.[1];
  if (!hash) throw new Error("Invalid manifestSha256 in release record.");
  return hash;
}

export function verifyScopeManifest({ manifestPath, head, releaseFreeze = null, exec, cwd }) {
  if (!existsSync(manifestPath)) throw new Error(`Missing scope manifest: ${manifestPath}`);
  const bytes = readFileSync(manifestPath);
  let stored;
  try {
    stored = JSON.parse(bytes);
  } catch (cause) {
    throw new Error("Invalid scope manifest JSON", { cause });
  }
  const { project, version, channel, baseTag, frozenCommit } = stored;
  if (![project, version, channel].every((field) => typeof field === "string" && field.length) ||
      typeof baseTag !== "string" || (baseTag && !/^v[0-9]/.test(baseTag)) || !Array.isArray(stored.merges)) {
    throw new Error("Invalid scope manifest");
  }
  const current = buildScopeManifest({ project, version, channel, baseTag, frozenCommit: head, releaseFreeze, exec, cwd });
  const storedSha256 = digest(bytes);
  if (frozenCommit !== head || storedSha256 !== current.sha256) {
    const before = new Set(stored.merges.map((m) => m.sha));
    const after = new Set(current.payload.merges.map((m) => m.sha));
    const added = [...after].filter((sha) => !before.has(sha));
    const removed = [...before].filter((sha) => !after.has(sha));
    throw new Error(`Scope drift: frozenCommit ${frozenCommit}, HEAD ${head}; manifestSha256 ${storedSha256} -> ${current.sha256}; added [${added}], removed [${removed}]`);
  }
  const recorded = recordedScopeHash(manifestPath);
  if (recorded && recorded !== storedSha256) {
    throw new Error(`Scope manifestSha256 differs from release record: ${recorded} -> ${storedSha256}`);
  }
  return current;
}

export function renderScopeSection({ payload, sha256 }, sidecarName) {
  const { frozenCommit, baseTag, merges, lanes, releaseFreeze } = payload;
  return [
    `- Frozen commit: \`${frozenCommit}\``,
    `- Base tag: ${baseTag || "none"}`,
    `- First-parent merges: ${merges.length}`,
    `- Lanes: ${lanes.join(", ") || "none"}`,
    `- releaseFreeze: ${releaseFreeze ? "enforced at " + releaseFreeze.commit : "none"}`,
    `- manifestSha256: \`${sha256}\``,
    `- Sidecar: \`${sidecarName}\``,
  ].join("\n");
}

export function runProtectedMomentsGate({ project, candidatePath, versionId, timeoutMs, runAssertions = null, log = console.log }) {
  // U5 owns blocking defaults, per-assertion timeouts and the aggregate verdict.
  if (runAssertions != null) return runAssertions({ project, candidatePath, versionId, timeoutMs });
  log("protected assertions: none registered (vj U5 pending)");
  return { ok: true, total: 0, passed: 0, failed: 0, skipped: 0, results: [], pending: "vj-u5" };
}
