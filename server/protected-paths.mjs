import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { LOCAL_TOKEN_FILE } from "./local-token.mjs";
import { resolveSecretsDir } from "./secret-input.mjs";

export const isPathWithin = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

// Canonicalize the existing prefix even when the protected directory hasn't been created yet.
function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch (err) {
    const parent = dirname(path);
    if (err?.code !== "ENOENT" || parent === path) throw err;
    return join(canonicalPath(parent), relative(parent, path));
  }
}

/** Checks both configured spellings and filesystem aliases. Throws if a protected path cannot be verified. */
export function isProtectedPath(path, { scratchRoot, secretsDir } = {}) {
  path = resolve(path);
  const parts = path.toLowerCase().split(sep);
  if (parts.some((part) => part === ".git" || part === LOCAL_TOKEN_FILE || part.startsWith(".env"))) return true;

  const state = join(homedir(), ".vibesquad");
  const defaultScratch = join(state, "scratch");
  const allowedDefaultScratch = scratchRoot === defaultScratch && isPathWithin(defaultScratch, path);
  const contains = (root) => {
    const lex = resolve(root);
    return isPathWithin(lex, path) || isPathWithin(canonicalPath(lex), path);
  };
  if (contains(state) && !allowedDefaultScratch) return true;
  const customHome = process.env.VIBESQUAD_HOME;
  if (customHome && resolve(customHome) !== state && contains(customHome)) return true;
  return [
    join(state, "tls"),
    customHome && join(customHome, "tls"),
    join(homedir(), ".paseo"),
    join(homedir(), ".ssh"),
    resolveSecretsDir(),
    secretsDir,
  ].filter(Boolean).some(contains);
}
