// Generates public/THIRD-PARTY-LICENSES.txt deterministically from package-lock.json,
// src-tauri/Cargo.lock, and server/cargo-licenses.json.
// Fails if a production npm package has a license outside the permissive allowlist.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const defaultRootDir = resolve(import.meta.dirname, "..");
const rootDir = process.env.VIBESQUAD_LICENSES_ROOT ? resolve(process.env.VIBESQUAD_LICENSES_ROOT) : defaultRootDir;
const commonRootDir = (() => {
  if (rootDir !== defaultRootDir) return null;
  try {
    const commonGitDir = execFileSync("git", ["-C", rootDir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return commonGitDir ? dirname(commonGitDir) : null;
  } catch {
    return null;
  }
})();

// Tests point this elsewhere; the default is the tracked file.
const outFile = process.env.VIBESQUAD_LICENSES_OUT || join(rootDir, "public", "THIRD-PARTY-LICENSES.txt");
const refreshCargo = process.argv.includes("--refresh-cargo-licenses");

const ALLOWED = new Set([
  "MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "BlueOak-1.0.0", "CC0-1.0",
  "Unlicense", "MPL-2.0", "Unicode-3.0", "Unicode-DFS-2016", "Zlib", "CC-BY-4.0", "OFL-1.1", "Python-2.0",
]);

// Packages that ship no license metadata of their own (none today).
const EXPLICIT = {};

// Codepoint order (not localeCompare: ICU/locale-dependent order).
const compareStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const readText = (file) =>
  readFileSync(file, "utf8")
    .replace(/\r\n/g, "\n")
    .replace(/\s*<[^<>\s]+@[^<>\s]+>/g, "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "")
    .trim();
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function licenseOf(pkg) {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license?.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type ?? l).join(" OR ");
  return "";
}

function isAllowed(expr) {
  const clean = expr.replace(/[()]/g, " ").trim();
  if (!clean) return false;
  if (/\bOR\b/.test(clean)) return clean.split(/\s+OR\s+/).some((p) => isAllowed(p));
  return clean.split(/\s+AND\s+/).every((p) => ALLOWED.has(p.trim()));
}

function packageNameFromLockPath(pkgPath, entry) {
  if (entry?.name) return entry.name;
  const idx = pkgPath.lastIndexOf("node_modules/");
  return idx >= 0 ? pkgPath.slice(idx + "node_modules/".length) : pkgPath;
}

/** Locate an installed non-optional package directory for reading LICENSE/NOTICE texts. */
function findInstalledPackageDir(pkgPath, name) {
  const candidates = [];
  if (!pkgPath.includes("node_modules/")) {
    candidates.push(join(rootDir, pkgPath));
  } else {
    candidates.push(join(rootDir, pkgPath), join(rootDir, "node_modules", name));
    if (commonRootDir && commonRootDir !== rootDir) {
      candidates.push(join(commonRootDir, pkgPath), join(commonRootDir, "node_modules", name));
    }
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "package.json"))) return candidate;
  }
  return null;
}

/**
 * Derive the production npm package set from package-lock.json, including optional
 * dependencies of every platform and deduplicating nested copies by name@version.
 * Optional packages never read node_modules so output is identical whether optional
 * platform dependencies are installed or absent.
 */
function collectNpm() {
  const lockPath = join(rootDir, "package-lock.json");
  if (!existsSync(lockPath)) {
    throw new Error(`generate-licenses: ${lockPath} not found`);
  }
  const lock = readJson(lockPath);
  const packages = lock.packages ?? {};
  const byKey = new Map(); // name@version -> { name, version, pkgPath, info, optional }

  for (const [pkgPath, entry] of Object.entries(packages)) {
    if (!pkgPath || !entry || entry.dev || entry.devOptional) continue;
    const targetPath = entry.link && entry.resolved ? entry.resolved : pkgPath;
    const info = entry.link && entry.resolved ? packages[entry.resolved] : entry;
    if (!info) continue;
    const name = packageNameFromLockPath(targetPath, info);
    const version = info.version;
    if (!name || !version) continue;
    const key = `${name}@${version}`;
    const optional = Boolean(entry.optional || info.optional);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { name, version, pkgPath: targetPath, info, optional });
    } else if (prev.optional && !optional) {
      byKey.set(key, { name, version, pkgPath: targetPath, info, optional: false });
    } else if (prev.optional === optional && compareStr(targetPath, prev.pkgPath) < 0) {
      byKey.set(key, { name, version, pkgPath: targetPath, info, optional });
    }
  }

  const out = [];
  for (const item of byKey.values()) {
    const dir = item.optional ? null : findInstalledPackageDir(item.pkgPath, item.name);
    if (!item.optional && !dir) {
      throw new Error(`generate-licenses: ${item.name}@${item.version} is not installed (run npm install)`);
    }
    const explicit = EXPLICIT[item.name];
    const license =
      explicit?.license ?? (licenseOf(item.info) || (dir ? licenseOf(readJson(join(dir, "package.json"))) : ""));
    if (!isAllowed(license)) {
      throw new Error(`generate-licenses: ${item.name}@${item.version} has unapproved license "${license || "none"}"`);
    }
    let licenseText = "";
    let notice = "";
    if (dir) {
      const files = readdirSync(dir).sort(compareStr);
      const licenseFile = files.find((f) => /^(licen[sc]e|copying)(\.|$)/i.test(f));
      const noticeFile = files.find((f) => /^notice(\.|$)/i.test(f));
      licenseText = licenseFile ? readText(join(dir, licenseFile)) : "";
      notice = noticeFile ? readText(join(dir, noticeFile)) : "";
    }
    out.push({
      name: item.name,
      version: item.version,
      license,
      copyright: explicit?.copyright ?? "",
      licenseText,
      notice,
    });
  }
  return out.sort((a, b) => compareStr(a.name, b.name) || compareStr(a.version, b.version));
}

