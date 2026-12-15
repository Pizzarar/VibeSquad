import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { withFileLock } from "./file-lock.mjs";

export function isValidProjectSlug(project) {
  return typeof project === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(project)
    && !project.includes("..") && !project.endsWith(".");
}

export function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

export function parseObjectRef(ref) {
  if (typeof ref !== "string") return null;
  const split = ref.indexOf(":");
  if (split < 1) return null;
  const kind = ref.slice(0, split);
  const id = ref.slice(split + 1);
  if (!/^[a-z][a-z0-9-]*$/.test(kind) || !id.trim() || /[\r\n]/.test(id)) return null;
  return { kind, id };
}

export function isValidObjectRef(ref) {
  return parseObjectRef(ref) !== null;
}

export function isValidEvidenceId(id) {
  return typeof id === "string" && /^evd_[a-z0-9_-]{6,32}$/.test(id);
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function storeOptions({ homeDir, baseDir } = {}) {
  const home = homeDir || baseDir || process.env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad");
  return { homeDir: path.resolve(home) };
}

export function storePath(project, name, options) {
  if (!["versions", "judgments", "evidence"].includes(name)) fail("INVALID_STORE_PATH", "Unknown store");
  const { homeDir } = storeOptions(options);
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  const base = path.resolve(homeDir, "playable-versions");
  const dir = path.resolve(base, project);
  const file = path.join(dir, name + ".json");
  if (path.dirname(dir) !== base) fail("INVALID_PROJECT", "Project escapes playable-versions");
  for (const entry of [base, dir, file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail("INVALID_STORE_PATH", "Unexpected symlink in playable-versions");
    }
  }
  return file;
}

// Judgments and evidence both hold their own lock across version protection,
// atomic replacement, and post-commit cleanup. Always acquire the version lock last.
export function recordStore(name, validRecord) {
  function readDocument(project, opts) {
    const file = storePath(project, name, opts);
    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { schemaVersion: 1, project, [name]: [] };
      throw error;
    }
    const store = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (store?.schemaVersion !== 1 || store.project !== project || !Array.isArray(store[name])
      || !store[name].every(record => record?.project === project && validRecord(record))) {
      fail("INVALID_STORE", "Invalid " + name + " store");
    }
    return store;
  }

  function readStore(project, opts) {
    return readDocument(project, opts)[name];
  }

  function changeStore(project, options, mutate) {
    // Pin both stores to one root even if options change during contention.
    const opts = storeOptions(options);
    const file = storePath(project, name, opts);
    return withFileLock(file, lock => {
      const store = readDocument(project, opts);
      function commit() {
        const data = JSON.stringify(store, null, 2) + "\n";
        const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
        try {
          writeFileSync(tmp, data, { flag: "wx" });
          lock.assertOwned();
          renameSync(tmp, file);
        } catch (error) {
          if (error.code !== "EEXIST") rmSync(tmp, { force: true });
          throw error;
        }
      }
      return mutate(store[name], commit, opts, lock);
    });
  }

  return { readStore, changeStore };
}
