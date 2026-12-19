// One Chat W2-2 R6 (docs/lanes/studio-scheduler/W2_2_REBUILD.md §4 I5): the byte-preserving teams.json PATCH serializer
// in server/json-splice.mjs. Untouched rows keep their exact bytes when the registry has one top-level "teams" array
// and the row count is unchanged; otherwise the output is canonical; JSON.parse(out) always deep-equals `next`.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalRegistryText, registryPatchText, spliceTeamRows, teamRowSpans } from "../server/json-splice.mjs";
import { patchTeamsRegistryAsync } from "../server/teams-file.mjs";

// --- seeded generators -------------------------------------------------------------------------------------------
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hex4 = (c, upper) => { const h = c.toString(16).padStart(4, "0"); return upper ? h.toUpperCase() : h; };

// A JSON serializer with random (valid) whitespace, string escapes and number spellings, so rows are noncanonical.
function messySerializer(rnd) {
  const pick = a => a[Math.floor(rnd() * a.length)];
  const space = () => pick(["", " ", "  ", "\n", "\n  ", "\t", "\r\n    "]);
  const str = s => {
    let out = '"';
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (ch === '"') out += pick(['\\"', "\\u0022"]);
      else if (ch === "\\") out += pick(["\\\\", "\\u005c", "\\u005C"]);
      else if (ch === "/") out += pick(["/", "\\/"]);
      else if (c < 0x20) out += "\\u" + hex4(c, rnd() < 0.5);
      else if (c > 0xffff) {
        const hi = 0xd800 + ((c - 0x10000) >> 10), lo = 0xdc00 + ((c - 0x10000) & 0x3ff);
        out += rnd() < 0.5 ? ch : "\\u" + hex4(hi, rnd() < 0.5) + "\\u" + hex4(lo, rnd() < 0.5);
      } else out += rnd() < 0.3 ? "\\u" + hex4(c, rnd() < 0.5) : ch;
    }
    return out + '"';
  };
  const num = n => Number.isInteger(n) && rnd() < 0.3 ? pick([`${n}.0`, `${n}e0`, `${n}E+0`]) : String(n);
  const ser = v => {
    if (v === null || typeof v === "boolean") return String(v);
    if (typeof v === "number") return num(v);
    if (typeof v === "string") return str(v);
    if (Array.isArray(v)) return "[" + space() + v.map(ser).join(space() + "," + space()) + space() + "]";
    return "{" + space() + Object.entries(v).map(([k, x]) => str(k) + space() + ":" + space() + ser(x)).join("," + space()) + space() + "}";
  };
  return ser;
}

const NAMES = ["Plain", "Café ☕", "Zoë \"quoted\"", "back\\slash/path", "emoji 🚀 rocket", "tab\tand\nnewline", "teams", " sep"];
function randomRow(rnd, n) {
  const pick = a => a[Math.floor(rnd() * a.length)];
  const row = { id: `t${n}`, name: pick(NAMES) };
  if (rnd() < 0.7) row.lanes = Array.from({ length: Math.floor(rnd() * 3) }, (_, k) => ({ id: `l${k}`, ...(rnd() < 0.5 ? { controller: pick(["classic", "one-chat"]) } : {}) }));
  if (rnd() < 0.4) row.direction = { note: pick(NAMES), weight: Math.floor(rnd() * 100), nested: { teams: [1, 2] } };
  if (rnd() < 0.3) row.folder = "F";
  return row;
}

// --- unit: span scanner -----------------------------------------------------------------------------------------
test("I5 spans: plain and escaped top-level key both locate the array; nested teams keys are ignored", () => {
  for (const key of ['"teams"', '"te\\u0061ms"', '"\\u0074\\u0065\\u0061\\u006D\\u0073"']) {
    const text = `{ "a": {"teams": [9]}, ${key} : [ {"id":"x"} , {"id":"y"} ] }`;
    const spans = teamRowSpans(text);
    assert.ok(spans, key);
    assert.deepEqual(spans.map(([s, e]) => text.slice(s, e)), ['{"id":"x"}', '{"id":"y"}'], key);
    assert.equal(text.slice(...spans.array), '[ {"id":"x"} , {"id":"y"} ]', key);
  }
  // Duplicated "teams" (plain + escaped spelling) is two top-level teams arrays: no spans.
  assert.equal(teamRowSpans('{"teams":[],"te\\u0061ms":[]}'), null);
  assert.equal(teamRowSpans('{"teams":[],"teams":[]}'), null);
  assert.equal(teamRowSpans("[1]"), null);
  assert.equal(teamRowSpans('{"other":1}'), null);
});

