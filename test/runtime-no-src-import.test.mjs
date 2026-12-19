// Runtime copy (server/sync-runtime.mjs TRACKED_ENTRIES) has no src/: nothing under server/, runner/, cli/ may import it.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, mkdirSync, cpSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TRACKED_ENTRIES } from "../server/sync-runtime.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXT = /\.(mjs|js|cjs|ts|mts)$/;
function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (EXT.test(e.name)) out.push(p);
  }
  return out;
}
test("no server/, runner/ or cli/ file imports from src/", () => {
  const bad = [];
  const re = /(?:from\s*|import\s*\(\s*|import\s+|require\s*\(\s*)["'](\.\.?\/(?:\.\.\/)*src\/[^"']*)["']/g;
  for (const d of ["server", "runner", "cli"]) {
    if (!existsSync(path.join(root, d))) continue;
    for (const f of walk(path.join(root, d))) {
      const s = readFileSync(f, "utf8");
      for (const m of s.matchAll(re)) {
        if (path.resolve(path.dirname(f), m[1]).startsWith(path.join(root, "src") + path.sep)) bad.push(`${path.relative(root, f)} -> ${m[1]}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});
test("server/mock-artifacts.mjs loads from a runtime-shaped copy (TRACKED_ENTRIES only, no src/)", () => {
  const tmp = path.join(process.env.TMPDIR || "/tmp", `rt-shape-${process.pid}`);
  mkdirSync(tmp, { recursive: true });
  for (const e of TRACKED_ENTRIES) { if (!existsSync(path.join(root, e))) continue; mkdirSync(path.dirname(path.join(tmp, e)), { recursive: true }); cpSync(path.join(root, e), path.join(tmp, e), { recursive: true, filter: s => !s.includes("node_modules") }); }
  assert.ok(TRACKED_ENTRIES.includes("server") && !TRACKED_ENTRIES.includes("src"));
  const out = execFileSync(process.execPath, ["--input-type=module", "-e",
    `const m = await import(${JSON.stringify(path.join(tmp, "server/mock-artifacts.mjs"))}); console.log(typeof m.writeMockPin)`], { encoding: "utf8" });
  assert.equal(out.trim(), "function");
});
