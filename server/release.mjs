import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseRefusal } from "./release-gate.mjs";
import { REVIEW_SUMMARY } from "./release-review.mjs";
import {
  buildScopeManifest, enforceReleaseFreeze, recordedScopeHash, renderScopeSection, runProtectedMomentsGate,
  scopeManifestName, scopeManifestPathFor, verifyScopeManifest,
} from "./release-scope.mjs";
import { detachUpdaterKeyPassword, readCredentialOrThrow, resolveUpdaterKeyPassword, withoutUpdaterKeyPassword } from "./secrets.mjs";

const rootDir = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

/**
 * Next beta version. `stableReleased(base)` says whether `v<base>` already shipped as stable: then the next
 * beta moves to the next patch (0.1.1 shipped → 0.1.2-beta.1), because semver ranks 0.1.1-beta.N *below*
 * 0.1.1 and nobody on 0.1.1 would ever be offered it (docs/PLAN_BUGS_BATCH1.md block 0d).
 */
export function computeNextBetaVersion(currentVersion, { stableReleased = () => false } = {}) {
  const clean = String(currentVersion || "0.1.1").trim().replace(/^v/, "");
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/);
  if (!m) {
    return `${clean.split("-")[0]}-beta.1`;
  }
  const base = `${m[1]}.${m[2]}.${m[3]}`;
  if (stableReleased(base)) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}-beta.1`;
  const n = m[4] ? Number(m[4]) + 1 : 1;
  return `${base}-beta.${n}`;
}

/** True when tag v<base> exists on origin (a shipped stable). */
export function stableTagExists(base, cwd = rootDir) {
  try {
    return execFileSync("git", ["ls-remote", "--tags", "origin", `refs/tags/v${base}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().length > 0;
  } catch {
    return false;
  }
}

export function computeStableVersion(currentVersion, explicitVersion) {
  if (explicitVersion) {
    return String(explicitVersion).trim().replace(/^v/, "").split("-")[0];
  }
  return String(currentVersion || "0.1.1").trim().replace(/^v/, "").split("-")[0];
}