function findCargoLicense(name, version, srcRoots) {
  for (const root of srcRoots) {
    const tomlPath = join(root, `${name}-${version}`, "Cargo.toml");
    if (existsSync(tomlPath)) {
      const m = readFileSync(tomlPath, "utf8").match(/^license\s*=\s*"([^"]+)"/m);
      if (m) return m[1];
    }
  }
  return "";
}

function loadCargoLicenseMap(file) {
  if (!existsSync(file)) return {};
  return readJson(file);
}

/**
 * Derive Rust crates from src-tauri/Cargo.lock plus the committed server/cargo-licenses.json
 * table, falling back to a deterministic name@version entry when no SPDX mapping exists.
 * Never reads ~/.cargo/registry/src during normal builds; pass --refresh-cargo-licenses
 * explicitly to update server/cargo-licenses.json from a local cargo cache.
 */
function collectCargo() {
  const lock = join(rootDir, "src-tauri", "Cargo.lock");
  if (!existsSync(lock)) return [];
  const mapPath = join(rootDir, "server", "cargo-licenses.json");
  const licenseMap = loadCargoLicenseMap(mapPath);

  let srcRoots = [];
  if (refreshCargo) {
    const cargoSrcBase = join(process.env.CARGO_HOME || join(homedir(), ".cargo"), "registry", "src");
    if (existsSync(cargoSrcBase)) {
      srcRoots = readdirSync(cargoSrcBase, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(cargoSrcBase, d.name))
        .sort(compareStr);
    }
  }

  const byKey = new Map();
  for (const block of readFileSync(lock, "utf8").replace(/\r\n/g, "\n").split(/\n\[\[package\]\]\n/).slice(1)) {
    const name = block.match(/^name = "(.+)"/m)?.[1];
    const version = block.match(/^version = "(.+)"/m)?.[1];
    if (name && version && name !== "vibesquad-desktop") {
      const key = `${name}@${version}`;
      if (!byKey.has(key)) {
        const lic = licenseMap[key] || (refreshCargo ? findCargoLicense(name, version, srcRoots) : "") || "";
        if (refreshCargo && lic) licenseMap[key] = lic;
        byKey.set(key, { name, version, lic });
      }
    }
  }

  if (refreshCargo) {
    const sorted = Object.fromEntries(
      Object.entries(licenseMap)
        .filter(([k]) => byKey.has(k))
        .sort((a, b) => compareStr(a[0], b[0])),
    );
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(mapPath, JSON.stringify(sorted, null, 2) + "\n");
  }

  return [...byKey.values()]
    .sort((a, b) => compareStr(a.name, b.name) || compareStr(a.version, b.version))
    .map((c) => (c.lic ? `${c.name}@${c.version}  ${c.lic}` : `${c.name}@${c.version}`));
}

function build() {
  const apache = readText(join(import.meta.dirname, "licenses", "Apache-2.0.txt"));
  const mit = readText(join(import.meta.dirname, "licenses", "MIT.txt"));
  const creditsPath = join(rootDir, "CREDITS.md");
  const credits = existsSync(creditsPath) ? readText(creditsPath) : "";
  const npm = collectNpm();
  const cargo = collectCargo();
  const bar = "=".repeat(78);
  const lines = [
    "VibeSquad - Third-Party Licenses",
    "",
    "VibeSquad works with Paseo. VibeSquad is licensed under the MIT License.",
    "This file lists the open-source software bundled with or required by VibeSquad.",
    "",
    ...(credits
      ? [
          bar,
          "Community Accolades & Plugin Credits (CREDITS.md)",
          bar,
          "",
          credits,
          "",
        ]
      : []),
    bar,
    "Paseo (the project VibeSquad's agent orchestration was originally built on) - Apache-2.0",
    "Copyright (c) 2025-present Mohamed Boudra",
    "No Paseo package is bundled in this release; the credit stays.",
    bar,
    "",
    bar,
    "Node.js LTS runtime (node.exe and npm) - MIT",
    "Copyright Node.js contributors. All rights reserved.",
    "Bundled in the VibeSquad desktop installer (runtime/). npm and its dependencies carry their own permissive licenses.",
    bar,
    "",
    "Production npm packages",
    "-----------------------",
  ];
  for (const p of npm) lines.push(`${p.name}@${p.version}  ${p.license}${p.copyright ? `  ${p.copyright}` : ""}`);
  lines.push("", "Rust crates (src-tauri/Cargo.lock, desktop app only)", "----------------------------------------------------");
  lines.push(cargo.length ? cargo.join("\n") : "(none)");
  const notices = npm.filter((p) => p.notice);
  if (notices.length) {
    lines.push("", bar, "NOTICE files", bar);
    for (const p of notices) lines.push("", `--- ${p.name}@${p.version} ---`, p.notice);
  }
  lines.push("", bar, "Package license files", bar);
  for (const p of npm) if (p.licenseText) lines.push("", `--- ${p.name}@${p.version} (${p.license}) ---`, p.licenseText);
  lines.push("", bar, "Apache License 2.0 (full text)", bar, "", apache);
  lines.push("", bar, "MIT License (template text)", bar, "", mit, "");
  return lines.join("\n");
}

const text = build();
const targets = [outFile];
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(targets[0], text);
if (!process.env.VIBESQUAD_LICENSES_OUT && existsSync(join(rootDir, "dist"))) {
  copyFileSync(targets[0], join(rootDir, "dist", "THIRD-PARTY-LICENSES.txt"));
}
console.log(`[licenses] wrote ${targets[0]} (${text.length} bytes)`);