// --- unit: the known open Low (escaped top-level key) ------------------------------------------------------------
test("I5 Low fix: an escaped \"te\\u0061ms\" key keeps untouched rows byte-identical", () => {
  const rowA = '{ "id" : "a",   "name": "Caf\\u00e9" }';
  const rowB = '{"id":"b","lanes":[ {"id":"l0"} ]}';
  const raw = `{\n  "te\\u0061ms": [\n    ${rowA},\n    ${rowB}\n  ]\n}\n`;
  const cur = JSON.parse(raw);
  const next = { ...cur, teams: [cur.teams[0], { ...cur.teams[1], lanes: [{ id: "l0", controller: "one-chat" }] }] };
  const out = spliceTeamRows(raw, cur.teams, next);
  assert.ok(out, "spliced, not canonical");
  assert.ok(out.includes(rowA), "untouched row keeps its bytes");
  assert.ok(out.includes('"te\\u0061ms"'), "escaped top-level key bytes kept");
  assert.deepEqual(JSON.parse(out), next);
});

test("I5: whitespace and Unicode-escape rows survive a PATCH of a sibling row", () => {
  const rowA = '{\t"id":"a" ,"name" : "\\u004a\\u00f6rg \\ud83d\\ude80 \\/ \\"q\\""\r\n}';
  const rowC = '{"id":"c","direction":{"w":1.0e0,"s":"\\u2028"}}';
  const raw = `{"leadFlagTokens":1,"teams":[${rowA},{"id":"b"},  ${rowC}],"folders":[]}`;
  const cur = JSON.parse(raw);
  const next = { ...cur, teams: [cur.teams[0], { id: "b", folder: "F" }, cur.teams[2]] };
  const out = registryPatchText(raw, cur.teams, next);
  assert.ok(out.includes(rowA) && out.includes(rowC), out);
  assert.ok(out.startsWith('{"leadFlagTokens":1,"teams":['), "bytes outside the array kept");
  assert.deepEqual(JSON.parse(out), next);
});

test("I5: a JSON-equal rebuilt row (not ===) still keeps its bytes", () => {
  const raw = '{"teams":[ {"id" : "a"} ,{"id":"b"}]}';
  const cur = JSON.parse(raw);
  const next = { teams: [{ id: "a" }, { id: "b", folder: "F" }] };
  const out = spliceTeamRows(raw, cur.teams, next);
  assert.ok(out.includes('{"id" : "a"}'));
  assert.deepEqual(JSON.parse(out), next);
});

test("I5: top-level fields change -> they are canonical, the teams array keeps its bytes", () => {
  const raw = '{"teams":[ {"id" :"a"},{"id":"b"} ]}';
  const cur = JSON.parse(raw);
  const next = { leadFlagTokens: 5, teams: [cur.teams[0], { id: "b", folder: "F" }], folders: [{ name: "F" }] };
  const out = spliceTeamRows(raw, cur.teams, next);
  assert.ok(out.includes('{"id" :"a"}'));
  assert.ok(out.startsWith('{\n  "leadFlagTokens": 5,\n  "teams": ['));
  assert.deepEqual(JSON.parse(out), next);
});

test("I5 fallback: row-count change, BOM, duplicate teams, bad text -> canonical", () => {
  const raw = '{"teams":[ {"id" :"a"} ]}';
  const cur = JSON.parse(raw);
  const grown = { teams: [cur.teams[0], { id: "b" }] };
  assert.equal(spliceTeamRows(raw, cur.teams, grown), undefined);
  assert.equal(registryPatchText(raw, cur.teams, grown), canonicalRegistryText(grown));
  const shrunk = { teams: [] };
  assert.equal(registryPatchText(raw, cur.teams, shrunk), canonicalRegistryText(shrunk));
  const same = { teams: [cur.teams[0]] };
  assert.equal(spliceTeamRows("﻿" + raw, cur.teams, same), undefined);
  assert.equal(spliceTeamRows('{"teams":[{"id":"z"}],"teams":[{"id" :"a"}]}', cur.teams, same), undefined);
  assert.equal(spliceTeamRows('{"teams":[{"id":"a"}', cur.teams, same), undefined);
  assert.equal(spliceTeamRows(undefined, cur.teams, same), undefined);
  // curTeams that do not match the raw bytes: the parse-back guard refuses the splice.
  assert.equal(spliceTeamRows('{"teams":[{"id":"q"}]}', [{ id: "a" }], { teams: [{ id: "a" }] }), undefined);
});