export function syncVersionFiles(dir, newVersion) {
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = newVersion;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

  const tauriConfPath = join(dir, "src-tauri", "tauri.conf.json");
  const tauriConf = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  tauriConf.version = newVersion;
  writeFileSync(tauriConfPath, JSON.stringify(tauriConf, null, 2) + "\n");

  const tauriAndroidConfPath = join(dir, "src-tauri", "tauri.android.conf.json");
  if (existsSync(tauriAndroidConfPath)) {
    const tauriAndroidConf = JSON.parse(readFileSync(tauriAndroidConfPath, "utf8"));
    tauriAndroidConf.version = newVersion;
    writeFileSync(tauriAndroidConfPath, JSON.stringify(tauriAndroidConf, null, 2) + "\n");
  }

  const cargoPath = join(dir, "src-tauri", "Cargo.toml");
  const cargoRaw = readFileSync(cargoPath, "utf8");
  const updatedCargo = cargoRaw.replace(/^(version\s*=\s*")[^"]+(")/m, `$1${newVersion}$2`);
  writeFileSync(cargoPath, updatedCargo);

  const crateName = cargoRaw.match(/^\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms)?.[1];
  const lockPath = join(dir, "src-tauri", "Cargo.lock");
  if (crateName && existsSync(lockPath)) {
    const lockRaw = readFileSync(lockPath, "utf8");
    const escaped = crateName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const entry = new RegExp(String.raw`(\[\[package\]\]\r?\nname = "${escaped}"\r?\nversion = ")[^"]+(")`);
    writeFileSync(lockPath, lockRaw.replace(entry, `$1${newVersion}$2`));
  }
}

/**
 * Thanks-to credit lines for release/updater notes, derived from CREDITS.md (the source of truth) so notes never drift
 * from it. Takes every "- Implemented ... — Thanks to ..." bullet in file order and strips markdown (** and backticks).
 * Throws when CREDITS.md is missing or yields no lines: never ship empty credits.
 */
export function parseCreditLines(markdown) {
  return String(markdown ?? "")
    .split(/\r?\n/)
    .map((line) => line.match(/^- (Implemented .+ — Thanks to .+)$/)?.[1])
    .filter(Boolean)
    .map((line) => line.replace(/\*\*/g, "").replace(/`/g, "").trim());
}

/**
 * Lines that mention "Thanks to" but miss the strict bullet form (hyphen/en dash, `*` bullet, bold "Implemented"...).
 * parseCreditLines would drop them silently, which loses a credit. Lines starting with a backtick are the format example.
 */
export function malformedCreditLines(markdown) {
  const bad = [];
  String(markdown ?? "").split(/\r?\n/).forEach((line, i) => {
    if (/Thanks to/i.test(line) && !/^`/.test(line.trim()) && !/^- Implemented .+ — Thanks to .+$/.test(line)) {
      bad.push({ line: i + 1, text: line.trim() });
    }
  });
  return bad;
}

/**
 * CREDITS.md keeps internal tags for maintainers; public notes must not. Pattern-based, deterministic:
 * parentheticals carrying an internal ref (idea-N) or a "credit retained" marker, and a trailing "; ..." clause
 * that points at a repo path (e.g. font file locations).
 */
export function publicCreditLine(line) {
  return String(line)
    .replace(/\s*\([^()]*\bidea-\d+[^()]*\)/gi, "")
    .replace(/\s*\([^()]*\bcredits?\s+retained\b[^()]*\)/gi, "")
    .replace(/\s*;[^;]*\b(?:public|server|src|docs|test|scripts)\/[\w./-]*\s*$/i, "")
    .replace(/\bidea-\d+\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function loadCreditLines(root = rootDir) {
  const path = join(root, "CREDITS.md");
  if (!existsSync(path)) throw new Error("release notes: CREDITS.md not found (credits are derived from it)");
  const raw = readFileSync(path, "utf8");
  // Fail closed (like missing/empty): a warning scrolls past in a publish, a dropped credit ships.
  const bad = malformedCreditLines(raw);
  if (bad.length) {
    throw new Error(
      `release notes: CREDITS.md has credit line(s) not in the form "- Implemented <feature> — Thanks to <Project> by <Author>" (em dash): ${bad.map((b) => `line ${b.line}`).join(", ")}`,
    );
  }
  const lines = parseCreditLines(raw).map(publicCreditLine);
  if (lines.length === 0) throw new Error("release notes: CREDITS.md has no 'Implemented ... Thanks to ...' lines");
  return lines;
}

export function defaultReleaseNotes(version, channel = "stable", root = rootDir) {
  const cleanVer = String(version || "0.2.0").trim().replace(/^v/, "");
  return [
    `VibeSquad v${cleanVer} (${channel})`,
    "",
    "### Community Accolades & Credits",
    ...loadCreditLines(root).map((line) => `- ${line}`),
  ].join("\n");
}

export const DEFAULT_RELEASE_REPO = process.env.VIBESQUAD_RELEASE_REPO || "Pizzarar/VibeSquad";

/**
 * Child env for the build stage (`build-desktop.mjs` -> `tauri build`, which signs updater artifacts itself
 * because tauri.conf.json sets createUpdaterArtifacts). Pass `password` from resolveUpdaterKeyPassword so a
 * Credential Manager password reaches the build; the env-only default is for callers that already resolved it.
 */
export function buildSigningEnv(baseEnv = process.env, keyPath = "", password = baseEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "") {
  return {
    ...baseEnv,
    ...(keyPath ? { TAURI_SIGNING_PRIVATE_KEY: keyPath, TAURI_SIGNING_PRIVATE_KEY_PATH: keyPath } : {}),
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
  };
}

/**
 * Child env for `tauri signer sign`. The key password travels ONLY as TAURI_SIGNING_PRIVATE_KEY_PASSWORD
 * (never argv, where it would show in process listings). Same resolver as the build stage
 * (resolveUpdaterKeyPassword: env var wins, else Credential Manager "vibesquad/updater-key").
 */
export function updaterSigningEnv(baseEnv = process.env, keyPath = "", deps = {}, password = resolveUpdaterKeyPassword({ env: baseEnv, ...deps })) {
  const env = buildSigningEnv({ ...baseEnv, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password }, keyPath);
  delete env.TAURI_SIGNING_PRIVATE_KEY;
  return env;
}

/** argv for `tauri signer sign` (no password, see updaterSigningEnv). */
export function signerSignArgs(tauriCliJs, keyPath, installerPath) {
  return [tauriCliJs, "signer", "sign", "-f", keyPath, installerPath];
}

export function ghReleaseArgs(subcommandArgs, repo = DEFAULT_RELEASE_REPO) {
  return ["release", ...subcommandArgs, "--repo", repo];
}

export function buildLatestJson({ version, channel, signature, repo = DEFAULT_RELEASE_REPO, pubDate = new Date().toISOString(), notes, android = true, root = rootDir }) {
  const cleanVer = String(version).trim().replace(/^v/, "");
  const tag = channel === "beta" ? "beta" : `v${cleanVer}`;
  const downloadUrl = `https://github.com/${repo}/releases/download/${tag}/VibeSquad-setup.exe`;
  const platforms = {
    "windows-x86_64": {
      signature: String(signature || "").trim(),
      url: downloadUrl,
    },
  };
  // Only advertise the APK when one was built for this version+commit (a dead link otherwise).
  if (android) platforms["android-aarch64"] = { url: `https://github.com/${repo}/releases/download/${tag}/VibeSquad.apk` };
  return {
    version: cleanVer,
    notes: notes || defaultReleaseNotes(cleanVer, channel, root),
    pub_date: pubDate,
    platforms,
  };
}

function resolveHeadCommit(exec, cwd) {
  return String(exec("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || "").trim();
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

/** Resolve any rev to the full commit sha (`git rev-parse --verify <c>^{commit}`). */
export function canonicalizeCommit(commit, exec = execFileSync, cwd = rootDir) {
  const c = String(commit || "").trim();
  if (FULL_SHA.test(c)) return c.toLowerCase();
  let out = "";
  try {
    out = String(exec("git", ["rev-parse", "--verify", `${c}^{commit}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || "").trim();
  } catch {
    // handled below
  }
  if (!out) throw new Error(`Cannot resolve commit "${c}" to a full sha.`);
  return out.toLowerCase();
}

function ghApiJson(path, exec, cwd) {
  return JSON.parse(String(exec("gh", ["api", path], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "null"));
}

/**
 * Commit the remote `repo` tag points at (annotated tags peeled), or "" when the tag does not exist (404).
 * Any other failure throws: the tag guard fails closed.
 */
export function resolveTagCommit(tag, exec, cwd, repo = DEFAULT_RELEASE_REPO) {
  let ref;
  try {
    ref = ghApiJson(`repos/${repo}/git/ref/tags/${tag}`, exec, cwd);
  } catch (err) {
    const text = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
    if (/404|not found/i.test(text)) return "";
    throw new Error(`Could not look up tag ${tag} on ${repo}: ${err?.message ?? err}`);
  }
  let obj = ref?.object;
  for (let depth = 0; obj && obj.type === "tag" && depth < 5; depth++) {
    obj = ghApiJson(`repos/${repo}/git/tags/${obj.sha}`, exec, cwd)?.object;
  }
  return String(obj?.sha || "").trim();
}

function repointBetaTag(exec, cwd, sha) {
  exec("git", ["tag", "-f", "beta", sha], { cwd, stdio: "inherit" });
  exec("git", ["push", "-f", "origin", "refs/tags/beta"], { cwd, stdio: "inherit" });
}

export function publishRelease({
  channel,
  targetVersion,
  assets = [],
  latestJsonPath,
  latestManifest,
  signature,
  android = true,
  cwd = rootDir,
  exec = execFileSync,
  targetCommit = "",
  repo = DEFAULT_RELEASE_REPO,
  writeManifest = (filePath, manifest) => writeFileSync(filePath, JSON.stringify(manifest, null, 2) + "\n"),
}) {
  const cleanVer = String(targetVersion).trim().replace(/^v/, "");
  // Notes read CREDITS.md from the repo being published (cwd) and can throw: compute every manifest before any side effect.
  const effectiveManifest = latestManifest || buildLatestJson({ version: cleanVer, channel, signature, android, root: cwd });
  const betaManifest = channel === "stable" ? buildLatestJson({ version: cleanVer, channel: "beta", signature, android, root: cwd }) : null;
  const tag = channel === "beta" ? "beta" : `v${cleanVer}`;
  const releaseTitle = channel === "beta" ? `VibeSquad Beta (${cleanVer})` : `VibeSquad v${cleanVer}`;

  const gh = (sub) => ghReleaseArgs(sub, repo);
  const headSha = resolveHeadCommit(exec, cwd);
  const expectedSha = targetCommit ? canonicalizeCommit(targetCommit, exec, cwd) : headSha;
  const versioned = /^v\d+\.\d+\.\d+/.test(tag);

  let tagExists = false;
  try {
    exec("gh", gh(["view", tag]), { cwd, stdio: "ignore" });
    tagExists = true;
  } catch {
    // no release yet
  }

  if (versioned) {
    // R7: never move or overwrite an existing version tag, whether or not a release object exists.
    const tagSha = resolveTagCommit(tag, exec, cwd, repo);
    if ((tagExists || tagSha) && (!expectedSha || !tagSha || tagSha !== expectedSha)) {
      throw new Error(
        `Refusing to overwrite existing versioned release tag ${tag}: tag points at ${tagSha || "<unresolved>"}, which does not match HEAD (${expectedSha || "<unresolved>"}). Bump the version or re-tag deliberately.`,
      );
    }
  }

  if (!tagExists) {
    const createArgs = gh(["create", tag, "--title", releaseTitle, "--notes", effectiveManifest.notes]);
    if (channel === "beta") createArgs.push("--prerelease");
    if (expectedSha) createArgs.push("--target", expectedSha);
    exec("gh", createArgs, { cwd, stdio: "inherit" });
  }

  if (tagExists) {
    if (tag === "beta") {
      repointBetaTag(exec, cwd, expectedSha);
    }
    exec("gh", gh(["edit", tag, "--title", releaseTitle, "--notes", effectiveManifest.notes]), { cwd, stdio: "inherit" });
  }

  exec("gh", gh(["upload", tag, ...assets, "--clobber"]), { cwd, stdio: "inherit" });
  console.log(`[release:${channel}] Published ${tag} with ${assets.length} asset(s).`);

  if (channel === "stable") {
    if (latestJsonPath) {
      writeManifest(latestJsonPath, betaManifest);
    }
    const betaTitle = `VibeSquad Beta (${cleanVer})`;
    let betaTagExists = false;
    try {
      exec("gh", gh(["view", "beta"]), { cwd, stdio: "ignore" });
      betaTagExists = true;
    } catch {
      exec("gh", [...gh(["create", "beta", "--prerelease", "--title", betaTitle, "--notes", betaManifest.notes]), ...(expectedSha ? ["--target", expectedSha] : [])], {
        cwd,
        stdio: "inherit",
      });
    }
    if (betaTagExists) {
      repointBetaTag(exec, cwd, expectedSha);
      exec("gh", gh(["edit", "beta", "--title", betaTitle, "--notes", betaManifest.notes]), {
        cwd,
        stdio: "inherit",
      });
    }
    exec("gh", gh(["upload", "beta", ...assets, "--clobber"]), { cwd, stdio: "inherit" });
    if (latestJsonPath) {
      writeManifest(latestJsonPath, effectiveManifest);
    }
    console.log(`[release:stable] Also synced rolling beta tag to v${cleanVer}.`);
  }
}


export const RELEASE_STAGES = ["stage", "build", "sign", "review", "publish"];

export const USAGE = `Usage:
  node server/release.mjs <stage|build|sign|review|publish> [--channel beta|stable] [--commit <sha>] [--version <v>] [--project <name>] [--repo <owner/repo>]
                          [--requester <who>] [--approval <ref>] [--changelog <text>] [--unsigned | --no-authenticode] [--with-android] [--scratch <dir>]
  node server/release.mjs --channel <beta|stable> [--stage-only] [--skip-build] [--commit <sha>] [--version <v>] [--with-android] ...
  node server/release.mjs --help | -h

A run needs a subcommand or an explicit --channel. Unknown flags are refused.`;

export class UsageError extends Error {}

export function parseArgs(argv) {
  const out = {
    help: false,
    channelExplicit: false,
    stage: "",
    channel: "beta",
    version: "",
    commit: "",
    project: "VibeSquad",
    repo: "",
    requester: "",
    approval: "",
    changelog: "",
    scratch: "",
    stageOnly: false,
    unsigned: false,
    noAuthenticode: false,
    skipBuild: false,
    withAndroid: false,
  };
  const valued = { "--channel": "channel", "--version": "version", "--commit": "commit", "--project": "project", "--repo": "repo", "--requester": "requester", "--approval": "approval", "--changelog": "changelog", "--scratch": "scratch" };
  if (argv.some((a) => a === "--help" || a === "-h")) {
    out.help = true;
    return out;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (i === 0 && RELEASE_STAGES.includes(a)) out.stage = a;
    else if (Object.hasOwn(valued, flag)) {
      const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (value === undefined || value === "") throw new UsageError(`${flag} needs a value.`);
      out[valued[flag]] = value;
      if (flag === "--channel") out.channelExplicit = true;
    }
    else if (a === "--stage-only") out.stageOnly = true;
    else if (a === "--unsigned") out.unsigned = true;
    else if (a === "--no-authenticode") out.noAuthenticode = true;
    else if (a === "--skip-build") out.skipBuild = true;
    else if (a === "--with-android") out.withAndroid = true;
    else throw new UsageError(`Unknown argument: ${a}`);
  }
  if (out.channelExplicit && out.channel !== "beta" && out.channel !== "stable") throw new UsageError(`--channel must be beta or stable, got "${out.channel}".`);
  if (!out.stage && !out.channelExplicit) throw new UsageError("Pass a subcommand (stage|build|sign|review|publish) or an explicit --channel; a bare run no longer defaults to beta.");
  if (out.unsigned && out.noAuthenticode) throw new UsageError("--unsigned and --no-authenticode cannot be combined: --unsigned is a test build, --no-authenticode an owner-approved release.");
  out.version = out.version.replace(/^v/, "");
  return out;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Refuse unless HEAD is the frozen commit and (optionally) no tracked file is modified. */
export function assertFrozenCommit({ commit, requireClean, exec = execFileSync, cwd = rootDir, scopeManifestPath = "", requireScope = false }) {
  if (!commit) throw new Error("--commit <sha> is required for this stage.");
  const want = canonicalizeCommit(commit, exec, cwd);
  const head = resolveHeadCommit(exec, cwd).toLowerCase();
  if (!head || head !== want) {
    throw new Error(`Refusing to release: HEAD is ${head || "<unresolved>"} but --commit is ${want}. Check out the frozen commit first.`);
  }
  if (requireClean) {
    // Untracked files count too (the desk builds from clean worktrees); .gitignore'd outputs such as dist-desktop do not show up.
    const dirty = String(exec("git", ["status", "--porcelain"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || "").trim();
    if (dirty) throw new Error(`Refusing to release from a dirty tree:\n${dirty}`);
  }
  if (scopeManifestPath && (requireScope || existsSync(scopeManifestPath))) {
    verifyScopeManifest({ manifestPath: scopeManifestPath, head, exec, cwd });
  }
  return head;
}

const ANDROID_MARKER = "android-build.json";
// Written by `build --unsigned`; the sign and publish stages refuse while it exists.
export const UNSIGNED_MARKER = "UNSIGNED";
// Written by `build --no-authenticode`: owner waiver, a real release without Authenticode (updater minisign only).
export const NO_AUTHENTICODE_MARKER = "NO-AUTHENTICODE";
const assertSigned = (distDir, stage) => {
  if (existsSync(join(distDir, UNSIGNED_MARKER))) throw new Error(`Refusing to ${stage}: dist-desktop/${UNSIGNED_MARKER} marks an --unsigned test build. Rebuild without --unsigned.`);
};

/** The APK ships only when this version+commit built it (marker written by the build stage). */
export function selectApk({ distDir, version, commit, exists = existsSync, read = (p) => readFileSync(p, "utf8") }) {
  const apk = join(distDir, "VibeSquad.apk");
  const markerPath = join(distDir, ANDROID_MARKER);
  if (!exists(apk) || !exists(markerPath)) return null;
  try {
    const marker = JSON.parse(read(markerPath));
    return marker.version === version && marker.commit === commit ? apk : null;
  } catch {
    return null;
  }
}

export function renderReleaseRecord(template, fields) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => String(fields[key] ?? "_pending_"));
}

const TABLE_ROWS = { version: "Version", channel: "Channel", commit: "Commit", requester: "Requester", approval: "Approval", releaseUrl: "Release URL" };
export const SECTIONS = {
  changelog: "## Changelog",
  audit: "## Audit",
  artifacts: "## Artifacts (SHA-256)",
  signature: "## Signature verification",
  review: "## Packaged review",
  scope: "## Scope manifest",
};

export function setSection(source, heading, body) {
  const text = source.replace(/\r\n/g, "\n");
  const start = text.indexOf(`${heading}\n`);
  if (start < 0) return source;
  const bodyStart = start + heading.length + 1;
  const next = text.indexOf("\n## ", bodyStart);
  const tail = next < 0 ? "" : `\n${text.slice(next + 1)}`;
  return `${text.slice(0, bodyStart)}\n${body}\n${tail}`;
}

/** Record file name: lowercase project (`VibeSquad` -> `vibesquad-0.4.0.md`, as tracked), so case-sensitive and
 * case-insensitive file systems both hit the same file (idea-1377). */
export function releaseRecordName(project, version) {
  return `${String(project).toLowerCase()}-${version}.md`;
}

/**
 * Create docs/releases/<project>-<version>.md (project lowercased, see releaseRecordName) from the template, or, when
 * it already exists, update only the fields the caller passed. Requester/Approval/Changelog and the Audit table
 * survive later stages.
 */
export function writeReleaseRecord({ dir = rootDir, project, repo, version, channel, commit, requester, approval, changelog, releaseUrl, artifacts, signature, review, scope, templatePath, outDir }) {
  const target = join(outDir || join(dir, "docs", "releases"), releaseRecordName(project, version));
  const artifactLines = artifacts?.length ? artifacts.map((a) => `- \`${a.name}\`: \`${a.sha256}\``).join("\n") : "";
  mkdirSync(resolve(target, ".."), { recursive: true });

  if (existsSync(target)) {
    let text = readFileSync(target, "utf8");
    const passed = { version, channel, commit, requester, approval, releaseUrl };
    for (const [key, value] of Object.entries(passed)) {
      if (!value) continue;
      text = text.replace(new RegExp(`^\\| ${TABLE_ROWS[key]} \\| .* \\|$`, "m"), () => `| ${TABLE_ROWS[key]} | ${value} |`);
    }
    if (changelog) text = setSection(text, SECTIONS.changelog, changelog);
    if (artifactLines) text = setSection(text, SECTIONS.artifacts, artifactLines);
    if (signature) text = setSection(text, SECTIONS.signature, signature);
    if (scope) {
      if (!/^## Scope manifest\r?$/m.test(text)) text = text.trimEnd() + "\n\n" + SECTIONS.scope;
      text = setSection(text.trimEnd() + "\n", SECTIONS.scope, scope);
    }
    if (review) {
      const updated = setSection(text, SECTIONS.review, review);
      text = updated === text && !text.replace(/\r\n/g, "\n").split("\n").includes(SECTIONS.review)
        ? `${text}\n${SECTIONS.review}\n\n${review}\n`
        : updated;
    }
    writeFileSync(target, text);
    return target;
  }

  const template = readFileSync(templatePath || join(dir, "docs", "releases", "TEMPLATE.md"), "utf8");
  writeFileSync(
    target,
    renderReleaseRecord(template, {
      project,
      repo,
      version,
      channel,
      commit,
      requester: requester || "_unknown_",
      approval: approval || "_pending_",
      changelog: changelog || "_none provided_",
      releaseUrl: releaseUrl || "_pending_",
      artifacts: artifactLines || "_pending (filled at publish)_",
      signature: signature || "_pending_",
      review: review || "_pending_",
      scope: scope || "_pending_",
    }),
  );
  return target;
}

function trackReleaseVersion({ action, project, version, commit, root, exec, env, warn }) {
  project = project.toLowerCase();
  // Keep protection refs immutable per build because GitHub's rolling beta tag moves with each publish.
  const label = action === "published" ? `v${version}` : `${version} candidate`;
  const value = action === "published" ? label : version;
  // A fixed ID makes retries safe and gives the Desk an exact repair command even if registration fails.
  const hash = createHash("sha256").update(JSON.stringify([project, commit, label])).digest("hex");
  const versionId = `pv_${hash.slice(0, 32)}`;
  try {
    exec(process.execPath, [join(root, "server", "release-versions.mjs"), action, project, commit, value, versionId], {
      cwd: root, env: withoutUpdaterKeyPassword(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { note: `Registered \`${label}\` as \`${versionId}\`.${action === "published" ? ` Protected by \`release:${label}\`.` : ""}` };
  } catch (error) {
    let detail = (error.stderr?.trim() || error.message).replace(/\s+/g, " ");
    for (const path of [homedir(), homedir().replaceAll("\\", "/")]) {
      if (path) detail = detail.replaceAll(path, "<home>");
    }
    const published = action === "published";
    const warning = `WARNING: failed to ${published ? "register/protect release" : "register candidate"} in playable-versions: ${detail}`;
    warn(warning);
    if (!published) return { note: warning, failed: true };
    const quote = (arg) => /^[a-zA-Z0-9._:-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
    const register = `vs version register --project ${quote(project)} --commit ${commit} --kind artifact --label ${quote(label)} --id ${versionId}`;
    const protect = `vs version protect ${versionId} --project ${quote(project)} --ref ${quote(`release:${label}`)}`;
    warn(`If the version is missing, register it first: ${register}\n${protect}`);
    return { note: `${warning}\n\nIf the version is missing, register it with \`${register}\`.\n\nProtect it with \`${protect}\`.`, failed: true };
  }
}

function writeVersionNote(record, heading, note) {
  let text = readFileSync(record, "utf8").replace(/\r\n/g, "\n").trimEnd();
  if (!text.split("\n").includes(heading)) text += `\n\n${heading}`;
  writeFileSync(record, setSection(`${text}\n`, heading, note));
}

export function runRelease(argv, { rootDir: root = rootDir, exec = execFileSync, env = process.env, log = console.log, warn = console.warn, resolveTauriCli = () => require.resolve("@tauri-apps/cli/tauri.js"), readSecret = readCredentialOrThrow } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) {
    log(USAGE);
    return { help: true };
  }
  if (opts.commit) opts.commit = canonicalizeCommit(opts.commit, exec, root);
  const channel = opts.channel === "stable" ? "stable" : "beta";
  const repo = opts.repo || DEFAULT_RELEASE_REPO;
  const subcommand = Boolean(opts.stage);
  const stages = subcommand ? [opts.stage] : opts.stageOnly ? ["stage", "build", "sign"] : ["stage", "build", "sign", "publish"];
  const readConf = () => JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  const distDir = join(root, "dist-desktop");
  const installerPath = join(distDir, "VibeSquad-setup.exe");
  const sigPath = `${installerPath}.sig`;
  const latestJsonPath = join(distDir, "latest.json");
  let commit = opts.commit;

  if (stages.includes("stage")) {
    const currentVersion = readConf().version || "0.1.1";
    const target = opts.version
      ? opts.version
      : channel === "beta"
        ? computeNextBetaVersion(currentVersion, { stableReleased: (base) => stableTagExists(base, root) })
        : computeStableVersion(currentVersion);
    log(`[release:${channel}] Setting version ${currentVersion} -> ${target}`);
    syncVersionFiles(root, target);
    opts.version = target;
    if (subcommand) {
      const recordCommit = commit || canonicalizeCommit(resolveHeadCommit(exec, root), exec, root);
      const manifest = buildScopeManifest({ project: opts.project, version: target, channel, frozenCommit: recordCommit, exec, cwd: root });
      const sidecarRelPath = `docs/releases/${scopeManifestName(opts.project, target)}`;
      mkdirSync(dirname(join(root, sidecarRelPath)), { recursive: true });
      writeFileSync(join(root, sidecarRelPath), manifest.json);
      const record = writeReleaseRecord({
        dir: root, project: opts.project, repo, version: target, channel, commit: recordCommit,
        requester: opts.requester, approval: opts.approval, changelog: opts.changelog,
        scope: renderScopeSection(manifest, sidecarRelPath),
      });
      const { note } = trackReleaseVersion({ action: "candidate", project: opts.project, version: target, commit: recordCommit, root, exec, env, warn });
      writeVersionNote(record, "## Playable release candidate", note);
      log(`[release:${channel}] Wrote release record ${record}`);
    }
  }

  if (!stages.some((s) => s !== "stage")) return { version: opts.version, channel };
  // Explicit build/sign/publish demand a frozen, clean commit. The legacy all-in-one run just bumped
  // version files itself, so its tree is dirty by design; it still pins to HEAD (or --commit if given).
  if (subcommand || commit) {
    commit = assertFrozenCommit({ commit, requireClean: subcommand, exec, cwd: root });
  } else {
    commit = canonicalizeCommit(resolveHeadCommit(exec, root), exec, root);
  }
  const targetVersion = readConf().version;
  if (opts.version && opts.version !== targetVersion) {
    throw new Error(`--version ${opts.version} does not match the staged version ${targetVersion}.`);
  }

  const defaultKeyPath = join(homedir(), ".tauri", "vibesquad-updater.key");
  const keyPath = env.TAURI_SIGNING_PRIVATE_KEY_PATH || defaultKeyPath;
  // Updater key password: resolved at most once per run, only when a stage needs it, never logged.
  let updaterKeyPw;
  const updaterKeyPassword = () => (updaterKeyPw ??= resolveUpdaterKeyPassword({ env, read: readSecret }));

  if (stages.includes("build") && !opts.skipBuild) {
    rmSync(join(distDir, ANDROID_MARKER), { force: true });
    const buildEnv = buildSigningEnv(env, keyPath, updaterKeyPassword());
    const signArgs = [];
    if (!opts.unsigned && !opts.noAuthenticode) {
      // Authenticode (tauri signCommand overlay) runs inside the build, before the minisign updater .sig below.
      try {
        exec(process.execPath, [join(root, "scripts", "sign-windows.mjs"), "--check"], { cwd: root, env: withoutUpdaterKeyPassword(env), stdio: "inherit" });
      } catch {
        throw new Error("Windows signing is not set up (see the sign-windows --check output above). Fix it, or pass --unsigned for a test build.");
      }
      signArgs.push("--config", join(root, "src-tauri", "tauri.release-sign.conf.json"));
    }
    exec(process.execPath, [join(root, "server", "build-desktop.mjs"), ...signArgs], { cwd: root, env: buildEnv, stdio: "inherit" });
    // Only a successful signed build clears the marker; a failed one leaves any earlier --unsigned artifacts marked.
    mkdirSync(distDir, { recursive: true });
    if (opts.unsigned) {
      writeFileSync(join(distDir, UNSIGNED_MARKER), "build --unsigned: not Authenticode-signed; never publish\n");
    } else {
      rmSync(join(distDir, UNSIGNED_MARKER), { force: true });
    }
    if (opts.noAuthenticode) {
      writeFileSync(join(distDir, NO_AUTHENTICODE_MARKER), "build --no-authenticode: owner waiver, updater-signed (minisign) only, no Authenticode\n");
    } else {
      rmSync(join(distDir, NO_AUTHENTICODE_MARKER), { force: true });
    }
    if (opts.withAndroid) {
      // Android (npm, Gradle, apksigner) never needs the updater key password: only tauri build / signer sign get it.
      exec(process.execPath, [join(root, "server", "build-android.mjs")], { cwd: root, env: withoutUpdaterKeyPassword(buildEnv), stdio: "inherit" });
      mkdirSync(distDir, { recursive: true });
      writeFileSync(join(distDir, ANDROID_MARKER), JSON.stringify({ version: targetVersion, commit }, null, 2) + "\n");
    }
  }

  if (stages.includes("sign")) {
    assertSigned(distDir, "sign");
    if (!env.TAURI_SIGNING_PRIVATE_KEY && !existsSync(keyPath)) {
      throw new Error(`Signing key not found at ${keyPath}. Run 'npx tauri signer generate -w ~/.tauri/vibesquad-updater.key' first.`);
    }
    mkdirSync(distDir, { recursive: true });
    if (!existsSync(sigPath) && existsSync(installerPath)) {
      const tauriCliJs = resolveTauriCli();
      exec(process.execPath, signerSignArgs(tauriCliJs, keyPath, installerPath), { cwd: root, env: updaterSigningEnv(env, keyPath, {}, updaterKeyPassword()), stdio: "inherit" });
    }
    if (!existsSync(sigPath)) throw new Error(`Signature file missing at ${sigPath}`);
    const manifest = buildLatestJson({ version: targetVersion, channel, signature: readFileSync(sigPath, "utf8").trim(), android: Boolean(selectApk({ distDir, version: targetVersion, commit })), root });
    writeFileSync(latestJsonPath, JSON.stringify(manifest, null, 2) + "\n");
    log(`[release:${channel}] Wrote signed ${latestJsonPath} for v${targetVersion}`);
  }

  if (stages.includes("review")) {
    assertSigned(distDir, "review");
    if (!existsSync(installerPath) || !existsSync(latestJsonPath)) {
      throw new Error("Nothing to review: build and sign the packaged installer first.");
    }
    try {
      exec(process.execPath, [join(root, "server", "release-review.mjs"), "--installer", installerPath, "--latest-json", latestJsonPath, "--version", targetVersion, "--channel", channel, "--commit", commit, "--project", opts.project, ...(opts.scratch ? ["--scratch", opts.scratch] : [])], { cwd: root, env: withoutUpdaterKeyPassword(env), stdio: "inherit" });
    } catch {
      throw new Error("Packaged review failed. See the review output and <scratch>/packet/review-packet.md.");
    }
    if (subcommand) {
      let summary;
      try {
        summary = JSON.parse(readFileSync(resolve(root, opts.scratch, "packet", REVIEW_SUMMARY), "utf8"));
      } catch {
        throw new Error("Packaged review did not produce a readable summary.");
      }
      if (summary.ok !== true || typeof summary.recordMarkdown !== "string" || !summary.recordMarkdown) {
        throw new Error("Packaged review summary does not record a passing result.");
      }
      writeReleaseRecord({ dir: root, project: opts.project, repo, version: targetVersion, channel, commit, review: summary.recordMarkdown });
      if (channel === "stable" && summary.ownerGoCard?.command) log(summary.ownerGoCard.command);
    }
  }

  if (stages.includes("publish")) {
    assertSigned(distDir, "publish");
    if (!existsSync(sigPath) || !existsSync(latestJsonPath)) throw new Error("Nothing to publish: run the sign stage first.");
    const signature = readFileSync(sigPath, "utf8").trim();
    const apk = selectApk({ distDir, version: targetVersion, commit });
    const latestManifest = buildLatestJson({ version: targetVersion, channel, signature, android: Boolean(apk), root });
    if (!apk && existsSync(join(distDir, "VibeSquad.apk"))) log(`[release:${channel}] Skipping VibeSquad.apk: not built for ${targetVersion}@${commit.slice(0, 7)}.`);
    const licenses = join(distDir, "THIRD-PARTY-LICENSES.txt");
    const assets = [installerPath, sigPath, latestJsonPath, apk, licenses].filter((p) => p && existsSync(p));
    const scopeManifestPath = scopeManifestPathFor(root, opts.project, targetVersion);
    if (existsSync(scopeManifestPath) || recordedScopeHash(scopeManifestPath)) {
      assertFrozenCommit({ commit, requireClean: subcommand, exec, cwd: root, scopeManifestPath, requireScope: true });
      const scope = JSON.parse(readFileSync(scopeManifestPath, "utf8"));
      if (scope.project !== opts.project || scope.version !== targetVersion || scope.channel !== channel) {
        throw new Error("Scope manifest project, version or channel does not match publish target.");
      }
    } else {
      // Legacy releases have no sidecar, but the owner's live freeze still applies.
      enforceReleaseFreeze({ project: opts.project, version: targetVersion, head: commit, exec, cwd: root });
    }
    const gate = runProtectedMomentsGate({ project: opts.project, candidatePath: root, versionId: targetVersion, log });
    if (!gate.ok) throw new Error("Refusing to publish: protected assertions failed.");
    publishRelease({ channel, targetVersion, assets, latestJsonPath, latestManifest, signature, android: Boolean(apk), cwd: root, exec, targetCommit: commit, repo });
    const tracked = trackReleaseVersion({ action: "published", project: opts.project, version: targetVersion, commit, root, exec, env, warn });
    const tag = channel === "beta" ? "beta" : `v${targetVersion}`;
    const recordFields = { dir: root, project: opts.project, repo, version: targetVersion, channel, commit,
      releaseUrl: `https://github.com/${repo}/releases/tag/${tag}` };
    let record;
    if (subcommand) {
      record = writeReleaseRecord({
        ...recordFields,
        requester: opts.requester,
        approval: opts.approval,
        changelog: opts.changelog,
        artifacts: assets.filter((p) => !p.endsWith("latest.json")).map((p) => ({ name: p.split(/[\\/]/).pop(), sha256: sha256(p) })),
        signature: `Signature file \`VibeSquad-setup.exe.sig\` present and embedded in latest.json (not cryptographically re-verified by this script).${existsSync(join(distDir, NO_AUTHENTICODE_MARKER)) ? "\nWindows: updater-signed (minisign) only, no Authenticode (owner waiver)" : ""}`,
      });
      log(`[release:${channel}] Updated release record ${record}`);
    }
    try {
      if (record || tracked.failed) {
        writeVersionNote(record ?? writeReleaseRecord(recordFields), "## Playable published release", tracked.note);
      }
    } catch (error) {
      warn(`WARNING: failed to write playable-versions status to the release record: ${error.message}`);
    }
  }
  return { version: targetVersion, channel, commit };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  // R10 gate (model-agnostic-ops B4): an agent outside the Release Desk lane never runs this, whatever its provider.
  const refused = releaseRefusal(process.env, "server/release.mjs");
  if (refused) {
    console.error(refused);
    process.exit(3);
  }
  // Validate arguments before any side effect (env detach, version bump, git, signing).
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  // git/gh children here inherit process.env: take the updater key password out of it first. runRelease gets the
  // snapshot and hands the password only to tauri build (build-desktop.mjs) and tauri signer sign.
  const env = detachUpdaterKeyPassword();
  runRelease(process.argv.slice(2), { env });
}
