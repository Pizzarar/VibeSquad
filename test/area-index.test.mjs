import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AREA_MAX, OPEN_UNITS_PER_AREA_MAX, areaIndex } from "../server/area-index.mjs";

const lane = (root, id, { spec, tasks } = {}) => {
  const d = join(root, "docs", "lanes", id);
  mkdirSync(d, { recursive: true });
  if (spec !== undefined) writeFileSync(join(d, "SPEC.md"), spec);
  if (tasks !== undefined) writeFileSync(join(d, "TASKS.json"), typeof tasks === "string" ? tasks : JSON.stringify(tasks));
  return d;
};
const cfg = (...ids) => ({ teams: [{ id: "site", lanes: ids.map(id => ({ id })) }] });
const root = () => mkdtempSync(join(tmpdir(), "area-"));

test("areas from fixture lanes: specs and open units only", () => {
  const r = root();
  lane(r, "art", { spec: "# art", tasks: { units: [{ id: "u1", status: "done", goal: "x" }, { id: "u2", status: "todo", goal: "y" }, { id: "u3", status: "blocked" }] } });
  lane(r, "ui", { spec: "# ui" });
  const out = areaIndex({ project: "site", baseDir: r, teamsConfig: cfg("art", "ui", "ghost") });
  assert.deepEqual(out.map(a => a.area), ["art", "ui"]);
  assert.deepEqual(out[0].specs, ["docs/lanes/art/SPEC.md"]);
  assert.deepEqual(out[0].openUnits.map(u => u.id), ["u2"]);
  assert.deepEqual(out[1].openUnits, []);
});

test("missing files, bad JSON, non-array registry paths never throw", () => {
  const r = root();
  lane(r, "bad", { tasks: "{nope" });
  lane(r, "ok", { spec: "s" });
  for (const teamsConfig of [undefined, null, { teams: "x" }, { teams: [null, { id: "site", lanes: "nope" }] }, { teams: [{ id: "site", lanes: [null, 5, { id: 7 }] }] }]) {
    assert.doesNotThrow(() => areaIndex({ project: "site", baseDir: r, teamsConfig }));
  }
  assert.deepEqual(areaIndex({ project: "site", baseDir: join(r, "missing"), teamsConfig: cfg("a") }), []);
  assert.deepEqual(areaIndex({}), []);
  assert.deepEqual(areaIndex({ project: "site", baseDir: r, teamsConfig: cfg() }).map(a => a.area), ["ok"]);
});

test("symlinked TASKS.json and SPEC.md refused", () => {
  const r = root(), outside = root();
  writeFileSync(join(outside, "t.json"), JSON.stringify({ units: [{ id: "x", status: "todo" }] }));
  writeFileSync(join(outside, "s.md"), "s");
  const d = lane(r, "evil");
  symlinkSync(join(outside, "t.json"), join(d, "TASKS.json"));
  symlinkSync(join(outside, "s.md"), join(d, "SPEC.md"));
  assert.deepEqual(areaIndex({ project: "site", baseDir: r, teamsConfig: cfg("evil") }), []);
});

test("caps areas at AREA_MAX and open units per area at OPEN_UNITS_PER_AREA_MAX", () => {
  const r = root();
  const ids = Array.from({ length: AREA_MAX + 5 }, (_, i) => `lane-${String(i).padStart(3, "0")}`);
  for (const id of ids) lane(r, id, { spec: `# ${id}` });
  const units = Array.from({ length: OPEN_UNITS_PER_AREA_MAX + 7 }, (_, i) => ({ id: `u${i}`, status: "todo", goal: `g${i}` }));
  lane(r, ids[0], { spec: `# ${ids[0]}`, tasks: { units } });
  const out = areaIndex({ project: "site", baseDir: r, teamsConfig: cfg(...ids) });
  assert.equal(out.length, AREA_MAX);
  assert.equal(out[0].area, ids[0]);
  assert.equal(out.at(-1).area, ids[AREA_MAX - 1]);
  assert.equal(out[0].openUnits.length, OPEN_UNITS_PER_AREA_MAX);
  assert.equal(out[0].openUnits[0].id, "u0");
  assert.equal(out[0].openUnits.at(-1).id, `u${OPEN_UNITS_PER_AREA_MAX - 1}`);
});

test("read-only: originals byte-unchanged and no fs writes at all", () => {
  const r = root();
  const d = lane(r, "art", { spec: "# art\n", tasks: { units: [{ id: "u", status: "todo" }] } });
  const before = [readFileSync(join(d, "SPEC.md")), readFileSync(join(d, "TASKS.json"))];
  const writes = [];
  const names = ["writeFileSync", "appendFileSync", "mkdirSync", "rmSync", "unlinkSync", "renameSync", "openSync", "copyFileSync", "rmdirSync", "symlinkSync", "chmodSync", "utimesSync", "truncateSync"];
  const orig = {};
  for (const n of names) {
    orig[n] = fs[n];
    fs[n] = (...a) => {
      // openSync is allowed only for read-only flags (numeric 0 = O_RDONLY, optionally with NONBLOCK/NOFOLLOW)
      if (n === "openSync" && (a[1] === undefined || (typeof a[1] === "number" && (a[1] & 3) === 0))) return orig[n](...a);
      writes.push(n);
      throw new Error(`write ${n}`);
    };
  }
  syncBuiltinESMExports();
  try {
    const out = areaIndex({ project: "site", baseDir: r, teamsConfig: cfg("art") });
    assert.equal(out.length, 1);
  } finally {
    for (const n of names) fs[n] = orig[n];
    syncBuiltinESMExports();
  }
  assert.deepEqual(writes, []);
  assert.deepEqual([readFileSync(join(d, "SPEC.md")), readFileSync(join(d, "TASKS.json"))], before);
});