// --- property: random registry x random escapes/whitespace x random op ------------------------------------------
test("I5 property (seeded, 600 cases): untouched rows byte-identical or canonical; output parses to next", () => {
  let spliced = 0, canonical = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const rnd = mulberry32(seed);
    const ser = messySerializer(rnd);
    const n = 1 + Math.floor(rnd() * 5);
    const teams = Array.from({ length: n }, (_, k) => randomRow(rnd, k));
    const reg = { ...(rnd() < 0.5 ? { leadFlagTokens: 100 } : {}), teams, ...(rnd() < 0.5 ? { folders: [{ name: "F" }] } : {}) };
    const raw = ser(reg) + (rnd() < 0.5 ? "\n" : "");
    const cur = JSON.parse(raw);
    const nextTeams = [...cur.teams];
    const touched = new Set();
    for (let k = 0; k < n; k++) if (rnd() < 0.35) { nextTeams[k] = { ...nextTeams[k], folder: `G${seed}` }; touched.add(k); }
    const countChange = rnd() < 0.15;
    if (countChange) { if (rnd() < 0.5 || n === 1) nextTeams.push(randomRow(rnd, n)); else nextTeams.splice(Math.floor(rnd() * n), 1); }
    const next = { ...cur, ...(rnd() < 0.2 ? { leadAutoHandoffTokens: 7 } : {}), teams: nextTeams };
    const out = registryPatchText(raw, cur.teams, next);
    assert.deepEqual(JSON.parse(out), next, `seed ${seed}: parses to next`);
    if (countChange) {
      assert.equal(out, canonicalRegistryText(next), `seed ${seed}: row count changed -> canonical`);
      canonical++;
      continue;
    }
    const before = teamRowSpans(raw), after = teamRowSpans(out);
    assert.ok(before && after, `seed ${seed}: spans`);
    for (let k = 0; k < n; k++) {
      if (touched.has(k)) continue;
      assert.equal(out.slice(...after[k]), raw.slice(...before[k]), `seed ${seed}: row ${k} byte-identical`);
    }
    spliced++;
  }
  assert.ok(spliced > 400 && canonical > 40, `both branches exercised (spliced ${spliced}, canonical ${canonical})`);
});

// --- integration: the PATCH path in teams-file.mjs uses the splicer ----------------------------------------------
function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "json-splice-"));
  const old = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = dir;
  t.after(() => { process.env.VIBESQUAD_HOME = old; });
  return { dir, file: join(dir, "teams.json") };
}

test("I5 via patchTeamsRegistryAsync: setLaneController and setDirection keep sibling rows' bytes (escaped key, legacy defaults)", async t => {
  const { dir, file } = home(t);
  const rowB = '{ "id":"beta" ,\n      "name":"Caf\\u00e9 \\ud83d\\ude80",  "lanes":[{"id":"x"}] }';
  // Legacy file: escaped top-level key and no lead-token defaults, so the write also adds top-level fields.
  writeFileSync(file, `{"te\\u0061ms":[{"id":"alpha","lanes":[{"id":"art"}]},${rowB}]}`);
  let r = await patchTeamsRegistryAsync({ op: "setLaneController", teamId: "alpha", laneId: "art", controller: "one-chat" }, dir);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  let text = readFileSync(file, "utf8");
  assert.ok(text.includes(rowB), text);
  assert.equal(JSON.parse(text).teams[0].lanes[0].controller, "one-chat");
  r = await patchTeamsRegistryAsync({ op: "setDirection", teamId: "alpha", direction: { polishStopped: true } }, dir);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  text = readFileSync(file, "utf8");
  assert.ok(text.includes(rowB), text);
  assert.deepEqual(JSON.parse(text).teams[0].direction, { polishStopped: true });
});

test("I5 via patchTeamsRegistryAsync: a canonical registry round-trips byte-identically outside the touched row", async t => {
  const { dir, file } = home(t);
  const reg = { leadHandoffTokens: 1, leadFlagTokens: 1, leadAutoHandoffTokens: 2, leadHardCapTokens: 3,
    teams: [{ id: "alpha", lanes: [{ id: "art" }] }, { id: "beta", name: "Zoë" }] };
  writeFileSync(file, canonicalRegistryText(reg));
  const r = await patchTeamsRegistryAsync({ op: "setLaneController", teamId: "alpha", laneId: "art", controller: "classic" }, dir);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const expected = { ...reg, teams: [{ id: "alpha", lanes: [{ id: "art", controller: "classic" }] }, reg.teams[1]], folders: [] };
  const got = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(got.teams, expected.teams);
  assert.ok(readFileSync(file, "utf8").includes('    {\n      "id": "beta",\n      "name": "Zoë"\n    }'));
});
