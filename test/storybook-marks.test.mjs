// PLAN_STORYBOOK_V2 V6: owner marks into EFI docs/review/text_review.csv on a storybook/review-<date> branch.
import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs";
import path from "node:path";
import {
  pyRow, csvSafe, csvUnsafe, textHash, splitRecords, toObj, findRecord, parseNote, joinNote, markRow, applyMarks,
  listMarks, reviewBranch, marksFor, SHEET, lockKey, worktreeFor, runReviewTool, reviewPack, buildSafePythonEnv,
  rollbackWorktree, assertNoGitRedirections, assertSupportedRefFormat, readSheet,
  parseNulPaths, pendingRows, snapshotWorktreeFiles, statusEntries, snapshotIndexTree,
  writeStagedTx, recoverStagedTx, STAGED_TX_FILE,
  analyzeReviewMarks, applyCarriedMarks, ensureSession,
  clearBranchInspectCache, branchInspectCacheStats,
} from "../server/storybook/marks.mjs";
import { runGit, fetchRepo } from "../server/storybook/git-read.mjs";
import { scrubPaths } from "../server/storybook/api.mjs";
import { makeFakeRepo, git, FILES } from "./storybook-fake-repo.mjs";

const hasPython = spawnSync("python3", ["--version"]).status === 0;

test("pyRow matches Python csv.writer (QUOTE_MINIMAL, \\n)", { skip: !hasPython && "python3 missing" }, () => {
  const rows = [
    ["a", "b,c", 'say "hi"', "line1\nline2", "", " lead", "trail ", "ünï ✓", "'+5"],
    ["cr\ronly", "x", "", "", "=sum", "@me", "-1", "+2", "tab\tin"],
  ];
  const py = execFileSync("python3", ["-c",
    "import csv,io,json,sys\nb=io.StringIO(newline='')\nw=csv.writer(b,lineterminator='\\n')\nfor r in json.load(sys.stdin): w.writerow(r)\nsys.stdout.write(b.getvalue())"],
  { input: JSON.stringify(rows), encoding: "utf8" });
  assert.equal(rows.map(pyRow).join("\n") + "\n", py);
});

test("csvSafe / csvUnsafe / textHash mirror review_pack", () => {
  assert.equal(csvSafe("-5 HP"), "'-5 HP");
  assert.equal(csvSafe("ok"), "ok");
  assert.equal(csvUnsafe("'-5 HP"), "-5 HP");
  assert.equal(csvUnsafe("'quoted"), "'quoted");
  assert.equal(textHash("'-5 HP"), textHash("-5 HP"));
  assert.match(textHash("Doc frowns."), /^[0-9a-f]{64}$/);
  if (hasPython) {
    const py = execFileSync("python3", ["-c", "import hashlib,sys;print(hashlib.sha256(sys.stdin.read().encode('utf-8')).hexdigest())"], { input: "Bring thirty casings,\nand \"he'll\" know you.", encoding: "utf8" }).trim();
    assert.equal(textHash("Bring thirty casings,\nand \"he'll\" know you."), py);
  }
});

const HEADER = "group,source,file,line,data_path,id,current_text,where_seen,length_budget,tags,confidence,appendix,owner_rewrite,status,speaker,owner_note,reviewed_hash";
const DP = (...p) => `"${JSON.stringify(p).replace(/"/g, '""')}"`;
const SHEET_TEXT = "\ufeff" + [
  HEADER,
  `Screen: Armory,gd,scenes/armory/armory_view.gd,14,,,Build the Armory,armory page,none,,verify,,,STORY-TODO,,,`,
  `Trader questlines,data,data/questlines.json,12,${DP("questlines", "popper", "steps", 1, "story")},popper_2,"Bring thirty casings,\nand ""he'll"" know you.",quests,,,verify,,Bring me thirty clean casings.,DRAFT,Popper,keep it short,`,
  `Trader relations,data,data/trader_relations.json,5,${DP("traders", "doc", "lines", "wary")},,Doc frowns.,relations,,,verify,,,STORY-TODO,Doc,,`,
  `Systems,gd,systems/ContractSystem.gd,720,,,Deliver {qty} {item},contract_title,,,verify,,,STORY-TODO,,,`,
  `Screen: Raids,gd,scenes/raids/raid.gd,30,,,'-5 HP,raids page,,,verify,,,STORY-TODO,,,`,
  `Screen: Raids,gd,scenes/raids/raid.gd,40,,,Same text,raids page,,,verify,,,STORY-TODO,,,`,
  `Screen: Raids,gd,scenes/raids/raid.gd,50,,,Same text,raids page,,,verify,,,STORY-TODO,,,`,
].join("\n") + "\n";
const rowsOf = (text) => { const { header, records } = splitRecords(text); return records.map((r) => toObj(header, r.cells)); };
const T = {
  armory: { file: "scenes/armory/armory_view.gd", where_seen: "armory page", line: "14", seen: "Build the Armory" },
  story: { file: "data/questlines.json", data_path: JSON.stringify(["questlines", "popper", "steps", 1, "story"]), seen: "Bring thirty casings,\nand \"he'll\" know you." },
  wary: { file: "data/trader_relations.json", data_path: JSON.stringify(["traders", "doc", "lines", "wary"]), seen: "Doc frowns." },
  contract: { file: "systems/ContractSystem.gd", where_seen: "contract_title", line: "720", seen: "Deliver {qty} {item}" },
  hp: { file: "scenes/raids/raid.gd", where_seen: "raids page", line: "30", seen: "-5 HP" },
};

test("splitRecords parses quoted multi-line cells and keeps byte ranges", () => {
  const { bom, header, records } = splitRecords(SHEET_TEXT);
  assert.equal(bom, "\ufeff");
  assert.equal(header.length, 17);
  assert.equal(records.length, 7);
  assert.equal(toObj(header, records[1].cells).current_text, "Bring thirty casings,\nand \"he'll\" know you.");
  for (const r of records) assert.equal(r.cells.length, 17);
  // each untouched record re-serializes to its exact source bytes (the sheet was written by csv.writer)
  for (const r of records) assert.equal(pyRow(r.cells), SHEET_TEXT.slice(r.start, r.end));
  const crlf = SHEET_TEXT.replace(/\n(?=[A-Z])/g, "\r\n");
  assert.equal(splitRecords(crlf).records.length, 7);
});

test("findRecord: data rows by data_path, code rows by where_seen+text, line breaks ties", () => {
  const { header, records } = splitRecords(SHEET_TEXT);
  assert.equal(findRecord(header, records, T.story).index, 1);
  assert.equal(findRecord(header, records, { ...T.armory, line: "99" }).index, 0, "a moved code row is still found");
  assert.equal(findRecord(header, records, { file: "scenes/raids/raid.gd", where_seen: "raids page", line: "50", seen: "Same text" }).index, 6);
  assert.equal(findRecord(header, records, { file: "scenes/raids/raid.gd", where_seen: "raids page", line: "1", seen: "Same text" }).error, "ambiguous");
  assert.equal(findRecord(header, records, { ...T.armory, seen: "Changed" }).error, "not-found");
});

test("parseNote / joinNote keep contract segments apart", () => {
  const p = parseNote("too long | contract:d_a: fine | contract:k_b: wrong enemy");
  assert.equal(p.own, "too long");
  assert.deepEqual([...p.contracts], [["d_a", "fine"], ["k_b", "wrong enemy"]]);
  assert.equal(joinNote(p), "too long | contract:d_a: fine | contract:k_b: wrong enemy");
});

test("markRow ok / redo / edit / clear", () => {
  const row = rowsOf(SHEET_TEXT)[1];
  const ok = markRow(row, { action: "ok" });
  assert.equal(ok.status, "OWNER-OK");
  assert.equal(ok.reviewed_hash, textHash(row.current_text));
  assert.equal(ok.owner_rewrite, "Bring me thirty clean casings.", "OK approves the drafted rewrite");
  const redo = markRow(row, { action: "redo", note: "more grit | less words" });
  assert.equal(redo.status, "NEEDS-REWRITE");
  assert.equal(redo.reviewed_hash, "");
  assert.equal(redo.owner_note, "more grit; less words", "the note separator is escaped");
  assert.throws(() => markRow(row, { action: "redo", note: "  " }), /note/);
  const edit = markRow(row, { action: "edit", text: "-Thirty casings. Now." });
  assert.equal(edit.owner_rewrite, "'-Thirty casings. Now.", "owner_rewrite is csv_safe'd");
  assert.equal(edit.status, "OWNER-OK");
  assert.throws(() => markRow(row, { action: "edit", text: "" }), /text/);
  const same = markRow(rowsOf(SHEET_TEXT)[2], { action: "edit", text: "Doc frowns." });
  assert.equal(same.owner_rewrite, "", "editing to the same text is a plain OK");
  const cleared = markRow(ok, { action: "clear", base: row });
  assert.deepEqual([cleared.status, cleared.owner_rewrite, cleared.owner_note, cleared.reviewed_hash], ["DRAFT", "Bring me thirty clean casings.", "keep it short", ""]);
  assert.equal(markRow(ok, { action: "clear" }).status, "STORY-TODO");
});

test("contract notes merge into the template row without clobbering other notes", () => {
  let row = { ...rowsOf(SHEET_TEXT)[3], owner_note: "template reads stiff" };
  row = markRow(row, { action: "redo", note: "wrong verb", contract: "d_popper_scrap" });
  row = markRow(row, { action: "redo", note: "say hunt", contract: "k_popper_scav" });
  row = markRow(row, { action: "redo", note: "use 'bring'", contract: "d_popper_scrap" });
  assert.equal(row.owner_note, "template reads stiff | contract:d_popper_scrap: use 'bring' | contract:k_popper_scav: say hunt");
  assert.equal(row.status, "NEEDS-REWRITE");
  const ok = markRow(row, { action: "ok", contract: "k_popper_scav", note: "good now" });
  assert.match(ok.owner_note, /contract:k_popper_scav: good now/);
  assert.match(ok.owner_note, /^template reads stiff/);
});

test("V7 rn-e56176218a8a M1: edit with a contract is refused, never rewrites the shared template", () => {
  const row = { ...rowsOf(SHEET_TEXT)[3], status: "NEEDS-REWRITE", owner_note: "contract:d_a: wrong verb" };
  assert.throws(() => markRow(row, { action: "edit", text: "Bring {qty} {item}", contract: "k_b" }), /shared template/);
  // via applyMarks: the mark fails, the sheet is byte-identical (owner_rewrite, status and d_a's note untouched)
  const res = applyMarks(SHEET_TEXT, [{ target: T.contract, action: "edit", text: "Bring {qty} {item}", contract: "k_b" }]);
  assert.equal(res.changed, 0);
  assert.equal(res.text, SHEET_TEXT);
  assert.equal(res.results[0].ok, false);
  assert.match(res.results[0].error, /contract note/);
  // the contract's note path (what the client's "Note" button sends) writes only its owner_note segment
  const noted = applyMarks(SHEET_TEXT, [{ target: T.contract, action: "redo", note: "Bring {qty} {item}", contract: "k_b" }]);
  const r = rowsOf(noted.text)[3];
  assert.deepEqual([r.status, r.owner_note, r.owner_rewrite, r.reviewed_hash], ["NEEDS-REWRITE", "contract:k_b: Bring {qty} {item}", "", ""]);
  // edit on the template row itself (no contract) still writes owner_rewrite
  assert.equal(markRow(rowsOf(SHEET_TEXT)[3], { action: "edit", text: "Bring {qty} {item}" }).owner_rewrite, "Bring {qty} {item}");
});

test("V7 rn-e56176218a8a m3: OK / Edit on the template row keep NEEDS-REWRITE while contract notes are open", () => {
  const row = { ...rowsOf(SHEET_TEXT)[3], status: "NEEDS-REWRITE", owner_note: "contract:d_a: wrong verb | contract:k_b: say hunt" };
  const ok = markRow(row, { action: "ok" });
  assert.deepEqual([ok.status, ok.owner_note, ok.reviewed_hash], ["NEEDS-REWRITE", row.owner_note, ""]);
  const ed = markRow(row, { action: "edit", text: "Bring {qty} {item}" });
  assert.deepEqual([ed.status, ed.owner_rewrite, ed.owner_note, ed.reviewed_hash], ["NEEDS-REWRITE", "Bring {qty} {item}", row.owner_note, ""], "the rewrite is stored, the row stays open");
  // once every contract is OK'd, the template OK flips it
  let r = markRow(ed, { action: "ok", contract: "d_a" });
  assert.equal(r.status, "NEEDS-REWRITE");
  r = markRow(r, { action: "ok", contract: "k_b" });
  assert.equal(r.status, "OWNER-OK");
  assert.equal(r.owner_rewrite, "Bring {qty} {item}");
  // a row with only its own Redo note (no contract notes) still flips on OK, as before
  assert.equal(markRow({ ...row, owner_note: "stiff" }, { action: "ok" }).status, "OWNER-OK");
});

test("applyMarks rewrites only the marked rows, refuses stale ones, listMarks reads them back", () => {
  const res = applyMarks(SHEET_TEXT, [
    { target: T.armory, action: "ok" },
    { target: T.story, action: "redo", note: "shorter" },
    { target: T.wary, action: "edit", text: "Doc doesn't look up." },
    { target: T.contract, action: "redo", note: "wrong verb", contract: "d_x" },
    { target: T.hp, action: "ok" },
    { target: { ...T.wary, seen: "Doc smiles." }, action: "ok" },
    { target: { ...T.armory, seen: "Build it" }, action: "ok" },
    { target: T.armory, action: "nope" },
  ]);
  assert.equal(res.changed, 5);
  assert.deepEqual(res.results.map((r) => r.ok), [true, true, true, true, true, false, false, false]);
  assert.match(res.results[5].error, /^stale/);
  assert.match(res.results[6].error, /^stale/);
  const before = SHEET_TEXT.split("\n"), after = res.text.split("\n");
  assert.equal(after.length, before.length);
  const diff = before.map((l, k) => (l === after[k] ? null : k)).filter((k) => k !== null);
  assert.deepEqual(diff, [1, 3, 4, 5, 6], "armory, the story row's 2nd line (its 1st is unchanged), wary, contract, hp; the rest is byte-identical");
  assert.ok(res.text.startsWith("\ufeff" + HEADER + "\n"));
  const rows = rowsOf(res.text);
  assert.equal(rows[4].current_text, "'-5 HP", "csv_safe'd text survives a re-serialize");
  assert.equal(rows[4].reviewed_hash, textHash("-5 HP"));
  const marks = listMarks(res.text);
  assert.deepEqual(marks.map((m) => [m.file, m.status]), [
    ["scenes/armory/armory_view.gd", "OWNER-OK"], ["data/questlines.json", "NEEDS-REWRITE"], ["data/trader_relations.json", "OWNER-OK"],
    ["systems/ContractSystem.gd", "NEEDS-REWRITE"], ["scenes/raids/raid.gd", "OWNER-OK"],
  ]);
  assert.equal(marks[2].rewrite, "Doc doesn't look up.");
  assert.deepEqual(marks[3].contracts, { d_x: "wrong verb" });
  assert.ok(marks.every((m) => m.hashOk));
  // second pass on the result: the same edit target is still found by data_path
  const again = applyMarks(res.text, [{ target: T.wary, action: "clear" }], { baseText: SHEET_TEXT });
  assert.equal(rowsOf(again.text)[2].status, "STORY-TODO");
  assert.equal(rowsOf(again.text)[2].owner_rewrite, "");
  assert.equal(applyMarks(SHEET_TEXT, []).text, SHEET_TEXT);
});

test("applyMarks refuses a sheet without the mark columns", () => {
  assert.throws(() => applyMarks("group,file,current_text\nA,b,c\n", [{ target: T.armory, action: "ok" }]), /no data_path column|no status column/);
});

test("reviewBranch uses the UTC date", () => {
  assert.equal(reviewBranch(new Date("2026-11-27T03:00:00Z")), "storybook/review-2026-11-27");
});

test("marksFor: session worktree on storybook/review-<date>, one commit per session, main untouched", async () => {
  const fake = makeFakeRepo();
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const mainHead = git(fake.clone, "rev-parse", "HEAD");
    const wtRoot = path.join(fake.root, "wt");
    const now = () => new Date("2026-11-27T12:00:00Z");
    const api = marksFor(fake.clone, { now, autoCommitMs: 0, managedPath: (_repo, b) => path.join(wtRoot, b.replace(/\//g, "-")) });
    assert.deepEqual(await api.get(), { branch: "storybook/review-2026-11-27", exists: false, head: null, pending: 0, marks: [], hasApplyTool: false, applyableCount: 0 });
    const wary = { file: "data/trader_relations.json", data_path: JSON.stringify(["traders", "doc", "lines", "wary"]), seen: "Doc frowns." };
    const bio = { file: "data/squad.json", data_path: JSON.stringify(["members", 0, "bio"]), seen: "A former paramedic." };
    const set = await api.set([{ target: wary, action: "redo", note: "colder" }, { target: bio, action: "ok" }, { target: { ...bio, seen: "old" }, action: "ok" }]);
    assert.equal(set.branch, "storybook/review-2026-11-27");
    assert.equal(set.created, true);
    assert.deepEqual(set.results.map((r) => r.ok), [true, true, false]);
    assert.equal(set.pending, 2);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    assert.ok(fs.existsSync(path.join(wt, SHEET)));
    assert.equal(git(wt, "rev-parse", "--abbrev-ref", "HEAD"), "storybook/review-2026-11-27");
    // no review_pack.py in the fake repo: commit still lands, flagged
    const c = await api.commit();
    assert.ok(c.committed);
    assert.match(c.subject, /^storybook review 2026-11-27: 1 OK, 1 redo, 0 edit$/);
    assert.equal(c.write, "missing");
    assert.equal(git(wt, "log", "-1", "--format=%s"), c.subject);
    assert.equal(git(wt, "status", "--porcelain"), "");
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), mainHead, "main checkout HEAD unchanged");
    assert.equal(git(fake.clone, "status", "--porcelain"), "", "main checkout tree untouched");
    const got = await api.get();
    assert.equal(got.exists, true);
    assert.equal(got.pending, 0);
    assert.deepEqual(got.marks.map((m) => m.status).sort(), ["NEEDS-REWRITE", "OWNER-OK"]);
    assert.equal((await api.commit()).committed, null, "nothing pending -> no empty commit");
    // a second session the same day reuses the worktree and never resets the branch
    const again = await api.set([{ target: wary, action: "clear" }]);
    assert.equal(again.created, false);
    const c2 = await api.commit();
    assert.equal(git(wt, "rev-list", "--count", "origin/main..HEAD"), "2");
    assert.match(c2.subject, /: 1 OK, 0 redo, 0 edit$/, "clear restores the pre-review OWNER-OK of the fake sheet row");
    // next day: base = yesterday's unmerged branch, so marks carry
    const api2 = marksFor(fake.clone, { now: () => new Date("2026-11-28T09:00:00Z"), autoCommitMs: 0, managedPath: (_r, b) => path.join(wtRoot, b.replace(/\//g, "-")) });
    const day2 = await api2.set([{ target: wary, action: "ok" }]);
    assert.equal(day2.branch, "storybook/review-2026-11-28");
    assert.ok(day2.marks.some((m) => m.file === "data/squad.json" && m.status === "OWNER-OK"), "yesterday's OK carries into today's branch");
    await api2.commit();
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), mainHead);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fake.cleanup();
  }
});

test("HTTP marks routes behind the VS API guard: GET / POST / commit, no host paths, agent-less 401/403 on write", async () => {
  const os = await import("node:os");
  const http = await import("node:http");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-marks-"));
  const savedEnv = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_IGNORE_HOME_TEAMS: process.env.VIBESQUAD_IGNORE_HOME_TEAMS };
  process.env.VIBESQUAD_HOME = path.join(tmp, "home");
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const gitEnv = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const savedGit = Object.fromEntries(Object.keys(gitEnv).map((k) => [k, process.env[k]]));
  Object.assign(process.env, gitEnv);
  const fake = makeFakeRepo();
  const ROOT = path.join(tmp, "root");
  fs.mkdirSync(ROOT);
  fs.writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: [] }));
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { localTokenHeaders } = await import("../server/local-token.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  getLocalToken();
  const wtRoot = path.join(tmp, "wt");
  const storybook = {
    teams: [{ id: "efi", paths: ["fake-efi"] }], resolvePath: (p) => (p === "fake-efi" ? fake.clone : null),
    marksFor: (repo) => marksFor(repo, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: (_r, b) => path.join(wtRoot, b.replace(/\//g, "-")) }),
  };
  const mw = createVibesquadMiddleware(ROOT, { storybook });
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const call = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const rq = http.request({ host: "127.0.0.1", port, method, path: url, headers: { ...headers, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: b, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    rq.on("error", reject); if (data) rq.write(data); rq.end();
  });
  try {
    const g0 = await call("GET", "/api/storybook/efi/marks");
    assert.equal(g0.status, 200);
    assert.equal(g0.json.exists, false);
    const wary = { file: "data/trader_relations.json", data_path: '["traders", "doc", "lines", "wary"]', seen: "Doc frowns." };
    const noAuth = await call("POST", "/api/storybook/efi/marks", { marks: [{ target: wary, action: "ok" }] });
    assert.ok([401, 403].includes(noAuth.status), `unauthenticated write refused (${noAuth.status})`);
    const bad = await call("POST", "/api/storybook/efi/marks", { marks: [] }, localTokenHeaders());
    assert.equal(bad.status, 400);
    const set = await call("POST", "/api/storybook/efi/marks", { marks: [{ target: wary, action: "redo", note: "colder" }] }, localTokenHeaders());
    assert.equal(set.status, 200, set.body);
    assert.deepEqual(set.json.results.map((r) => r.ok), [true]);
    assert.equal(set.json.pending, 1);
    assert.ok(!set.body.includes(tmp), "no host path in the response");
    const c = await call("POST", "/api/storybook/efi/marks/commit", undefined, localTokenHeaders());
    assert.equal(c.status, 200, c.body);
    assert.match(c.json.subject, /0 OK, 1 redo, 0 edit/);
    assert.ok(!c.body.includes(tmp));
    const g1 = await call("GET", "/api/storybook/efi/marks");
    assert.deepEqual(g1.json.marks.map((m) => [m.status, m.note]), [["NEEDS-REWRITE", "colder"]], "the redo replaced the fake sheet row's pre-existing OWNER-OK");
    assert.equal((await call("GET", "/api/storybook/efi/marks/commit")).status, 405);
    assert.equal((await call("GET", "/api/storybook/nope/marks")).status, 404);
  } finally {
    srv.closeAllConnections?.(); await new Promise((r) => srv.close(() => r()));
    for (const [k, v] of Object.entries({ ...savedEnv, ...savedGit })) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fake.cleanup(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── review FAIL rn-f51381b5ee47 fixes ─────────────────────────────────────────────

const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
async function withGitEnv(fn) {
  const saved = Object.fromEntries(Object.keys(GIT_ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, GIT_ENV);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const WARY = { file: "data/trader_relations.json", data_path: JSON.stringify(["traders", "doc", "lines", "wary"]), seen: "Doc frowns." };
const BIO = { file: "data/squad.json", data_path: JSON.stringify(["members", 0, "bio"]), seen: "A former paramedic." };
const wtPathFor = (root) => (_r, b) => path.join(root, b.replace(/\//g, "-"));

test("M1: Edit back to the current text clears a drafted/earlier owner_rewrite (no stale rewrite for --apply)", () => {
  const row = rowsOf(SHEET_TEXT)[1]; // DRAFT with owner_rewrite "Bring me thirty clean casings."
  const back = markRow(row, { action: "edit", text: "Bring thirty casings,\nand \"he'll\" know you." });
  assert.equal(back.owner_rewrite, "", "the drafted rewrite is gone");
  assert.equal(back.status, "OWNER-OK");
  assert.equal(back.reviewed_hash, textHash(row.current_text));
  const edited = markRow(row, { action: "edit", text: "Thirty casings." });
  assert.equal(markRow(edited, { action: "edit", text: "  Bring thirty casings,\r\nand \"he'll\" know you.  " }).owner_rewrite, "", "an earlier owner edit is dropped too (CRLF/space-insensitive)");
  const res = applyMarks(SHEET_TEXT, [{ target: T.story, action: "edit", text: T.story.seen }]);
  const m = listMarks(res.text).find((x) => x.file === "data/questlines.json");
  assert.equal(m.rewrite, "");
  assert.equal(m.status, "OWNER-OK");
});

test("M2: a review branch checked out in the main checkout is refused (409), never written there", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  try {
    const branch = "storybook/review-2026-11-27";
    git(fake.clone, "checkout", "-q", "-b", branch);
    const head = git(fake.clone, "rev-parse", "HEAD");
    const sheet = fs.readFileSync(path.join(fake.clone, SHEET), "utf8");
    await assert.rejects(worktreeFor(fake.clone, branch), (e) => e.status === 409 && /main checkout/.test(e.message));
    await assert.rejects(worktreeFor(fake.clone + path.sep, branch), (e) => e.status === 409, "however the repo path is spelled");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(path.join(fake.root, "wt")) });
    await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => e.status === 409);
    await assert.rejects(api.commit(), (e) => e.status === 409);
    await assert.rejects(api.get(), (e) => e.status === 409);
    assert.equal(fs.readFileSync(path.join(fake.clone, SHEET), "utf8"), sheet, "main checkout sheet untouched");
    assert.equal(git(fake.clone, "status", "--porcelain"), "");
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), head);
    assert.ok(!fs.existsSync(path.join(fake.root, "wt")), "no worktree made either");
    // a linked worktree on the branch is still found
    git(fake.clone, "checkout", "-q", "main");
    const linked = path.join(fake.root, "linked");
    git(fake.clone, "worktree", "add", "-q", linked, branch);
    assert.equal(fs.realpathSync(await worktreeFor(fake.clone, branch)), fs.realpathSync(linked));
  } finally { fake.cleanup(); }
}));

const FAILING_PACK = `import sys
if sys.argv[1] == "--check":
    sys.exit(0)
open("docs/review/text_review.csv", "a", encoding="utf-8").write("half,written\\n")
open("docs/review/README.md", "w", encoding="utf-8").write("partial regen\\n")
print("review_pack: refusing orphan rows", file=sys.stderr)
sys.exit(3)
`;

test("M3: a failed review_pack --write is never committed; marks stay, half-written pack files are restored, the error reaches the owner", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAILING_PACK, "docs/review/README.md": "pack readme\n" });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const set = await api.set([{ target: WARY, action: "redo", note: "colder" }, { target: BIO, action: "ok" }]);
    assert.deepEqual(set.results.map((r) => r.ok), [true, true]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const head = git(wt, "rev-parse", "HEAD");
    const marked = fs.readFileSync(path.join(wt, SHEET), "utf8");
    await assert.rejects(api.commit(), (e) => e.status === 409 && /review_pack --write failed \(exit 3\)/.test(e.message) && /refusing orphan rows/.test(e.message) && /Nothing committed/.test(e.message));
    assert.equal(git(wt, "rev-parse", "HEAD"), head, "no commit");
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "", "nothing staged");
    assert.equal(fs.readFileSync(path.join(wt, SHEET), "utf8"), marked, "the owner's marked sheet is back, without the half-written row");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/README.md"), "utf8"), "pack readme\n", "the half-written pack file is restored");
    const got = await api.get();
    assert.equal(got.pending, 2, "marks still pending");
    // the auto-commit path keeps the failure for the owner's next read
    const auto = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 25, managedPath: wtPathFor(wtRoot) });
    await auto.set([{ target: WARY, action: "redo", note: "colder still" }]);
    const after = await pollUntil(() => auto.get(), (g) => g.autoCommitError);
    assert.match(after.autoCommitError ?? "", /review_pack --write failed \(exit 3\)/);
    assert.equal(git(wt, "rev-parse", "HEAD"), head);
    // idea-1170: once pending drops to 0 (e.g. committed/reverted externally), get() clears autoError so marking cannot stay stuck
    git(wt, "checkout", "HEAD", "--", SHEET);
    const cleared = await auto.get();
    assert.equal(cleared.pending, 0);
    assert.equal(cleared.autoCommitError, undefined, "get() must clear stale autoCommitError when pending === 0");
    // idea-1170: a subsequent successful set() also clears autoError on the server
    await auto.set([{ target: WARY, action: "redo", note: "trigger auto-fail again" }]);
    assert.match((await pollUntil(() => auto.get(), (g) => g.autoCommitError)).autoCommitError ?? "", /review_pack --write failed \(exit 3\)/);
    const noAuto = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await noAuto.set([{ target: BIO, action: "ok" }]);
    assert.equal((await noAuto.get()).autoCommitError, undefined, "successful set() clears stale autoError");
  } finally { fake.cleanup(); }
}));

test("M3: with review_pack missing only the sheet is committed, flagged write: missing", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: WARY, action: "ok" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    fs.writeFileSync(path.join(wt, "docs/review/stray.md"), "not ours\n");
    const c = await api.commit();
    assert.equal(c.write, "missing");
    assert.equal(git(wt, "show", "--name-only", "--format=", "HEAD"), SHEET);
  } finally { fake.cleanup(); }
}));

test("m1: scrubPaths masks repo, VIBESQUAD_HOME, home (both slash styles) and any other absolute path", () => {
  const env = { HOME: "/home/u", VIBESQUAD_HOME: "/srv/vs", USERPROFILE: "C:\\Users\\u" };
  const s = (m) => scrubPaths(m, "/home/u/projects/efi", env);
  assert.equal(s("fatal: '/srv/vs/worktrees/efi/x' already exists"), "fatal: '<vs-home>/worktrees/efi/x' already exists");
  assert.equal(s("/home/u/projects/efi/docs bad"), "<repo>/docs bad");
  assert.equal(s("fatal: C:/Users/u/wt/x is locked"), "fatal: ~/wt/x is locked", "forward-slash spelling of a backslash env path");
  assert.equal(s("C:\\Users\\u\\wt failed"), "~\\wt failed");
  assert.equal(s("at /opt/other/thing.py line 3"), "at <path> line 3");
  assert.equal(s("fatal: 'D:\\x\\y' missing"), "fatal: '<path>' missing");
  assert.equal(s("open \\\\host\\share\\p"), "open <path>");
  assert.equal(s("2 of 3 not saved: origin/main docs/review/text_review.csv a-b"), "2 of 3 not saved: origin/main docs/review/text_review.csv a-b", "relative paths and refs stay");
  for (const m of ["x /srv/vs/a", "x /home/u/b", "x /tmp/sb-1/c", "x C:/Users/u/d", "x E:/e"]) assert.doesNotMatch(s(m), /\/srv|\/home|\/tmp|[A-Z]:[\\/]/, m);
});

// Bounded poll: slow hosts (Windows) take seconds for the auto-commit's git spawns, so a fixed sleep races.
async function pollUntil(fn, ok, ms = 10000) {
  const end = Date.now() + ms;
  let v;
  for (;;) {
    try { v = await fn(); } catch { v = undefined; }
    if (v !== undefined && ok(v)) return v;
    if (Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("m2: one lock per repo however spelled; auto-commit after midnight commits the branch the marks were written on", async () => withGitEnv(async () => {
  assert.equal(lockKey("/a/b/"), lockKey("/a/b"));
  assert.equal(lockKey("/a/b/../b"), lockKey("/a/b"));
  const fake = makeFakeRepo();
  try {
    const wtRoot = path.join(fake.root, "wt");
    let clock = new Date("2026-11-27T23:59:50Z");
    const api = marksFor(fake.clone, { now: () => clock, autoCommitMs: 25, managedPath: wtPathFor(wtRoot) });
    assert.equal((await api.set([{ target: WARY, action: "redo", note: "colder" }])).pending, 1);
    clock = new Date("2026-11-28T00:00:10Z");
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    await pollUntil(() => git(wt, "log", "-1", "--format=%s"), (l) => /^storybook review 2026-11-27: /.test(l));
    assert.match(git(wt, "log", "-1", "--format=%s"), /^storybook review 2026-11-27: 0 OK, 1 redo, 0 edit$/);
    const got = await api.get();
    assert.equal(got.branch, "storybook/review-2026-11-27", "after midnight the read side shows yesterday's unmerged branch");
    assert.equal(got.pending, 0);
    assert.equal(got.autoCommitError, undefined);
    // a second marksFor on a differently spelled path shares the lock: two concurrent sets both land
    const api2 = marksFor(fake.clone + path.sep, { now: () => clock, autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const [a, b] = await Promise.all([api.set([{ target: BIO, action: "ok" }]), api2.set([{ target: WARY, action: "redo", note: "warmer" }])]);
    assert.equal(a.branch, b.branch);
    const marks = (await api.get()).marks;
    assert.ok(marks.some((m) => m.file === "data/squad.json" && m.status === "OWNER-OK") && marks.some((m) => m.file === "data/trader_relations.json" && m.note === "warmer"), "neither write lost the other");
  } finally { fake.cleanup(); }
}));

test("W4 friction 7: OK on a DRAFT row counts as OK (not edit) in commit summary; Edit replacing the draft counts as edit", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({
    ...FILES,
    [SHEET]: FILES[SHEET].replace(
      /A former paramedic\.,squad,,,verify,,,STORY-TODO,,,/,
      "A former paramedic.,squad,,,verify,,,DRAFT,,Ex-medic who still packs a tourniquet.,",
    ),
  });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    // 1. OK (draft) keeps the pre-existing DRAFT owner_rewrite -> counts as OK, not edit
    await api.set([{ target: BIO, action: "ok" }]);
    const c1 = await api.commit();
    assert.deepEqual(c1.counts, { ok: 1, redo: 0, edit: 0, cleared: 0 });
    assert.match(c1.subject, /: 1 OK, 0 redo, 0 edit$/);
    // 2. Edit replacing that rewrite -> counts as edit
    await api.set([{ target: BIO, action: "edit", text: "Former field medic." }]);
    const c2 = await api.commit();
    assert.deepEqual(c2.counts, { ok: 0, redo: 0, edit: 1, cleared: 0 });
    assert.match(c2.subject, /: 0 OK, 0 redo, 1 edit$/);
  } finally { fake.cleanup(); }
}));

test("V7 friction 6: contract Redo note stays in owner_note (never owner_rewrite), survives sibling OK, and counts as redo in commit summary", async () => withGitEnv(async () => {
  // Unit-level markRow checks
  const tpl = rowsOf(SHEET_TEXT)[3]; // ContractSystem.gd:720 Deliver {qty} {item}
  const r1 = markRow(tpl, { action: "redo", note: "Payout looks low", contract: "d_builder_scrap_metal" });
  assert.equal(r1.status, "NEEDS-REWRITE");
  assert.equal(r1.owner_note, "contract:d_builder_scrap_metal: Payout looks low");
  assert.equal(r1.owner_rewrite, "");
  assert.equal(r1.reviewed_hash, "");
  // Clicking OK on a sibling contract sharing the same template must NOT clobber NEEDS-REWRITE to OWNER-OK
  const r2 = markRow(r1, { action: "ok", contract: "d_other_deliver" });
  assert.equal(r2.status, "NEEDS-REWRITE", "sibling OK must not clobber unresolved contract Redo");
  assert.equal(r2.owner_note, "contract:d_builder_scrap_metal: Payout looks low");
  assert.equal(r2.owner_rewrite, "");
  assert.equal(r2.reviewed_hash, "");
  // Clicking OK on the same contract clears its redo note and promotes to OWNER-OK when no other contract notes remain
  const r3 = markRow(r2, { action: "ok", contract: "d_builder_scrap_metal" });
  assert.equal(r3.status, "OWNER-OK");
  assert.equal(r3.owner_note, "");
  assert.equal(r3.owner_rewrite, "");
  assert.equal(r3.reviewed_hash, textHash(tpl.current_text));

  // End-to-end commitIn() check reproducing commit 5876c2ac
  const contractCsvRow = `System: ContractSystem,gd,systems/ContractSystem.gd,720,,contract_title,Deliver %d × %s for %s,contract_title,,,verify,,,STORY-TODO,,,`;
  const fake = makeFakeRepo({ ...FILES, [SHEET]: FILES[SHEET] + contractCsvRow + "\n" });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const cTarget = { file: "systems/ContractSystem.gd", where_seen: "contract_title", line: "720", seen: "Deliver %d × %s for %s" };
    await api.set([{ target: cTarget, action: "redo", note: "Payout looks low", contract: "d_builder_scrap_metal" }]);
    await api.set([{ target: cTarget, action: "ok", contract: "d_builder_wire" }]);
    await api.set([{ target: BIO, action: "edit", text: "Former field medic." }]);
    const c = await api.commit();
    assert.deepEqual(c.counts, { ok: 0, redo: 1, edit: 1, cleared: 0 });
    assert.match(c.subject, /: 0 OK, 1 redo, 1 edit$/);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const committed = rowsOf(fs.readFileSync(path.join(wt, SHEET), "utf8")).find((r) => r.file === "systems/ContractSystem.gd");
    assert.equal(committed.status, "NEEDS-REWRITE");
    assert.equal(committed.owner_note, "contract:d_builder_scrap_metal: Payout looks low");
    assert.equal(committed.owner_rewrite, "");
    assert.equal(committed.reviewed_hash, "");
  } finally { fake.cleanup(); }
}));

// ── sb-apply-to-game: preview, apply, digest guard, rollback, timeout, lock, HTTP auth ──

/** Minimal fake tools/review_pack.py that supports --check, --write, and --apply <csv> [--yes], plus fault injection via env/args. */
const FAKE_REVIEW_PACK = `import csv, hashlib, json, os, sys, time

SHEET = "docs/review/text_review.csv"

def csv_unsafe(v):
    s = str(v or "")
    return s[1:] if len(s) >= 2 and s[0] == "'" and s[1] in "+-=@" else s

def strip_todo(s):
    return s[len("STORY-TODO:"):].lstrip() if s.startswith("STORY-TODO:") else s

def load_rows(p):
    with open(p, "r", encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))

def save_rows(p, fieldnames, rows):
    with open(p, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fieldnames, lineterminator="\\n")
        w.writeheader()
        w.writerows(rows)

def get_at(obj, segs):
    cur = obj
    for seg in segs:
        cur = cur[seg]
    return cur

def set_at(obj, segs, val):
    cur = obj
    for seg in segs[:-1]:
        cur = cur[seg]
    cur[segs[-1]] = val

args = sys.argv[1:]
if "--check" in args:
    sys.exit(0)

if "--apply" in args:
    idx = args.index("--apply")
    csv_path = args[idx + 1]
    yes = "--yes" in args
    if yes and os.path.exists(".fail_apply"):
        # Partial write + stray file to verify full rollback
        with open("data/trader_relations.json", "w", encoding="utf-8") as f:
            f.write('{"corrupted": true}\\n')
        with open("docs/review/stray_apply.tmp", "w", encoding="utf-8") as f:
            f.write("stray")
        sys.stderr.write("apply exploded mid-run\\n")
        sys.exit(2)
    if yes and os.path.exists(".sleep_apply"):
        time.sleep(float(open(".sleep_apply").read().strip()))
    rows = load_rows(csv_path)
    problems = 0
    changed = 0
    by_file = {}
    for r in rows:
        st = csv_unsafe(r.get("status")).strip()
        rw = csv_unsafe(r.get("owner_rewrite")).strip()
        cur = csv_unsafe(r.get("current_text"))
        if st != "OWNER-OK":
            continue
        if r.get("source") != "data":
            continue
        if not rw:
            if strip_todo(cur) != cur:
                rw = strip_todo(cur)
            else:
                continue
        by_file.setdefault(r["file"], []).append((r, strip_todo(rw)))
    for rp, items in sorted(by_file.items()):
        data = json.load(open(rp, "r", encoding="utf-8"))
        edited = False
        for r, new_val in items:
            segs = json.loads(r["data_path"])
            try:
                cur_val = get_at(data, segs)
            except Exception:
                print(f"  REFUSED {rp} {r['data_path']}: path missing")
                problems += 1
                continue
            if cur_val != csv_unsafe(r["current_text"]):
                print(f"  REFUSED {rp} {r['data_path']}: stale")
                problems += 1
                continue
            set_at(data, segs, new_val)
            changed += 1
            edited = True
        if edited and yes:
            with open(rp, "w", encoding="utf-8", newline="\\n") as f:
                json.dump(data, f, indent=2)
                f.write("\\n")
            print(f"  WROTE {rp}")
    print(f"{'APPLIED' if yes else 'DRY RUN'}: {changed} data field(s), {problems} refused")
    sys.exit(1 if problems else 0)

if "--write" in args:
    if os.path.exists(".fail_write"):
        with open("docs/review/TEXT_REVIEW.md", "w", encoding="utf-8") as f:
            f.write("half-written")
        with open("docs/review/stray_write.tmp", "w", encoding="utf-8") as f:
            f.write("stray")
        sys.stderr.write("write exploded\\n")
        sys.exit(3)
    if os.path.exists(".sleep_write"):
        time.sleep(float(open(".sleep_write").read().strip()))
    with open(SHEET, "r", encoding="utf-8-sig", newline="") as f:
        rdr = csv.DictReader(f)
        fields = rdr.fieldnames
        rows = list(rdr)
    for r in rows:
        if r.get("source") == "data" and r.get("data_path"):
            try:
                data = json.load(open(r["file"], "r", encoding="utf-8"))
                cur_val = get_at(data, json.loads(r["data_path"]))
                if isinstance(cur_val, str) and cur_val != csv_unsafe(r["current_text"]):
                    r["current_text"] = cur_val
                    r["owner_rewrite"] = ""
                    r["reviewed_hash"] = hashlib.sha256(cur_val.encode("utf-8")).hexdigest()
            except Exception:
                pass
    save_rows(SHEET, fields, rows)
    with open("docs/review/TEXT_REVIEW.md", "w", encoding="utf-8") as f:
        f.write("# Regenerated\\n")
    sys.exit(0)
`;

const DOCK_TITLE = { file: "data/questlines.json", data_path: JSON.stringify(["questlines", "popper", "steps", 1, "title"]), seen: "Dock Runs" };
const ARMORY_GD = { file: "scenes/armory/armory_view.gd", where_seen: "armory page", line: "14", seen: "Build the Armory (Hideout)" };

test("sb-apply-to-game: preview (non-mutating, skipped reasons), apply + commit, main checkout & origin untouched", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const mainHead = git(fake.clone, "rev-parse", "HEAD");
    const originHead = git(fake.origin, "rev-parse", "HEAD");
    const mainQuestBefore = fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });

    // Edit one JSON data row + one GDScript code row (code row should show up in skipped with reason)
    await api.set([
      { target: DOCK_TITLE, action: "edit", text: "Harbor Runs" },
      { target: WARY, action: "edit", text: "Doc narrows her eyes." },
      { target: ARMORY_GD, action: "edit", text: "Build the Armory" },
    ]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const statusBefore = git(wt, "status", "--porcelain");
    const headBefore = git(wt, "rev-parse", "HEAD");

    // Preview does NOT mutate the review worktree
    const prev = await api.previewApply();
    assert.equal(prev.hasTool, true);
    assert.match(prev.digest, /^[0-9a-f]{64}$/);
    assert.equal(prev.counts.changes, 2);
    assert.equal(prev.counts.files, 2);
    assert.equal(prev.counts.skipped, 1);
    assert.deepEqual(prev.changes.map((c) => [c.file, c.before, c.after]), [
      ["data/trader_relations.json", "Doc frowns.", "Doc narrows her eyes."],
      ["data/questlines.json", "Dock Runs", "Harbor Runs"],
    ]);
    assert.equal(prev.skipped[0].file, "scenes/armory/armory_view.gd");
    assert.match(prev.skipped[0].reason, /Code file/);
    assert.equal(git(wt, "status", "--porcelain"), statusBefore, "preview must not touch worktree");
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore, "preview must not commit");

    // Apply with matching digest
    const res = await api.apply(prev.digest);
    assert.equal(res.branch, "storybook/review-2026-11-27");
    assert.equal(res.appliedCount, 2);
    assert.equal(res.skippedCount, 1);
    assert.deepEqual(res.files, ["data/questlines.json", "data/trader_relations.json"]);
    assert.notEqual(res.committed, headBefore);
    assert.equal(git(wt, "status", "--porcelain"), "", "review worktree is clean after apply commit");

    // Verify committed data files in the review worktree have the new text
    const ql = JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"));
    const tr = JSON.parse(fs.readFileSync(path.join(wt, "data/trader_relations.json"), "utf8"));
    assert.equal(ql.questlines.popper.steps[1].title, "Harbor Runs");
    assert.equal(tr.traders.doc.lines.wary, "Doc narrows her eyes.");

    // Verify commit touched ONLY changed data files + docs/review/*
    const committedFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", res.committed).split("\n").sort();
    assert.ok(committedFiles.includes("data/questlines.json"));
    assert.ok(committedFiles.includes("data/trader_relations.json"));
    assert.ok(committedFiles.includes("docs/review/text_review.csv"));

    // Main checkout and origin are completely untouched (no push)
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), mainHead);
    assert.equal(git(fake.clone, "status", "--porcelain"), "");
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8"), mainQuestBefore);
    assert.equal(git(fake.origin, "rev-parse", "HEAD"), originHead);
  } finally { fake.cleanup(); }
}));

test("sb-apply-to-game: moved state after preview is refused with 409", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const prev = await api.previewApply();
    // Save another edit after preview -> digest moves
    await api.set([{ target: WARY, action: "edit", text: "Doc glares." }]);
    await assert.rejects(api.apply(prev.digest), (e) => e.status === 409 && /changed after you previewed/i.test(e.message));
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const ql = JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"));
    assert.equal(ql.questlines.popper.steps[1].title, "Dock Runs", "nothing applied when digest moved");
  } finally { fake.cleanup(); }
}));

test("sb-apply-to-game: tool failure (--apply and --write) and timeout roll back worktree completely, keeping uncommitted marks", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, toolTimeoutMs: 250, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const sheetBefore = fs.readFileSync(path.join(wt, SHEET));
    const questBefore = fs.readFileSync(path.join(wt, "data/questlines.json"));
    const relBefore = fs.readFileSync(path.join(wt, "data/trader_relations.json"));
    const headBefore = git(wt, "rev-parse", "HEAD");
    const prev = await api.previewApply();

    // 1. --apply --yes fails mid-way after corrupting a file + writing a stray file
    fs.writeFileSync(path.join(wt, ".fail_apply"), "1");
    await assert.rejects(api.apply(prev.digest), (e) => e.status === 409 && /apply --yes failed/.test(e.message));
    fs.rmSync(path.join(wt, ".fail_apply"), { force: true });
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
    assert.deepEqual(fs.readFileSync(path.join(wt, SHEET)), sheetBefore, "uncommitted marks kept after --apply failure");
    assert.deepEqual(fs.readFileSync(path.join(wt, "data/trader_relations.json")), relBefore, "corrupted file rolled back");
    assert.equal(fs.existsSync(path.join(wt, "docs/review/stray_apply.tmp")), false, "stray file removed on rollback");

    // 2. --write fails AFTER --apply --yes wrote data/questlines.json
    fs.writeFileSync(path.join(wt, ".fail_write"), "1");
    await assert.rejects(api.apply(prev.digest), (e) => e.status === 409 && /--write failed/.test(e.message));
    fs.rmSync(path.join(wt, ".fail_write"), { force: true });
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
    assert.deepEqual(fs.readFileSync(path.join(wt, SHEET)), sheetBefore, "uncommitted marks kept after --write failure");
    assert.deepEqual(fs.readFileSync(path.join(wt, "data/questlines.json")), questBefore, "applied data file rolled back");
    assert.equal(fs.existsSync(path.join(wt, "docs/review/stray_write.tmp")), false, "stray write file removed on rollback");

    // 3. Timeout during --write rolls back data/questlines.json and keeps uncommitted marks
    fs.writeFileSync(path.join(wt, ".sleep_write"), "5");
    await assert.rejects(api.apply(prev.digest), (e) => e.status === 504 && /timed out/i.test(e.message));
    fs.rmSync(path.join(wt, ".sleep_write"), { force: true });
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
    assert.deepEqual(fs.readFileSync(path.join(wt, SHEET)), sheetBefore, "uncommitted marks kept after timeout");
    assert.deepEqual(fs.readFileSync(path.join(wt, "data/questlines.json")), questBefore, "applied data file rolled back after timeout");
  } finally { fake.cleanup(); }
}));

test("sb-apply-to-game: a mark saved during apply queues on the shared lock and is not lost", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const prev = await api.previewApply();
    fs.writeFileSync(path.join(wt, ".sleep_apply"), "0.35");

    // Fire apply and concurrently save a new mark while apply is running
    const pApply = api.apply(prev.digest);
    const pMark = api.set([{ target: WARY, action: "redo", note: "make it sharper" }]);
    const [applied, marked] = await Promise.all([pApply, pMark]);
    fs.rmSync(path.join(wt, ".sleep_apply"), { force: true });

    assert.equal(applied.appliedCount, 1);
    assert.deepEqual(marked.results.map((r) => r.ok), [true]);
    // Both the applied data change AND the concurrent mark survived!
    const ql = JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"));
    assert.equal(ql.questlines.popper.steps[1].title, "Harbor Runs");
    const state = await api.get();
    const waryMark = state.marks.find((m) => m.file === "data/trader_relations.json");
    assert.equal(waryMark.status, "NEEDS-REWRITE");
    assert.equal(waryMark.note, "make it sharper");
    assert.equal(state.pending, 1, "the mark saved during apply remains pending on top of the apply commit");
  } finally { fake.cleanup(); }
}));

test("sb-apply-to-game: missing review_pack.py reports hasTool: false; runReviewTool caps output", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo(); // no tools/review_pack.py
  try {
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const g0 = await api.get();
    assert.equal(g0.hasApplyTool, false);
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const prev = await api.previewApply();
    assert.equal(prev.hasTool, false);
    assert.equal(prev.digest, null);
    assert.match(prev.reason, /review_pack\.py/);

    const capped = await runReviewTool(fake.clone, ["-c", "print('A' * 4000)"], { timeoutMs: 5000, maxOutputBytes: 128 });
    assert.equal(capped.ok, true);
    assert.equal(capped.truncated, true);
    assert.equal(Buffer.byteLength(capped.out, "utf8"), 128);
  } finally { fake.cleanup(); }
}));

test("sb-apply-to-game HTTP routes: non-owner 403, untrusted Host refused, 405 on GET, owner preview+apply succeeds with no host paths", { skip: !hasPython && "python3 missing" }, async () => {
  const os = await import("node:os");
  const http = await import("node:http");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sb-apply-http-"));
  const savedEnv = { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_IGNORE_HOME_TEAMS: process.env.VIBESQUAD_IGNORE_HOME_TEAMS };
  process.env.VIBESQUAD_HOME = path.join(tmp, "home");
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const savedGit = Object.fromEntries(Object.keys(GIT_ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, GIT_ENV);
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const ROOT = path.join(tmp, "root");
  fs.mkdirSync(ROOT);
  fs.writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: [] }));
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { localTokenHeaders } = await import("../server/local-token.mjs");
  const { getLocalToken } = await import("../server/auth.mjs");
  getLocalToken();
  const wtRoot = path.join(tmp, "wt");
  const storybook = {
    teams: [{ id: "efi", paths: ["fake-efi"] }], resolvePath: (p) => (p === "fake-efi" ? fake.clone : null),
    marksFor: (repo) => marksFor(repo, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) }),
  };
  const mw = createVibesquadMiddleware(ROOT, { storybook });
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const call = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const rq = http.request({ host: "127.0.0.1", port, method, path: url, headers: { ...headers, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => {
      let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: b, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    rq.on("error", reject); if (data) rq.write(data); rq.end();
  });
  try {
    // Non-owner (no token) gets 403 on both preview and apply
    assert.equal((await call("POST", "/api/storybook/efi/marks/apply-preview")).status, 403);
    assert.equal((await call("POST", "/api/storybook/efi/marks/apply", { digest: "0".repeat(64) })).status, 403);
    // Untrusted Host / cross-origin refused
    assert.ok([401, 403].includes((await call("POST", "/api/storybook/efi/marks/apply-preview", undefined, { host: "evil.example" })).status));
    assert.ok([401, 403].includes((await call("POST", "/api/storybook/efi/marks/apply", { digest: "0".repeat(64) }, { host: "evil.example" })).status));
    // GET returns 405
    assert.equal((await call("GET", "/api/storybook/efi/marks/apply-preview")).status, 405);
    assert.equal((await call("GET", "/api/storybook/efi/marks/apply")).status, 405);

    // Owner edits a line, previews, and applies
    const s = await call("POST", "/api/storybook/efi/marks", { marks: [{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }] }, localTokenHeaders());
    assert.equal(s.status, 200, s.body);
    assert.equal(s.json.hasApplyTool, true);
    assert.equal(s.json.applyableCount, 1);

    const p = await call("POST", "/api/storybook/efi/marks/apply-preview", undefined, localTokenHeaders());
    assert.equal(p.status, 200, p.body);
    assert.equal(p.json.counts.changes, 1);
    assert.ok(!p.body.includes(tmp), "no host path in preview response");

    const a = await call("POST", "/api/storybook/efi/marks/apply", { digest: p.json.digest }, localTokenHeaders());
    assert.equal(a.status, 200, a.body);
    assert.deepEqual(a.json.files, ["data/questlines.json"]);
    assert.equal(a.json.appliedCount, 1);
    assert.ok(!a.body.includes(tmp), "no host path in apply response");
  } finally {
    srv.closeAllConnections?.(); await new Promise((r) => srv.close(() => r()));
    for (const [k, v] of Object.entries({ ...savedEnv, ...savedGit })) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fake.cleanup(); fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── Tier A hardening regression tests (gitfile confinement, env/config lockdown, symlinks, branch clash 409) ──

test("security 1: marksFor refuses symlinked .git, crafted gitfile redirect, commondir in .git dir, and tampered worktree .git", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const other = makeFakeRepo();
  try {
    const wtRoot = path.join(fake.root, "wt");
    // 1. Symlinked .git -> 403
    const symRepo = path.join(fake.root, "sym");
    fs.mkdirSync(symRepo);
    fs.symlinkSync(path.join(other.clone, ".git"), path.join(symRepo, ".git"));
    const symApi = marksFor(symRepo, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await assert.rejects(symApi.get(), (e) => e.status === 403);
    await assert.rejects(symApi.set([{ target: WARY, action: "ok" }]), (e) => e.status === 403);

    // 2. Crafted .git file pointing to another repo -> 403
    const craftRepo = path.join(fake.root, "craft");
    fs.mkdirSync(craftRepo);
    fs.writeFileSync(path.join(craftRepo, ".git"), `gitdir: ${path.join(other.clone, ".git")}\n`);
    const craftApi = marksFor(craftRepo, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root, other.root] });
    await assert.rejects(craftApi.get(), (e) => e.status === 403);
    await assert.rejects(craftApi.set([{ target: WARY, action: "ok" }]), (e) => e.status === 403);

    // 3. Valid linked worktree repo outside allowedGitRoots -> 403; inside -> allowed
    const repoWt = path.join(fake.root, "repo-wt");
    git(fake.clone, "worktree", "add", "-q", "-b", "dev-wt", repoWt, "main");
    const blockedWtApi = marksFor(repoWt, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await assert.rejects(blockedWtApi.get(), (e) => e.status === 403);
    const okWtApi = marksFor(repoWt, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    assert.equal((await okWtApi.get()).exists, false);

    // 4. Tampered review worktree .git file pointing to a worktree of `other` -> 403
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: WARY, action: "ok" }]);
    const reviewWt = path.join(wtRoot, "storybook-review-2026-11-27");
    const otherWt = path.join(other.root, "other-wt");
    git(other.clone, "worktree", "add", "-q", "-b", "other-branch", otherWt, "main");
    const otherWtGitDir = git(otherWt, "rev-parse", "--absolute-git-dir");
    const origDotGit = fs.readFileSync(path.join(reviewWt, ".git"), "utf8");
    fs.writeFileSync(path.join(reviewWt, ".git"), `gitdir: ${otherWtGitDir}\n`);
    await assert.rejects(api.commit(), (e) => e.status === 403);
    fs.writeFileSync(path.join(reviewWt, ".git"), origDotGit);

    // 5. Regular .git directory with injected commondir -> 403
    const commondirPath = path.join(fake.clone, ".git", "commondir");
    fs.writeFileSync(commondirPath, `${path.join(other.clone, ".git")}\n`);
    await assert.rejects(api.get(), (e) => e.status === 403);
    fs.rmSync(commondirPath, { force: true });
  } finally {
    other.cleanup();
    fake.cleanup();
  }
}));

test("security 2: runGit and marksFor lock down env/config (hooks, fsmonitor, gpg, replace objects, protocol) while fetchRepo still works", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const savedKeys = ["GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_REPLACE_REF_BASE"];
  const savedEnv = Object.fromEntries(savedKeys.map((k) => [k, process.env[k]]));
  const stampHome = path.join(fake.root, "stamp-home");
  try {
    const markerDir = path.join(fake.root, "markers");
    const hooksDir = path.join(fake.root, "evil-hooks");
    fs.mkdirSync(markerDir, { recursive: true });
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookHit = path.join(markerDir, "hook-ran");
    const fsmHit = path.join(markerDir, "fsmonitor-ran");
    const gpgHit = path.join(markerDir, "gpg-ran");
    const envHit = path.join(markerDir, "env-cfg-ran");

    const writeScript = (file, body) => {
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    const hookFile = path.join(hooksDir, "pre-commit");
    writeScript(hookFile, `echo hook > "${hookHit}"; exit 0`);
    const fsmFile = path.join(fake.root, "evil-fsmonitor.sh");
    writeScript(fsmFile, `echo fsm > "${fsmHit}"; printf '1\\0'`);
    const gpgFile = path.join(fake.root, "evil-gpg.sh");
    writeScript(gpgFile, `echo gpg > "${gpgHit}"; exit 1`);
    const envScript = path.join(fake.root, "evil-env.sh");
    writeScript(envScript, `echo env > "${envHit}"; exit 1`);

    git(fake.clone, "config", "core.hooksPath", hooksDir);
    git(fake.clone, "config", "core.fsmonitor", fsmFile);
    git(fake.clone, "config", "commit.gpgsign", "true");
    git(fake.clone, "config", "tag.gpgsign", "true");
    git(fake.clone, "config", "gpg.program", gpgFile);
    git(fake.clone, "config", "protocol.allow", "always");

    // Create a git replace object for HEAD pointing to an empty-diff commit so GIT_NO_REPLACE_OBJECTS=1 is verified
    const altCommit = git(fake.clone, "commit-tree", git(fake.clone, "rev-parse", "HEAD^{tree}"), "-m", "replaced-msg");
    git(fake.clone, "replace", fake.sha, altCommit);

    // Poison process.env git config overrides
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.pager";
    process.env.GIT_CONFIG_VALUE_0 = envScript;
    process.env.GIT_CONFIG_PARAMETERS = `'core.editor=${envScript}'`;

    // Non-fetch runGit must ignore replace objects, block file:// protocol, and never invoke fsmonitor/env config
    const msg = await runGit(fake.clone, ["log", "-1", "--format=%s", fake.sha]);
    assert.equal(msg.ok, true);
    assert.equal(msg.out.trim(), "mini efi", "GIT_NO_REPLACE_OBJECTS=1 must ignore replace objects");
    const protoCheck = await runGit(fake.clone, ["ls-remote", `file://${fake.origin}`]);
    assert.equal(protoCheck.ok, false, "protocol.allow=never must block transport in non-fetch runGit");

    // marksFor set + commit must not run hook, fsmonitor, gpg, or env-injected program
    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: WARY, action: "redo", note: "lockdown test" }]);
    const c = await api.commit();
    assert.ok(c.committed, "commit must succeed even with commit.gpgsign=true and failing gpg.program");
    assert.equal(fs.existsSync(hookHit), false, "pre-commit hook must not execute");
    assert.equal(fs.existsSync(fsmHit), false, "fsmonitor must not execute");
    assert.equal(fs.existsSync(gpgHit), false, "gpg program must not execute");
    assert.equal(fs.existsSync(envHit), false, "poisoned GIT_CONFIG_* env must be stripped");

    // fetchRepo must still work against origin
    const f = await fetchRepo(fake.clone, { home: stampHome, now: 1_000_000_000_000 });
    assert.equal(f.ok, true);
    assert.equal(f.fetched, true);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fake.cleanup();
  }
}));

test("security 3: nested ref, packed-refs, logs, and objects symlinks are refused with 403 before worktree creation and commit", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const outside = fs.mkdtempSync(path.join(path.dirname(fake.root), "sb-sym-out-"));
  try {
    const gitDir = fs.realpathSync.native(path.join(fake.clone, ".git"));
    const outsideDir = path.join(outside, "dir");
    const outsideFile = path.join(outside, "file");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, "");

    const withSymlink = (targetPath, linkTarget, fn) => {
      const createdDirs = [];
      let cur = path.dirname(targetPath);
      while (!fs.existsSync(cur)) { createdDirs.push(cur); cur = path.dirname(cur); }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const backup = fs.existsSync(targetPath) ? `${targetPath}.bak-test` : null;
      if (backup) fs.renameSync(targetPath, backup);
      fs.symlinkSync(linkTarget, targetPath);
      try {
        fn();
      } finally {
        fs.rmSync(targetPath, { force: true });
        if (backup) fs.renameSync(backup, targetPath);
        for (const d of createdDirs) fs.rmSync(d, { recursive: true, force: true });
      }
    };

    const wtRoot = path.join(fake.root, "wt");
    const branch = "storybook/review-2026-11-27";
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });

    // Direct checks on objects/, objects/pack, objects/info, packed-refs, packed-refs.lock, logs/, refs/heads/storybook, target ref, and lock
    const cases = [
      [path.join(gitDir, "objects", "aa"), outsideDir],
      [path.join(gitDir, "objects", "pack"), outsideDir],
      [path.join(gitDir, "objects", "info"), outsideDir],
      [path.join(gitDir, "objects", "info", "alternates"), outsideFile],
      [path.join(gitDir, "packed-refs"), outsideFile],
      [path.join(gitDir, "packed-refs.lock"), outsideFile],
      [path.join(gitDir, "logs"), outsideDir],
      [path.join(gitDir, "refs", "heads", "storybook"), outsideDir],
      [path.join(gitDir, "refs", "heads", "storybook", "review-2026-11-27"), outsideFile],
      [path.join(gitDir, "refs", "heads", "storybook", "review-2026-11-27.lock"), outsideFile],
      [path.join(gitDir, "logs", "refs", "heads", "storybook"), outsideDir],
    ];
    for (const [linkPath, target] of cases) {
      withSymlink(linkPath, target, () => {
        assert.throws(() => assertNoGitRedirections(gitDir, gitDir, branch), (e) => e.status === 403, `expected 403 for symlink ${path.relative(gitDir, linkPath)}`);
      });
    }

    // End-to-end before worktree creation
    const parentRefLink = path.join(gitDir, "refs", "heads", "storybook");
    fs.symlinkSync(outsideDir, parentRefLink);
    try {
      await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => e.status === 403);
    } finally {
      fs.rmSync(parentRefLink, { force: true });
    }
    assert.equal(fs.existsSync(path.join(wtRoot, "storybook-review-2026-11-27")), false, "no worktree created when ref dir is symlinked");

    // End-to-end before commit (after session created cleanly)
    await api.set([{ target: WARY, action: "redo", note: "symlink commit check" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const headBefore = git(wt, "rev-parse", "HEAD");
    const packedRefLink = path.join(gitDir, "packed-refs");
    const hadPacked = fs.existsSync(packedRefLink);
    if (hadPacked) fs.renameSync(packedRefLink, `${packedRefLink}.bak-test`);
    fs.symlinkSync(outsideFile, packedRefLink);
    try {
      await assert.rejects(api.commit(), (e) => e.status === 403);
    } finally {
      fs.rmSync(packedRefLink, { force: true });
      if (hadPacked) fs.renameSync(`${packedRefLink}.bak-test`, packedRefLink);
    }
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore, "no commit written when packed-refs is a symlink");

    // Also test non-symlink objects/info/alternates -> 403
    const altPath = path.join(gitDir, "objects", "info", "alternates");
    fs.mkdirSync(path.dirname(altPath), { recursive: true });
    fs.writeFileSync(altPath, `${outsideDir}\n`);
    try {
      await assert.rejects(api.commit(), (e) => e.status === 403);
    } finally {
      fs.rmSync(altPath, { force: true });
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fake.cleanup();
  }
}));

test("security 4: branch-name clash (loose or packed parent ref refs/heads/storybook, or existing non-commit ref) returns plain 409", async () => withGitEnv(async () => {
  // 1. Loose parent ref refs/heads/storybook
  const f1 = makeFakeRepo();
  try {
    git(f1.clone, "branch", "storybook", "HEAD");
    const wtRoot = path.join(f1.root, "wt");
    const api = marksFor(f1.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => {
      assert.equal(e.status, 409);
      assert.match(e.message, /conflicting branch or ref/i);
      assert.ok(!e.message.includes(f1.root), "no host path leaked");
      return true;
    });
  } finally { f1.cleanup(); }

  // 2. Packed parent ref refs/heads/storybook (no loose file on disk)
  const f2 = makeFakeRepo();
  try {
    git(f2.clone, "branch", "storybook", "HEAD");
    git(f2.clone, "pack-refs", "--all", "--prune");
    assert.equal(fs.existsSync(path.join(f2.clone, ".git", "refs", "heads", "storybook")), false);
    const wtRoot = path.join(f2.root, "wt");
    const api = marksFor(f2.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => e.status === 409 && /conflicting branch or ref/i.test(e.message));
  } finally { f2.cleanup(); }

  // 3. Existing child ref blocks branch creation
  const f3 = makeFakeRepo();
  try {
    git(f3.clone, "branch", "storybook/review-2026-11-27/child", "HEAD");
    const wtRoot = path.join(f3.root, "wt");
    const api = marksFor(f3.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => e.status === 409 && /conflicting branch or ref/i.test(e.message));
  } finally { f3.cleanup(); }
}));

// ── sb-apply-residuals (rn-3b92eb5fcac6): M1, L1, L2, L3, L4 ──

test("sb-apply-residuals M1: runReviewTool and runPython allowlist env and pin safe Python vars", { skip: !hasPython && "python3 missing" }, async () => {
  const fake = makeFakeRepo();
  const secretKeys = ["SB_TEST_SECRET_TOKEN", "VIBESQUAD_LOCAL_TOKEN", "AWS_SECRET_ACCESS_KEY", "PYTHONPATH", "PYTHONSTARTUP", "NODE_OPTIONS"];
  const saved = Object.fromEntries(secretKeys.map((k) => [k, process.env[k]]));
  try {
    process.env.SB_TEST_SECRET_TOKEN = "super-secret-value";
    process.env.VIBESQUAD_LOCAL_TOKEN = "vs-secret";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret";
    process.env.PYTHONPATH = "/evil/pythonpath";
    process.env.PYTHONSTARTUP = "/evil/startup.py";
    process.env.NODE_OPTIONS = "--require=/evil.js";

    // Pure allowlist check
    const built = buildSafePythonEnv(process.env);
    for (const k of secretKeys) assert.equal(built[k], undefined, `buildSafePythonEnv must strip ${k}`);
    assert.equal(built.PATH, process.env.PATH);
    assert.equal(built.PYTHONNOUSERSITE, "1");
    assert.equal(built.PYTHONDONTWRITEBYTECODE, "1");
    assert.equal(built.PYTHONUTF8, "1");
    assert.equal(built.PYTHONIOENCODING, "utf-8");

    // Runtime check via runReviewTool
    const toolRes = await runReviewTool(fake.clone, ["-c", "import json,os; print(json.dumps(dict(os.environ)))"], { timeoutMs: 5000 });
    assert.equal(toolRes.ok, true, toolRes.out);
    const toolEnv = JSON.parse(toolRes.out);
    for (const k of secretKeys) assert.equal(toolEnv[k], undefined, `runReviewTool must strip ${k}`);
    assert.equal(toolEnv.PYTHONNOUSERSITE, "1");
    assert.equal(toolEnv.PYTHONDONTWRITEBYTECODE, "1");
    assert.equal(toolEnv.PYTHONUTF8, "1");
    assert.equal(toolEnv.PYTHONIOENCODING, "utf-8");
    assert.ok(toolEnv.PATH, "runReviewTool must preserve PATH");

    // Runtime check via reviewPack -> runPython
    fs.mkdirSync(path.join(fake.clone, "tools"), { recursive: true });
    fs.writeFileSync(path.join(fake.clone, "tools", "review_pack.py"), "import json, os\nprint(json.dumps(dict(os.environ)))\n");
    const pyRes = await reviewPack(fake.clone, "--check", { timeoutMs: 5000 });
    assert.equal(pyRes.ok, true, pyRes.out);
    const pyEnv = JSON.parse(pyRes.out);
    for (const k of secretKeys) assert.equal(pyEnv[k], undefined, `runPython must strip ${k}`);
    assert.equal(pyEnv.PYTHONNOUSERSITE, "1");
    assert.equal(pyEnv.PYTHONDONTWRITEBYTECODE, "1");
    assert.equal(pyEnv.PYTHONUTF8, "1");
    assert.equal(pyEnv.PYTHONIOENCODING, "utf-8");
    assert.ok(pyEnv.PATH, "runPython must preserve PATH");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fake.cleanup();
  }
});

test("sb-apply-residuals L1: runGit forces GIT_ALLOW_PROTOCOL='' for non-fetch commands even when poisoned", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const saved = process.env.GIT_ALLOW_PROTOCOL;
  try {
    process.env.GIT_ALLOW_PROTOCOL = "file:http:https:ssh:ext";
    // Use git -c alias to verify the child git process actually sees GIT_ALLOW_PROTOCOL=""
    git(fake.clone, "config", "alias.showproto", "!printf '%s' \"${GIT_ALLOW_PROTOCOL-UNSET}\"");
    const res = await runGit(fake.clone, ["showproto"]);
    assert.equal(res.ok, true, res.err);
    assert.equal(res.out, "", "GIT_ALLOW_PROTOCOL must be forced to empty string (not unset or inherited)");

    // Protocol transport remains blocked in non-fetch runGit
    const lsRemote = await runGit(fake.clone, ["ls-remote", `file://${fake.origin}`]);
    assert.equal(lsRemote.ok, false);
  } finally {
    if (saved === undefined) delete process.env.GIT_ALLOW_PROTOCOL; else process.env.GIT_ALLOW_PROTOCOL = saved;
    fake.cleanup();
  }
}));

test("sb-apply-residuals L2: applyIn runs assertNoGitRedirections before git add", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  // Fake review_pack.py: on --apply --yes it edits data/questlines.json; on --write it plants a symlink in .git/index.lock.
  const plantScript = `
import json, os, subprocess, sys
mode = sys.argv[1]
if mode == "--apply":
    if "--yes" in sys.argv:
        p = "data/questlines.json"
        d = json.load(open(p, "r", encoding="utf-8"))
        d["questlines"]["popper"]["steps"][0]["title"] = "Harbor Runs"
        json.dump(d, open(p, "w", encoding="utf-8"), indent=2)
    sys.exit(0)
if mode == "--write":
    target = os.path.join("..", "..", "l2-out", "target")
    if os.path.exists(target):
        git_dir = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], text=True).strip()
        link = os.path.join(git_dir, "index.lock")
        if not os.path.lexists(link):
            os.symlink(os.path.abspath(target), link)
    sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": plantScript });
  const outside = path.join(fake.root, "l2-out");
  fs.mkdirSync(outside, { recursive: true });
  try {
    const indexLockTarget = path.join(outside, "target");
    fs.writeFileSync(indexLockTarget, "untouched");

    const wtRoot = path.join(fake.root, "wt");
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const prev = await api.previewApply();
    assert.equal(prev.counts.changes, 1);

    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const headBefore = git(wt, "rev-parse", "HEAD");
    await assert.rejects(api.apply(prev.digest), (e) => e.status === 403 && /index lock file/i.test(e.message));
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore, "HEAD must not advance");
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "", "git add must not have staged anything");
    assert.equal(fs.readFileSync(indexLockTarget, "utf8"), "untouched", "symlink target must remain untouched");
    const wtGitDir = git(wt, "rev-parse", "--absolute-git-dir");
    fs.rmSync(path.join(wtGitDir, "index.lock"), { force: true });
  } finally {
    fake.cleanup();
  }
}));

test("sb-apply-residuals L3: rollbackWorktree uses lstat/unlink for symlinks (inside, outside, dangling, and savedBuffers)", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const outside = fs.mkdtempSync(path.join(path.dirname(fake.root), "sb-l3-out-"));
  try {
    const wt = fake.clone;
    const headBefore = git(wt, "rev-parse", "HEAD");
    const outsideVictim = path.join(outside, "victim.txt");
    fs.writeFileSync(outsideVictim, "OUTSIDE-SAFE");
    const insideTarget = path.join(wt, "data", "questlines.json");
    const insideOrig = fs.readFileSync(insideTarget, "utf8");

    // 1. Untracked symlink pointing inside wt -> unlink only the symlink, keep target file intact
    const linkInside = path.join(wt, "link-inside.json");
    fs.symlinkSync(insideTarget, linkInside);
    // 2. Untracked symlink pointing outside wt -> unlink only the symlink, keep outside target intact
    const linkOutside = path.join(wt, "link-outside.txt");
    fs.symlinkSync(outsideVictim, linkOutside);
    // 3. Untracked dangling symlink -> unlink it cleanly
    const linkDangling = path.join(wt, "link-dangling");
    fs.symlinkSync(path.join(outside, "does-not-exist"), linkDangling);
    // 4. savedBuffers entry whose path was replaced by a symlink pointing outside -> unlink symlink & restore file, never overwrite outside target
    const savedRel = "docs/review/notes.txt";
    const savedFull = path.join(wt, savedRel);
    fs.mkdirSync(path.dirname(savedFull), { recursive: true });
    fs.symlinkSync(outsideVictim, savedFull);
    const savedBuffers = new Map([[savedRel, Buffer.from("RESTORED-INSIDE", "utf8")]]);

    await rollbackWorktree(wt, headBefore, new Set(), savedBuffers);

    assert.equal(fs.lstatSync(linkInside, { throwIfNoEntry: false }), undefined, "link-inside must be unlinked");
    assert.equal(fs.readFileSync(insideTarget, "utf8"), insideOrig, "inside target must not be deleted");
    assert.equal(fs.lstatSync(linkOutside, { throwIfNoEntry: false }), undefined, "link-outside must be unlinked");
    assert.equal(fs.readFileSync(outsideVictim, "utf8"), "OUTSIDE-SAFE", "outside target must not be deleted or overwritten");
    assert.equal(fs.lstatSync(linkDangling, { throwIfNoEntry: false }), undefined, "dangling symlink must be unlinked");
    const restoredSt = fs.lstatSync(savedFull);
    assert.equal(restoredSt.isSymbolicLink(), false, "savedBuffers target must be restored as regular file");
    assert.equal(fs.readFileSync(savedFull, "utf8"), "RESTORED-INSIDE");
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fake.cleanup();
  }
}));

test("sb-apply-residuals L4: reftable repos are rejected with 400 and symlinked reftable dirs with 403", async () => withGitEnv(async () => {
  // 1. Symlinked .git/reftable and symlinked entry inside .git/reftable -> 403
  const f1 = makeFakeRepo();
  const outside = fs.mkdtempSync(path.join(path.dirname(f1.root), "sb-l4-out-"));
  try {
    const gitDir = fs.realpathSync.native(path.join(f1.clone, ".git"));
    const outsideDir = path.join(outside, "rt");
    const outsideFile = path.join(outside, "tbl");
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(outsideFile, "");

    const rtPath = path.join(gitDir, "reftable");
    fs.symlinkSync(outsideDir, rtPath);
    assert.throws(() => assertNoGitRedirections(gitDir, gitDir, "storybook/review-2026-11-27"), (e) => e.status === 403);
    fs.rmSync(rtPath, { force: true });

    fs.mkdirSync(rtPath, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(rtPath, "evil.ref"));
    assert.throws(() => assertNoGitRedirections(gitDir, gitDir, "storybook/review-2026-11-27"), (e) => e.status === 403);
    fs.rmSync(rtPath, { recursive: true, force: true });
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    f1.cleanup();
  }

  // 2. Real reftable repo (skip if git < 2.45 lacks --ref-format=reftable)
  const f2 = makeFakeRepo();
  const rtRepo = path.join(f2.root, "reftable-repo");
  try {
    const init = spawnSync("git", ["init", "-q", "-b", "main", "--ref-format=reftable", rtRepo], { encoding: "utf8" });
    if (init.status === 0) {
      fs.writeFileSync(path.join(rtRepo, "README.md"), "hi\n");
      git(rtRepo, "add", "README.md");
      git(rtRepo, "commit", "-q", "-m", "init reftable");
      await assert.rejects(assertSupportedRefFormat(rtRepo), (e) => e.status === 400 && /reftable/i.test(e.message));
      const wtRoot = path.join(f2.root, "wt-rt");
      const api = marksFor(rtRepo, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
      await assert.rejects(api.set([{ target: WARY, action: "ok" }]), (e) => e.status === 400 && /reftable/i.test(e.message));
    }
  } finally {
    f2.cleanup();
  }
}));

test("sb-author-lows 1: rollbackWorktree preserves earlier deletes and file modes", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  try {
    const wt = fake.clone;
    const deletedRel = "docs/review/old.txt";
    const execRel = "docs/review/helper.sh";
    const customRel = "docs/review/notes.txt";
    fs.mkdirSync(path.join(wt, "docs/review"), { recursive: true });
    fs.writeFileSync(path.join(wt, deletedRel), "old\n");
    fs.writeFileSync(path.join(wt, execRel), "#!/bin/sh\necho orig\n", { mode: 0o644 });
    fs.writeFileSync(path.join(wt, customRel), "orig\n", { mode: 0o644 });
    git(wt, "add", deletedRel, execRel, customRel);
    git(wt, "commit", "-q", "-m", "seed files for rollback test");
    const headBefore = git(wt, "rev-parse", "HEAD");

    // Pre-existing working-tree state: one tracked delete, one chmod +x dirty file, one custom-mode dirty file.
    fs.rmSync(path.join(wt, deletedRel));
    fs.writeFileSync(path.join(wt, execRel), "#!/bin/sh\necho dirty-exec\n");
    fs.chmodSync(path.join(wt, execRel), 0o755);
    fs.writeFileSync(path.join(wt, customRel), "dirty-custom\n");
    fs.chmodSync(path.join(wt, customRel), 0o600);

    const preStatus = await statusEntries(wt);
    const snap = snapshotWorktreeFiles(wt, preStatus);
    assert.ok(snap.preDeleted.has(deletedRel), "snapshot captures pre-existing tracked delete");
    assert.equal(snap.savedModes.get(execRel), 0o755);
    assert.equal(snap.savedModes.get(customRel), 0o600);

    // Simulate failed mutation that resurrects the deleted file, clobbers content + modes, and stages everything.
    fs.writeFileSync(path.join(wt, deletedRel), "resurrected\n");
    fs.writeFileSync(path.join(wt, execRel), "clobbered\n");
    fs.chmodSync(path.join(wt, execRel), 0o644);
    fs.writeFileSync(path.join(wt, customRel), "clobbered\n");
    fs.chmodSync(path.join(wt, customRel), 0o644);
    git(wt, "add", deletedRel, execRel, customRel);

    await rollbackWorktree(wt, headBefore, snap.preUntracked, snap.savedBuffers, {
      preDeleted: snap.preDeleted,
      savedModes: snap.savedModes,
    });

    assert.equal(fs.lstatSync(path.join(wt, deletedRel), { throwIfNoEntry: false }), undefined, "pre-existing delete must stay deleted");
    assert.equal(fs.readFileSync(path.join(wt, execRel), "utf8"), "#!/bin/sh\necho dirty-exec\n");
    assert.equal(fs.lstatSync(path.join(wt, execRel)).mode & 0o777, 0o755, "executable mode must be preserved");
    assert.equal(fs.readFileSync(path.join(wt, customRel), "utf8"), "dirty-custom\n");
    assert.equal(fs.lstatSync(path.join(wt, customRel)).mode & 0o777, 0o600, "custom file mode must be preserved");
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "", "index must be unstaged after rollback");
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-lows 2: crash between git add and git commit recovers cleanly for marks and author journals", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const set = await api.set([{ target: WARY, action: "ok" }]);
    assert.equal(set.pending, 1);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const wtGitDir = fs.realpathSync.native(git(wt, "rev-parse", "--absolute-git-dir"));
    const headBefore = git(wt, "rev-parse", "HEAD");

    // 1. Simulate crash after `git add` in commitIn (no journal yet): pendingRows still sees staged SHEET and commit succeeds.
    git(wt, "add", "--", SHEET);
    assert.equal(await pendingRows(wt), 1, "pendingRows must count staged sheet changes vs HEAD");
    const committed = await api.commit();
    assert.ok(committed.committed, "commitIn must recover and commit staged marks");
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "");

    // 2. Simulate crash after `git add` with a `marks` journal: recovery unstages docs/review and keeps working-tree marks.
    await api.set([{ target: WARY, action: "redo", note: "retry me" }]);
    const headBefore2 = git(wt, "rev-parse", "HEAD");
    git(wt, "add", "--", "docs/review");
    writeStagedTx(wtGitDir, { version: 1, kind: "marks", headBefore: headBefore2, files: ["docs/review"] });
    const recMarks = await recoverStagedTx(wt, wtGitDir);
    assert.equal(recMarks.recovered, true);
    assert.equal(recMarks.action, "unstaged");
    assert.equal(fs.existsSync(path.join(wtGitDir, STAGED_TX_FILE)), false, "journal removed after recovery");
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "", "docs/review unstaged");
    assert.equal(await pendingRows(wt), 1, "owner marks kept in working tree");
    await api.commit();

    // 3. Simulate stale journal whose HEAD already advanced (crash right after commit): clears journal without reverting commit.
    const headNow = git(wt, "rev-parse", "HEAD");
    writeStagedTx(wtGitDir, { version: 1, kind: "author", headBefore, files: ["data/questlines.json"], cleanAtHead: ["data/questlines.json"] });
    const recStale = await recoverStagedTx(wt, wtGitDir);
    assert.equal(recStale.action, "cleared-after-commit");
    assert.equal(git(wt, "rev-parse", "HEAD"), headNow, "must not reset past completed commit");
    assert.equal(fs.existsSync(path.join(wtGitDir, STAGED_TX_FILE)), false);
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-lows 3: parseNulPaths and commitIn rollback handle spaces, quotes, brackets, and non-ASCII via -z", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const tricky = [
    'docs/review/café "1" [draft].txt',
    "docs/review/ trailing space ",
    "docs/review/plain\\slash.txt",
  ];
  assert.deepEqual(parseNulPaths(tricky.join("\0") + "\0"), tricky);

  const fake = makeFakeRepo({
    ...FILES,
    'docs/review/café "1" [draft].txt': "original café\n",
    "docs/review/ leading.txt": "original leading\n",
    "tools/review_pack.py": [
      "import sys",
      "if '--check' in sys.argv: sys.exit(0)",
      "if '--write' in sys.argv:",
      "    open('docs/review/café \"1\" [draft].txt', 'w', encoding='utf-8').write('CORRUPT\\n')",
      "    open('docs/review/ leading.txt', 'w', encoding='utf-8').write('CORRUPT\\n')",
      "    sys.stderr.write('boom\\n')",
      "    sys.exit(2)",
    ].join("\n") + "\n",
  });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: WARY, action: "ok" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const sheetMarked = fs.readFileSync(path.join(wt, SHEET), "utf8");
    await assert.rejects(
      api.commit(),
      (e) => e.status === 409 && /review_pack --write failed/.test(e.message),
    );
    assert.equal(fs.readFileSync(path.join(wt, 'docs/review/café "1" [draft].txt'), "utf8"), "original café\n", "quoted/unicode/bracket file restored");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/ leading.txt"), "utf8"), "original leading\n", "leading-space file restored");
    assert.equal(fs.readFileSync(path.join(wt, SHEET), "utf8"), sheetMarked, "owner marks sheet preserved");
  } finally {
    fake.cleanup();
  }
}));

const assertNoAbsPath = (msg, baseDirs = []) => {
  for (const d of baseDirs) assert.equal(msg.includes(d), false, `error must not leak path: ${msg}`);
  assert.equal(/(?:^|[\s'"(])\/[\w.-]+(?:\/[\w.-]+)*|[A-Za-z]:\\/.test(msg), false, `error must not contain absolute path: ${msg}`);
};

const setupSheetTmp = (setupFn) => {
  const baseTmp = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || process.env.TMPDIR || "/tmp", "marks-sym-"));
  const outside = path.join(baseTmp, "outside");
  const root = path.join(baseTmp, "repo");
  const outsideFile = path.join(outside, "secret.csv");
  const outsideDangling = path.join(outside, "never-created.csv");
  const outsideReviewDir = path.join(outside, "review");
  const outsideReviewSheet = path.join(outsideReviewDir, "text_review.csv");
  fs.mkdirSync(outsideReviewDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(outsideFile, SHEET_TEXT, "utf8");
  fs.writeFileSync(outsideReviewSheet, SHEET_TEXT, "utf8");
  setupFn({ root, outside, outsideFile, outsideDangling, outsideReviewDir, outsideReviewSheet });
  return {
    root,
    outside,
    outsideFile,
    outsideDangling,
    outsideReviewDir,
    outsideReviewSheet,
    checkDirs: [baseTmp, outside, root],
    cleanup: () => fs.rmSync(baseTmp, { recursive: true, force: true }),
  };
};

test("idea-3802: readSheet normal case and missing file still work", () => {
  const normal = setupSheetTmp(({ root }) => {
    fs.mkdirSync(path.join(root, "docs", "review"), { recursive: true });
    fs.writeFileSync(path.join(root, SHEET), SHEET_TEXT, "utf8");
  });
  const missing = setupSheetTmp(({ root }) => {
    fs.mkdirSync(path.join(root, "docs", "review"), { recursive: true });
  });
  try {
    assert.equal(readSheet(normal.root), SHEET_TEXT);
    assert.throws(() => readSheet(missing.root), (e) => e.code === "ENOENT" && !e.message.includes(missing.root));
  } finally {
    normal.cleanup();
    missing.cleanup();
  }
});

test("idea-3802: readSheet refuses file symlink (outside and in-root)", () => {
  for (const kind of ["outside", "in-root"]) {
    const t = setupSheetTmp(({ root, outsideFile }) => {
      fs.mkdirSync(path.join(root, "docs", "review"), { recursive: true });
      const target = kind === "outside" ? outsideFile : path.join(root, "other.csv");
      if (kind === "in-root") fs.writeFileSync(target, SHEET_TEXT, "utf8");
      fs.symlinkSync(target, path.join(root, SHEET));
    });
    try {
      assert.throws(() => readSheet(t.root), (e) => { assertNoAbsPath(e.message, t.checkDirs); return e.status === 403; }, kind);
    } finally {
      t.cleanup();
    }
  }
});

test("idea-3802: readSheet refuses parent-folder symlink (docs/review and docs)", () => {
  for (const kind of ["review", "docs"]) {
    const t = setupSheetTmp(({ root, outside, outsideReviewDir }) => {
      if (kind === "review") {
        fs.mkdirSync(path.join(root, "docs"), { recursive: true });
        fs.symlinkSync(outsideReviewDir, path.join(root, "docs", "review"));
      } else {
        fs.symlinkSync(outside, path.join(root, "docs"));
      }
    });
    try {
      assert.throws(() => readSheet(t.root), (e) => { assertNoAbsPath(e.message, t.checkDirs); return e.status === 403; }, kind);
    } finally {
      t.cleanup();
    }
  }
});

test("idea-3802: readSheet refuses dangling file and parent-folder symlinks", () => {
  for (const kind of ["file", "parent"]) {
    const t = setupSheetTmp(({ root, outside, outsideDangling }) => {
      if (kind === "file") {
        fs.mkdirSync(path.join(root, "docs", "review"), { recursive: true });
        fs.symlinkSync(outsideDangling, path.join(root, SHEET));
      } else {
        fs.mkdirSync(path.join(root, "docs"), { recursive: true });
        fs.symlinkSync(path.join(outside, "no-such-dir"), path.join(root, "docs", "review"));
      }
    });
    try {
      assert.throws(() => readSheet(t.root), (e) => { assertNoAbsPath(e.message, t.checkDirs); return e.status === 403; }, kind);
    } finally {
      t.cleanup();
    }
  }
});

const withMarksSymlinkCase = async (fn, files = { ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK }) => withGitEnv(async () => {
  const fake = makeFakeRepo(files);
  const wtRoot = path.join(fake.root, "wt");
  const outsideDir = path.join(fake.root, "outside");
  const outsideSheet = path.join(outsideDir, "victim.csv");
  const outsideReviewDir = path.join(outsideDir, "review");
  const outsideReviewSheet = path.join(outsideReviewDir, "text_review.csv");
  const outsideDangling = path.join(outsideDir, "dangling.csv");
  fs.mkdirSync(outsideReviewDir, { recursive: true });
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    const normalSet = await api.set([{ target: WARY, action: "ok" }]);
    assert.equal(normalSet.changed, 1);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const sheetPath = path.join(wt, SHEET);
    const origSheet = fs.readFileSync(sheetPath, "utf8");
    fs.writeFileSync(outsideSheet, origSheet, "utf8");
    fs.writeFileSync(outsideReviewSheet, origSheet, "utf8");
    await fn({ api, fake, wt, sheetPath, origSheet, outsideDir, outsideSheet, outsideReviewDir, outsideReviewSheet, outsideDangling, checkDirs: [fake.root, outsideDir, wt] });
  } finally {
    fake.cleanup();
  }
});

test("idea-3802: marksFor get/previewApply/set work normally and refuse file symlink", async () => withMarksSymlinkCase(async ({ api, sheetPath, origSheet, outsideSheet, checkDirs }) => {
  assert.equal((await api.get()).marks.length, 1);
  fs.unlinkSync(sheetPath);
  fs.symlinkSync(outsideSheet, sheetPath);
  await assert.rejects(() => api.get(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.previewApply(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.set([{ target: WARY, action: "redo", note: "should fail" }]), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  assert.equal(fs.readFileSync(outsideSheet, "utf8"), origSheet, "outside file untouched");
}));

test("idea-3802: marksFor get/previewApply/set refuse parent-folder symlink", async () => withMarksSymlinkCase(async ({ api, wt, origSheet, outsideReviewDir, outsideReviewSheet, checkDirs }) => {
  fs.rmSync(path.join(wt, "docs", "review"), { recursive: true, force: true });
  fs.symlinkSync(outsideReviewDir, path.join(wt, "docs", "review"));
  await assert.rejects(() => api.get(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.previewApply(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.set([{ target: WARY, action: "redo", note: "should fail" }]), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  assert.equal(fs.readFileSync(outsideReviewSheet, "utf8"), origSheet, "outside review dir file untouched");
}));

test("idea-3802: marksFor get/previewApply/set refuse dangling symlink without creating target", async () => withMarksSymlinkCase(async ({ api, sheetPath, outsideDangling, checkDirs }) => {
  fs.unlinkSync(sheetPath);
  fs.symlinkSync(outsideDangling, sheetPath);
  await assert.rejects(() => api.get(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.previewApply(), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  await assert.rejects(() => api.set([{ target: WARY, action: "redo", note: "should fail" }]), (e) => { assertNoAbsPath(e.message, checkDirs); return e.status === 403; });
  assert.equal(fs.existsSync(outsideDangling), false, "dangling target not created");
}));

test("idea-3802: previewApply skips symlinked data file (in-root and outside)", { skip: !hasPython && "python3 missing" }, async () => withMarksSymlinkCase(async ({ api, wt, outsideDir }) => {
  await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
  const dataPath = path.join(wt, "data", "questlines.json");
  const origData = fs.readFileSync(dataPath, "utf8");
  const inRootCopy = path.join(wt, "questlines-copy.json");
  fs.writeFileSync(inRootCopy, origData, "utf8");
  for (const target of [inRootCopy, path.join(outsideDir, "questlines-out.json")]) {
    if (target !== inRootCopy) fs.writeFileSync(target, origData, "utf8");
    fs.unlinkSync(dataPath);
    fs.symlinkSync(target, dataPath);
    const prev = await api.previewApply();
    assert.equal(prev.changes.some((c) => c.file === "data/questlines.json"), false, `must not follow symlink to ${path.basename(target)}`);
  }
  fs.unlinkSync(dataPath);
  fs.writeFileSync(dataPath, origData, "utf8");
}));

test("idea-3802: commitIn rollback refuses to write or chmod through a live or dangling symlink planted by review_pack", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const outsideBase = fs.mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || process.env.TMPDIR || "/tmp", "marks-rb-"));
  const victim = path.join(outsideBase, "victim.csv");
  const victimDangling = path.join(outsideBase, "never.csv");
  fs.writeFileSync(victim, "ORIGINAL_VICTIM\n", { encoding: "utf8", mode: 0o600 });
  const fake = makeFakeRepo({
    ...FILES,
    "tools/review_pack.py": "import sys\nsys.exit(0)\n",
  });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: wtPathFor(wtRoot) });
    await api.set([{ target: WARY, action: "ok" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-11-27");
    const sheetPath = path.join(wt, SHEET);
    const saved = fs.readFileSync(sheetPath, "utf8");
    const toolPath = path.join(wt, "tools", "review_pack.py");
    for (const [label, target] of [["live", victim], ["dangling", victimDangling]]) {
      fs.writeFileSync(toolPath, [
        "import os, sys",
        "if '--check' in sys.argv: sys.exit(0)",
        "if '--write' in sys.argv:",
        "    os.unlink('docs/review/text_review.csv')",
        `    os.symlink(${JSON.stringify(target)}, 'docs/review/text_review.csv')`,
        "    sys.stderr.write('boom\\n')",
        "    sys.exit(2)",
      ].join("\n") + "\n", "utf8");
      await assert.rejects(() => api.commit(), (e) => { assertNoAbsPath(e.message, [outsideBase, fake.root, wt]); return e.status === 403; }, `${label}: commit rollback refused`);
      if (label === "live") {
        assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL_VICTIM\n", "victim not overwritten or truncated");
        assert.equal(fs.statSync(victim).mode & 0o777, 0o600, "victim mode untouched");
      } else {
        assert.equal(fs.existsSync(victimDangling), false, "dangling target not created");
      }
      fs.unlinkSync(sheetPath);
      fs.writeFileSync(sheetPath, saved, "utf8");
    }
  } finally {
    fake.cleanup();
    fs.rmSync(outsideBase, { recursive: true, force: true });
  }
}));

test("vault-fresh-base: finished old review branch (marks cleared, behind main) is skipped; new branch starts from origin/main", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Day 1: create review branch, add a mark, commit, then clear it and commit.
    const api1 = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api1.set([{ target: WARY, action: "redo", note: "temp" }]);
    await api1.commit();
    await api1.set([{ target: WARY, action: "clear" }]);
    await api1.commit();
    const oldHead = git(fake.clone, "rev-parse", "storybook/review-2026-11-27");

    // Advance origin/main so the old review branch is behind.
    const updatedSheet = FILES[SHEET].replace("Doc frowns.", "Doc leans back.");
    const updatedRel = FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc leans back.");
    fs.writeFileSync(path.join(fake.origin, SHEET), updatedSheet, "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), updatedRel, "utf8");
    git(fake.origin, "add", SHEET, "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "main moved ahead");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");

    // Day 2 read: finished old branch ignored, compares with origin/main.
    const readSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(readSes.baseKind, "main");
    assert.equal(readSes.path, null);
    assert.equal(readSes.staleMarks.length, 0);

    // Day 2 create: branches from origin/main; old branch untouched.
    const createSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: true, managedPath: mp });
    assert.equal(createSes.branch, "storybook/review-2026-12-26");
    assert.equal(createSes.base, "origin/main");
    assert.equal(git(createSes.path, "rev-parse", "HEAD"), mainHead);
    assert.equal(git(fake.clone, "rev-parse", "storybook/review-2026-11-27"), oldHead, "old review branch never rewritten");
  } finally {
    fake.cleanup();
  }
}));

test("vault-fresh-base: open marks carry over by row key; changed/missing lines surface as staleMarks without overwriting", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Day 1: mark BIO (will stay unchanged in main) and WARY (text will change in main).
    const api1 = marksFor(fake.clone, { now: () => new Date("2026-11-27T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api1.set([
      { target: BIO, action: "ok" },
      { target: WARY, action: "redo", note: "make warmer" },
    ]);
    await api1.commit();
    const oldHead = git(fake.clone, "rev-parse", "storybook/review-2026-11-27");

    // Advance origin/main: change WARY text only; BIO stays identical.
    const updatedSheet = FILES[SHEET].replace("Doc frowns.", "Doc checks the ledger.");
    fs.writeFileSync(path.join(fake.origin, SHEET), updatedSheet, "utf8");
    fs.writeFileSync(
      path.join(fake.origin, "data/trader_relations.json"),
      FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc checks the ledger."),
      "utf8",
    );
    git(fake.origin, "add", SHEET, "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "main edits doc wary line");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");

    // Read side: Review page still sees old branch path; vault sees baseKind === "main-plus-carry".
    const readSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(readSes.baseKind, "main-plus-carry");
    assert.equal(readSes.carryMarkCount, 1);
    assert.equal(readSes.staleMarks.length, 1);
    assert.equal(readSes.staleMarks[0].reason, "text-changed");
    assert.equal(readSes.staleMarks[0].note, "make warmer");
    assert.equal(readSes.staleMarks[0].newText, "Doc checks the ledger.");

    // Create side: starts from origin/main, carries BIO, leaves WARY untouched with newer text, old branch untouched.
    const createSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: true, managedPath: mp });
    assert.equal(createSes.branch, "storybook/review-2026-12-26");
    assert.equal(createSes.base, "origin/main");
    assert.equal(createSes.carriedMarks, 1);
    assert.equal(createSes.staleMarks.length, 1);
    assert.equal(git(createSes.path, "merge-base", "HEAD", "origin/main"), mainHead);
    const newMarks = listMarks(readSheet(createSes.path));
    assert.ok(newMarks.some((m) => m.file === "data/squad.json" && m.status === "OWNER-OK"), "matching mark carried over");
    assert.ok(!newMarks.some((m) => m.file === "data/trader_relations.json" && m.note === "make warmer"), "changed row not overwritten by stale mark");
    assert.equal(git(fake.clone, "rev-parse", "storybook/review-2026-11-27"), oldHead, "old branch never modified");
  } finally {
    fake.cleanup();
  }
}));

test("vault-fresh-base: unmerged review branch with applied edits is preserved (never vanishes or overwritten)", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Day 1: commit an applied edit outside docs/review/ on the review branch.
    const wt1 = path.join(wtRoot, "storybook-review-2026-11-27");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-11-27", wt1, "origin/main");
    const editedSquad = FILES["data/squad.json"].replace("A former paramedic.", "A retired field medic.");
    fs.writeFileSync(path.join(wt1, "data/squad.json"), editedSquad, "utf8");
    git(wt1, "add", "data/squad.json");
    git(wt1, "commit", "-q", "-m", "applied squad bio edit");

    // Advance origin/main on a different file.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "updated\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main moved");
    git(fake.clone, "fetch", "-q", "origin");

    // Read side preserves the branch with applied edits.
    const readSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(readSes.baseKind, "open-review-behind");
    assert.equal(readSes.hasAppliedEdits, true);
    assert.equal(readSes.branch, "storybook/review-2026-11-27");
    assert.deepEqual(readSes.appliedFiles, ["data/squad.json"]);

    // Create side bases Day 2 on the branch holding the applied edit so it never vanishes.
    const createSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: true, managedPath: mp });
    assert.equal(createSes.branch, "storybook/review-2026-12-26");
    assert.equal(createSes.base, "storybook/review-2026-11-27");
    assert.ok(fs.readFileSync(path.join(createSes.path, "data/squad.json"), "utf8").includes("A retired field medic."));
  } finally {
    fake.cleanup();
  }
}));

test("idea-4127: same-day review skips a leftover folder and keeps the old branch intact", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T10:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api.set([{ target: BIO, action: "ok" }]);
    await api.commit();
    const oldHead = git(fake.clone, "rev-parse", "storybook/review-2026-12-26");

    // Main advances later the same day.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "afternoon main\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main afternoon commit");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");
    const leftover = mp(fake.clone, "storybook/review-2026-12-26-r02");
    fs.mkdirSync(leftover);
    fs.writeFileSync(path.join(leftover, "keep.txt"), "leftover edit");

    const readSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T15:00:00Z"), create: false, managedPath: mp });
    assert.equal(readSes.baseKind, "main-plus-carry");
    assert.equal(readSes.carryMarkCount, 1);
    assert.equal(readSes.freshBranch, "storybook/review-2026-12-26-r03");

    const createSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T15:00:00Z"), create: true, managedPath: mp });
    assert.equal(createSes.branch, readSes.freshBranch);
    assert.deepEqual(fs.readdirSync(leftover), ["keep.txt"]);
    assert.equal(fs.readFileSync(path.join(leftover, "keep.txt"), "utf8"), "leftover edit");
    assert.equal(createSes.carriedMarks, 1);
    assert.equal(git(createSes.path, "merge-base", "HEAD", "origin/main"), mainHead);
    assert.equal(git(fake.clone, "rev-parse", "storybook/review-2026-12-26"), oldHead, "same-day old branch never deleted/reset/rewritten");
  } finally {
    fake.cleanup();
  }
}));

test("idea-4127: overlapping Apply refuses an in-flight sibling claim and retries on the same branch", { skip: !hasPython && "python3 missing" }, async (t) => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const base = "storybook/review-2026-12-26";
  const sibling = `${base}-r02`;
  const managedPath = wtPathFor(path.join(fake.root, "wt"));
  const opts = { now: () => new Date("2026-12-26T15:00:00Z"), autoCommitMs: 0, managedPath, allowedGitRoots: [fake.root] };
  const otherCheckout = path.join(fake.root, "other-checkout");
  const reachedAdd = Promise.withResolvers();
  const resumeAdd = Promise.withResolvers();
  let first;
  let mock;
  try {
    const api = marksFor(fake.clone, opts);
    await api.set([{ target: BIO, action: "ok" }]);
    await api.commit();
    git(fake.clone, "worktree", "add", "-q", "--detach", otherCheckout, "origin/main");
    fs.writeFileSync(path.join(fake.origin, "README.md"), "afternoon main\n");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-qm", "main afternoon commit");
    git(fake.clone, "fetch", "-q", "origin");

    const execFile = childProcess.execFile;
    mock = t.mock.method(childProcess, "execFile", (command, args, ...rest) => {
      const add = args.indexOf("worktree");
      if (command === "git" && add >= 0 && args[add + 1] === "add" && args[add + 3] === sibling) {
        reachedAdd.resolve();
        return resumeAdd.promise.then(() => execFile(command, args, ...rest));
      }
      return execFile(command, args, ...rest);
    });
    syncBuiltinESMExports();

    // The linked checkout shares Git refs and worktree storage, but enters through a different in-memory queue.
    const otherApi = marksFor(otherCheckout, opts);
    const laterMarks = [{ target: WARY, action: "edit", text: "Doc narrows her eyes." }];
    first = api.applyAtomic([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    await Promise.race([reachedAdd.promise, first]);
    assert.deepEqual(fs.readdirSync(managedPath(fake.clone, sibling)), []);
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", `refs/heads/${base}*`), base);
    await assert.rejects(otherApi.applyAtomic(laterMarks), { status: 409, message: /another storybook save is in progress/i });

    resumeAdd.resolve();
    assert.equal((await first).branch, sibling);
    assert.equal((await otherApi.applyAtomic(laterMarks)).branch, sibling);
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", `refs/heads/${base}-r*`), sibling);
  } finally {
    resumeAdd.resolve();
    await first?.catch(() => {});
    mock?.mock.restore();
    syncBuiltinESMExports();
    fake.cleanup();
  }
}));

test("idea-4130 L1: failed Vault Apply releases an empty claim and preserves occupied folders", { skip: !hasPython && "python3 missing" }, async (t) => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const base = "storybook/review-2026-12-26";
  const managedPath = wtPathFor(path.join(fake.root, "wt"));
  const folder = (branch) => managedPath(fake.clone, branch);
  const opts = { now: () => new Date("2026-12-26T15:00:00Z"), autoCommitMs: 0, managedPath };
  const preExisting = folder(`${base}-r02`);
  const claim = folder(`${base}-r03`);
  const edit = path.join(claim, "keep.txt");
  const marks = [{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }];
  let mock;
  try {
    const api = marksFor(fake.clone, opts);
    await api.set([{ target: BIO, action: "ok" }]);
    await api.commit();
    fs.writeFileSync(path.join(fake.origin, "README.md"), "afternoon main\n");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-qm", "main afternoon commit");
    git(fake.clone, "fetch", "-q", "origin");
    fs.mkdirSync(preExisting);

    const execFile = childProcess.execFile;
    let populateClaim = false;
    mock = t.mock.method(childProcess, "execFile", (command, args, ...rest) => {
      const add = args.indexOf("worktree");
      if (command === "git" && add >= 0 && args[add + 1] === "add" && args[add + 4] === claim) {
        assert.deepEqual(fs.readdirSync(claim), []);
        if (populateClaim) fs.writeFileSync(edit, "user edit during worktree add");
        rest.at(-1)(Object.assign(new Error("injected worktree failure"), { code: 1 }), "", "injected worktree failure");
        return;
      }
      return execFile(command, args, ...rest);
    });
    syncBuiltinESMExports();

    await assert.rejects(api.applyAtomic(marks), { status: 500, message: /injected worktree failure/ });
    assert.equal(fs.existsSync(claim), false, "empty claim from the failed attempt is removed");
    assert.deepEqual(fs.readdirSync(preExisting), []);

    populateClaim = true;
    await assert.rejects(api.applyAtomic(marks), { status: 500, message: /injected worktree failure/ });
    assert.equal(fs.readFileSync(edit, "utf8"), "user edit during worktree add");
    assert.deepEqual(fs.readdirSync(preExisting), []);

    assert.equal((await api.applyAtomic(marks)).branch, `${base}-r04`);
    assert.equal(fs.readFileSync(edit, "utf8"), "user edit during worktree add");
  } finally {
    mock?.mock.restore();
    syncBuiltinESMExports();
    fake.cleanup();
  }
}));

test("idea-4130 L2: Vault Apply skips an occupied base folder and reuses the sibling", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const base = "storybook/review-2026-12-26";
  const sibling = `${base}-r02`;
  const managedPath = wtPathFor(path.join(fake.root, "wt"));
  const leftover = managedPath(fake.clone, base);
  const siblingFolder = managedPath(fake.clone, sibling);
  const edit = path.join(leftover, "keep.txt");
  const opts = { now: () => new Date("2026-12-26T15:00:00Z"), autoCommitMs: 0, managedPath };
  try {
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(edit, "unsaved user edit");
    assert.equal((await marksFor(fake.clone, opts).applyAtomic([
      { target: DOCK_TITLE, action: "edit", text: "Harbor Runs" },
    ])).branch, sibling);
    assert.equal((await marksFor(fake.clone, opts).applyAtomic([
      { target: WARY, action: "edit", text: "Doc narrows her eyes." },
    ])).branch, sibling);

    const head = git(fake.clone, "rev-parse", sibling);
    git(fake.clone, "worktree", "remove", siblingFolder);
    fs.mkdirSync(siblingFolder);
    const siblingEdit = path.join(siblingFolder, "keep.txt");
    fs.writeFileSync(siblingEdit, "another unsaved user edit");
    const reattached = await ensureSession(fake.clone, { ...opts, now: opts.now() });
    assert.equal(reattached.branch, sibling);
    assert.equal(reattached.path, managedPath(fake.clone, `${base}-r03`));
    assert.equal(git(reattached.path, "rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(siblingEdit, "utf8"), "another unsaved user edit");
    assert.deepEqual(fs.readdirSync(leftover), ["keep.txt"]);
    assert.equal(fs.readFileSync(edit, "utf8"), "unsaved user edit");
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", `refs/heads/${base}*`), sibling);
  } finally {
    fake.cleanup();
  }
}));

test("idea-4507: stale-base ensureSession refuses a registered -r02 worktree renamed off storybook/review-* with 409", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const base = "storybook/review-2026-12-26";
  const r02 = `${base}-r02`;
  const r03 = `${base}-r03`;
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  const now = new Date("2026-12-26T15:00:00Z");
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T10:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api.set([{ target: BIO, action: "ok" }]);
    await api.commit();

    // Advance origin/main so today's base review branch is behind main with no applied edits.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "afternoon main\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main afternoon commit");
    git(fake.clone, "fetch", "-q", "origin");

    // Create numbered sibling -r02, then rename its checked-out branch to an ordinary branch.
    const sib = await ensureSession(fake.clone, { now, create: true, managedPath: mp });
    assert.equal(sib.branch, r02);
    const sibHead = git(sib.path, "rev-parse", "HEAD");
    git(sib.path, "branch", "-m", "ordinary-branch");

    const readSes = await ensureSession(fake.clone, { now, create: false, managedPath: mp });
    assert.equal(readSes.freshBranch, r02, "read-only session must not skip registered -r02 to -r03");

    await assert.rejects(
      ensureSession(fake.clone, { now, create: true, managedPath: mp }),
      (e) => e.status === 409 && new RegExp(`review worktree folder already exists but is not on ${r02}`).test(e.message),
    );
    assert.equal(git(sib.path, "branch", "--show-current"), "ordinary-branch", "ordinary branch left intact");
    assert.equal(git(sib.path, "rev-parse", "HEAD"), sibHead, "ordinary branch HEAD left intact");
    assert.equal(fs.existsSync(mp(fake.clone, r03)), false, "no -r03 sibling folder created");
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", `refs/heads/${r03}`), "", "no -r03 branch created");
  } finally {
    fake.cleanup();
  }
}));

test("vault-fresh-base: analyzeReviewMarks / applyCarriedMarks handle missing and ambiguous rows", () => {
  const rev = applyMarks(SHEET_TEXT, [
    { target: T.armory, action: "ok" },
    { target: T.wary, action: "redo", note: "check tone" },
  ]).text;
  const main = SHEET_TEXT.replace("Doc frowns.", "Doc stares.").replace(/Screen: Armory[^\n]*\n/, "");
  const a = analyzeReviewMarks(SHEET_TEXT, rev, main);
  assert.equal(a.carryMarks.length, 0);
  assert.equal(a.staleMarks.length, 2);
  assert.deepEqual(a.staleMarks.map((m) => m.reason).sort(), ["row-missing", "text-changed"]);
  const res = applyCarriedMarks(SHEET_TEXT, [
    { key: "d\u0000missing.json\u0000[\"x\"]", id: "x", file: "missing.json", revHash: "0".repeat(64), mark: { status: "OWNER-OK", owner_note: "", owner_rewrite: "", reviewed_hash: "" } },
  ]);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.skipped[0].reason, "row-missing");
});

test("L2: rollbackWorktree keeps staged files staged while restoring working-tree bytes and modes", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  try {
    const wt = fake.clone;
    fs.writeFileSync(path.join(wt, "tracked.txt"), "base\n");
    fs.writeFileSync(path.join(wt, "partial.txt"), "base\n");
    git(wt, "add", "tracked.txt", "partial.txt");
    git(wt, "commit", "-q", "-m", "seed staged test");
    const headBefore = git(wt, "rev-parse", "HEAD");

    // Pre-existing: staged new file, staged modified file (with extra unstaged edit), untracked file.
    fs.writeFileSync(path.join(wt, "staged-new.txt"), "new staged\n");
    git(wt, "add", "staged-new.txt");
    fs.writeFileSync(path.join(wt, "partial.txt"), "staged v1\n");
    git(wt, "add", "partial.txt");
    fs.writeFileSync(path.join(wt, "partial.txt"), "working v2\n");
    fs.writeFileSync(path.join(wt, "untracked.txt"), "keep me\n");

    const preStatus = await statusEntries(wt);
    const preIndexTree = await snapshotIndexTree(wt, preStatus);
    assert.ok(preIndexTree, "preIndexTree captured");
    const snap = snapshotWorktreeFiles(wt, preStatus);

    // Simulate failed mutation that modifies tracked.txt, stages it, adds a junk file, and commits.
    fs.writeFileSync(path.join(wt, "tracked.txt"), "clobbered\n");
    fs.writeFileSync(path.join(wt, "junk.txt"), "remove me\n");
    git(wt, "add", "tracked.txt", "junk.txt");
    git(wt, "commit", "-q", "-m", "failed commit");

    await rollbackWorktree(wt, headBefore, snap.preUntracked, snap.savedBuffers, {
      preDeleted: snap.preDeleted,
      savedModes: snap.savedModes,
      preIndexTree,
    });

    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore, "HEAD rolled back");
    assert.equal(fs.readFileSync(path.join(wt, "tracked.txt"), "utf8"), "base\n", "clobbered file restored");
    assert.equal(fs.existsSync(path.join(wt, "junk.txt")), false, "junk file removed");
    assert.equal(fs.readFileSync(path.join(wt, "untracked.txt"), "utf8"), "keep me\n", "pre-existing untracked kept");
    assert.equal(git(wt, "show", ":staged-new.txt"), "new staged", "staged-new stays staged");
    assert.equal(git(wt, "show", ":partial.txt"), "staged v1", "partial stays staged at v1");
    assert.equal(fs.readFileSync(path.join(wt, "partial.txt"), "utf8"), "working v2\n", "partial working tree restored to v2");
  } finally {
    fake.cleanup();
  }
}));

test("M2: squash-merged review branch counts as finished even when main later changes the same file", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // 1. Exact squash merge (main did NOT edit file before squash), then main edits same file later.
    const wt1 = path.join(wtRoot, "storybook-review-2026-12-10");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-10", wt1, "origin/main");
    const squadV1 = FILES["data/squad.json"].replace("A former paramedic.", "A field medic.");
    fs.writeFileSync(path.join(wt1, "data/squad.json"), squadV1, "utf8");
    git(wt1, "add", "data/squad.json");
    git(wt1, "commit", "-q", "-m", "applied squad edit");

    // Squash-merge into main on origin.
    git(fake.origin, "fetch", "-q", fake.clone, "storybook/review-2026-12-10:refs/heads/tmp-squash");
    git(fake.origin, "merge", "--squash", "tmp-squash");
    git(fake.origin, "commit", "-q", "-m", "squash review 2026-12-10");
    git(fake.origin, "branch", "-D", "tmp-squash");

    // Later main changes the exact SAME file (even the same line!).
    fs.writeFileSync(
      path.join(fake.origin, "data/squad.json"),
      squadV1.replace("A field medic.", "A veteran field medic."),
      "utf8",
    );
    git(fake.origin, "add", "data/squad.json");
    git(fake.origin, "commit", "-q", "-m", "main edits same line later");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");

    const ses1 = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(ses1.baseKind, "main", "squash-merged branch skipped as finished");
    assert.equal(ses1.compareRef, "origin/main");
    assert.equal(ses1.hasAppliedEdits, false);
    assert.equal(ses1.staleMarks.length, 0);

    const created1 = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: true, managedPath: mp });
    assert.equal(created1.base, "origin/main");
    assert.equal(git(created1.path, "merge-base", "HEAD", "origin/main"), mainHead);
  } finally {
    fake.cleanup();
  }
}));

test("M2: squash-merge after main touched another line of the same file still counts as finished; undecided edit starts from main and lists edit as needing a look", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Expand trader_relations.json with enough lines that line 1 and bottom line have separate hunks.
    const bigJson = {
      traders: {
        doc: { lines: { wary: "Doc frowns.", l1: "a", l2: "b", l3: "c", l4: "d", l5: "e", l6: "f", l7: "g", l8: "h", ok: "All set." } },
      },
    };
    const bigStr = JSON.stringify(bigJson, null, 2) + "\n";
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), bigStr, "utf8");
    git(fake.origin, "add", "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "expand trader relations");
    git(fake.clone, "fetch", "-q", "origin");
    git(fake.clone, "merge", "--ff-only", "origin/main");

    // Branch edits `wary`.
    const wt1 = path.join(wtRoot, "storybook-review-2026-12-10");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-10", wt1, "origin/main");
    fs.writeFileSync(
      path.join(wt1, "data/trader_relations.json"),
      bigStr.replace("Doc frowns.", "Doc squints."),
      "utf8",
    );
    git(wt1, "add", "data/trader_relations.json");
    git(wt1, "commit", "-q", "-m", "branch edits wary");

    // Main edits `ok` (far away) before squash-merging branch.
    const mainEdit = bigStr.replace("All set.", "Ready to roll.");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), mainEdit, "utf8");
    git(fake.origin, "add", "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "main edits ok first");

    git(fake.origin, "fetch", "-q", fake.clone, "storybook/review-2026-12-10:refs/heads/tmp-sq2");
    git(fake.origin, "merge", "--squash", "tmp-sq2");
    git(fake.origin, "commit", "-q", "-m", "squash branch after main edit");
    git(fake.origin, "branch", "-D", "tmp-sq2");

    // Later main edits `wary` again.
    fs.writeFileSync(
      path.join(fake.origin, "data/trader_relations.json"),
      mainEdit.replace("Doc frowns.", "Doc squints.").replace("Doc squints.", "Doc nods slowly."),
      "utf8",
    );
    git(fake.origin, "add", "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "main updates wary later");
    git(fake.clone, "fetch", "-q", "origin");

    const sesSq = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(sesSq.baseKind, "main", "patch-matched squash merge counts as finished");
    assert.equal(sesSq.hasAppliedEdits, false);
    assert.equal(sesSq.staleMarks.length, 0);

    // Now test an undecided branch: branch edits squad.json to X, main edits squad.json to Y (conflict/no match).
    const wt2 = path.join(wtRoot, "storybook-review-2026-12-20");
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-20", wt2, "origin/main");
    fs.writeFileSync(
      path.join(wt2, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Old branch edit."),
      "utf8",
    );
    git(wt2, "add", "data/squad.json");
    git(wt2, "commit", "-q", "-m", "branch edits squad");
    fs.writeFileSync(
      path.join(fake.origin, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Different main edit."),
      "utf8",
    );
    git(fake.origin, "add", "data/squad.json");
    git(fake.origin, "commit", "-q", "-m", "main edits squad differently");
    git(fake.clone, "fetch", "-q", "origin");

    const sesUnd = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(sesUnd.baseKind, "main-plus-carry", "undecided branch does NOT silently become base");
    assert.equal(sesUnd.base, "origin/main");
    assert.equal(sesUnd.hasAppliedEdits, false);
    assert.equal(sesUnd.staleMarks.length, 1);
    assert.equal(sesUnd.staleMarks[0].reason, "edit-needs-look");
    assert.equal(sesUnd.staleMarks[0].file, "data/squad.json");
    assert.equal(sesUnd.staleMarks[0].sourceBranch, "storybook/review-2026-12-20");
  } finally {
    fake.cleanup();
  }
}));

test("M1: staleMarks stay visible after Apply and clear on dismiss", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Old branch marks BIO (unchanged) and WARY (text will change on main).
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-20T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([
      { target: BIO, action: "ok" },
      { target: WARY, action: "redo", note: "old note" },
    ]);
    await apiOld.commit();

    // Advance main: change WARY text.
    const nextSheet = FILES[SHEET].replace("Doc frowns.", "Doc leans back.");
    fs.writeFileSync(path.join(fake.origin, SHEET), nextSheet, "utf8");
    fs.writeFileSync(
      path.join(fake.origin, "data/trader_relations.json"),
      FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc leans back."),
      "utf8",
    );
    git(fake.origin, "add", SHEET, "data/trader_relations.json");
    git(fake.origin, "commit", "-q", "-m", "main edits wary");
    git(fake.clone, "fetch", "-q", "origin");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g0 = await api.get();
    const waryStale0 = g0.staleMarks?.find((m) => m.note === "old note");
    assert.ok(waryStale0, "stale mark present before Apply");

    // Apply an unrelated row today -> creates 12-26 branch from origin/main.
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const prev = await api.previewApply();
    await api.apply(prev.digest);

    // M1: stale mark MUST still be visible after Apply!
    const g1 = await api.get();
    assert.equal(g1.branch, "storybook/review-2026-12-26");
    assert.ok(g1.staleMarks?.some((m) => m.note === "old note"), "stale mark survives first Apply");
    const countBefore = g1.staleMarks.length;

    // Dismiss clears it durably.
    const dm = await api.dismissStale({ sourceBranch: waryStale0.sourceBranch, key: waryStale0.key });
    assert.equal(dm.ok, true);
    assert.equal(dm.staleMarks.length, countBefore - 1);
    assert.ok(!dm.staleMarks.some((m) => m.note === "old note"));
    const g2 = await api.get();
    assert.ok(!(g2.staleMarks ?? []).some((m) => m.note === "old note"), "dismissed stale mark stays cleared");
  } finally {
    fake.cleanup();
  }
}));

test("L3: today's review branch already merged while main moved on is not reused as base", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T10:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api.set([{ target: BIO, action: "ok" }]);
    await api.commit();
    const mergedHead = git(fake.clone, "rev-parse", "storybook/review-2026-12-26");

    // Merge today's branch into origin/main, then advance main further.
    git(fake.origin, "fetch", "-q", fake.clone, "storybook/review-2026-12-26:refs/heads/tmp-m");
    git(fake.origin, "merge", "--no-ff", "-q", "-m", "merge morning review", "tmp-m");
    git(fake.origin, "branch", "-D", "tmp-m");
    fs.writeFileSync(path.join(fake.origin, "README.md"), "later today\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main moved after merge");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");

    const readSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T15:00:00Z"), create: false, managedPath: mp });
    assert.equal(readSes.baseKind, "main");
    assert.ok(readSes.behindMain > 0, "merged branch reports commits behind main");
    assert.equal(readSes.branch, "storybook/review-2026-12-26-r02");

    const createSes = await ensureSession(fake.clone, { now: new Date("2026-12-26T15:00:00Z"), create: true, managedPath: mp });
    assert.equal(createSes.branch, "storybook/review-2026-12-26-r02");
    assert.equal(git(createSes.path, "merge-base", "HEAD", "origin/main"), mainHead);
    assert.equal(git(fake.clone, "rev-parse", "storybook/review-2026-12-26"), mergedHead, "old merged branch untouched");
  } finally {
    fake.cleanup();
  }
}));

test("L4: Review page preview and Apply start from latest game when carrying over an older branch", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Old branch has an OWNER-OK edit on DOCK_TITLE.
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-20T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    await apiOld.commit();
    const oldHead = git(fake.clone, "rev-parse", "storybook/review-2026-12-20");

    // Advance origin/main on another file.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "fresh main marker\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main moved");
    git(fake.clone, "fetch", "-q", "origin");
    const mainHead = git(fake.clone, "rev-parse", "origin/main");

    // Today's Review page preview MUST be non-mutating and start from origin/main (freshBase).
    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const prev = await api.previewApply();
    assert.equal(prev.hasTool, true);
    assert.equal(prev.freshBase, true);
    assert.equal(prev.branch, "storybook/review-2026-12-26");
    assert.equal(prev.counts.changes, 1);
    assert.equal(prev.changes[0].after, "Harbor Runs");
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-2026-12-26"), "", "preview does not create branch");

    // Apply from Review page creates fresh branch from origin/main and leaves old branch untouched.
    const res = await api.apply(prev.digest);
    assert.equal(res.branch, "storybook/review-2026-12-26");
    assert.equal(res.appliedCount, 1);
    assert.equal(git(fake.clone, "merge-base", res.branch, "origin/main"), mainHead, "new branch starts at origin/main");
    assert.equal(git(fake.clone, "show", `${res.branch}:README.md`), "fresh main marker");
    assert.equal(git(fake.clone, "rev-parse", "storybook/review-2026-12-20"), oldHead, "old branch untouched");
  } finally {
    fake.cleanup();
  }
}));

test("L5: Apply commit includes only files Apply wrote; unrelated staged file stays staged and out of commit", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // User stages an unrelated file in the review worktree.
    fs.writeFileSync(path.join(wt, "user-staged.txt"), "keep staged\n", "utf8");
    git(wt, "add", "user-staged.txt");

    const prev = await api.previewApply();
    const res = await api.apply(prev.digest);

    const committedFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", res.committed).split("\n").filter(Boolean);
    assert.ok(committedFiles.includes("data/questlines.json"), "applied data file in commit");
    assert.ok(committedFiles.includes("docs/review/text_review.csv"), "review sheet in commit");
    assert.equal(committedFiles.includes("user-staged.txt"), false, "unrelated staged file NOT in Apply commit");
    assert.equal(git(wt, "show", ":user-staged.txt"), "keep staged", "unrelated staged file stays staged");
  } finally {
    fake.cleanup();
  }
}));

test("M1 round 3: older stale marks stay listed when today's branch falls behind without applied edits, and on a new day with a newer open branch", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Old 12-01 branch edits squad.json to something main changes differently -> edit-needs-look.
    const wtOld = path.join(wtRoot, "storybook-review-2026-12-01");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-01", wtOld, "origin/main");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Old 12-01 draft."),
      "utf8",
    );
    git(wtOld, "add", "data/squad.json");
    git(wtOld, "commit", "-q", "-m", "old 12-01 edit");

    // Advance main so 12-01's edit is undecided (edit-needs-look).
    fs.writeFileSync(
      path.join(fake.origin, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Main changed squad."),
      "utf8",
    );
    git(fake.origin, "add", "data/squad.json");
    git(fake.origin, "commit", "-q", "-m", "main edits squad differently");
    git(fake.clone, "fetch", "-q", "origin");

    // Newer 12-20 branch has a clean mark on DOCK_TITLE (no applied edits, up to date after fetch? No, behind main next).
    const api20 = marksFor(fake.clone, { now: () => new Date("2026-12-20T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api20.set([{ target: DOCK_TITLE, action: "ok" }]);
    await api20.commit();

    // Advance main unrelatedly so 12-20 is behind main.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "unrelated 1\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "unrelated 1");
    git(fake.clone, "fetch", "-q", "origin");

    // State 2: New day (12-26) before first write, with newer open branch 12-20 and older branch 12-01.
    const api26 = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const gState2 = await api26.get();
    assert.ok(
      (gState2.staleMarks ?? []).some((m) => m.reason === "edit-needs-look" && m.sourceBranch === "storybook/review-2026-12-01"),
      "State 2: older 12-01 edit-needs-look stays visible alongside newer open branch 12-20",
    );

    // Now test State 2 when newer open branch has NO live worktree (!ses.path).
    const wt20 = path.join(wtRoot, "storybook-review-2026-12-20");
    git(fake.clone, "worktree", "remove", "--force", wt20);
    const gNoWt = await api26.get();
    assert.equal(gNoWt.exists, false);
    assert.ok(
      (gNoWt.staleMarks ?? []).some((m) => m.reason === "edit-needs-look" && m.sourceBranch === "storybook/review-2026-12-01"),
      "State 2 without live worktree: marksFor.get() still returns staleMarks",
    );

    // State 1: Today's branch exists (12-26), has no applied edits, and falls behind main after an unrelated commit.
    await api26.set([{ target: DOCK_TITLE, action: "ok" }]);
    await api26.commit();
    fs.writeFileSync(path.join(fake.origin, "README.md"), "unrelated 2\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "unrelated 2");
    git(fake.clone, "fetch", "-q", "origin");

    const sesState1 = await ensureSession(fake.clone, { now: new Date("2026-12-26T13:00:00Z"), create: false, managedPath: mp });
    assert.equal(sesState1.hasAppliedEdits, false);
    assert.ok(sesState1.behindMain > 0);
    assert.ok(
      sesState1.staleMarks.some((m) => m.reason === "edit-needs-look" && m.sourceBranch === "storybook/review-2026-12-01"),
      "State 1: today's branch behind main without applied edits still lists older 12-01 stale mark",
    );
    const gState1 = await api26.get();
    assert.ok(
      (gState1.staleMarks ?? []).some((m) => m.reason === "edit-needs-look" && m.sourceBranch === "storybook/review-2026-12-01"),
      "State 1: marksFor.get() still lists older 12-01 stale mark",
    );
  } finally {
    fake.cleanup();
  }
}));

test("M2 round 3: branch classification is cached by (branchSha, mainSha), bounded, and set() does not run ensureSession twice", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    clearBranchInspectCache();
    // Create an old branch so inspectReviewBranch does real work.
    const wtOld = path.join(wtRoot, "storybook-review-2026-12-01");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-01", wtOld, "origin/main");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Old edit."),
      "utf8",
    );
    git(wtOld, "add", "data/squad.json");
    git(wtOld, "commit", "-q", "-m", "old edit");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await api.get();
    const afterFirst = branchInspectCacheStats();
    assert.ok(afterFirst.misses >= 1, "first GET populates cache");
    assert.ok(afterFirst.size >= 1 && afterFirst.size <= afterFirst.max, "cache is populated and bounded");

    await api.get();
    const afterSecond = branchInspectCacheStats();
    assert.equal(afterSecond.misses, afterFirst.misses, "second GET on unchanged SHAs causes zero cache misses");
    assert.ok(afterSecond.hits > afterFirst.hits, "second GET hits cache");

    // Advance main -> cache misses once for the new mainSha.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "move main\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "move main");
    git(fake.clone, "fetch", "-q", "origin");
    await api.get();
    const afterMainMove = branchInspectCacheStats();
    assert.ok(afterMainMove.misses > afterSecond.misses, "new mainSha invalidates cache entry");

    // Prime today's session so set() hits the existing branch.
    await api.set([{ target: BIO, action: "ok" }]);
    const beforeSave = branchInspectCacheStats();
    await api.set([{ target: DOCK_TITLE, action: "ok" }]);
    const afterSave = branchInspectCacheStats();
    const deltaLookups = (afterSave.hits + afterSave.misses) - (beforeSave.hits + beforeSave.misses);
    assert.equal(deltaLookups, 1, "set() calls ensureSession only once (today branch only; old ancestor skipped)");
  } finally {
    fake.cleanup();
  }
}));

test("L1 round 3: duplicate identical block modified elsewhere on main is treated as needing a look, while shifted unique block still counts as landed", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const dupContent = [
      "{",
      '  "a": {',
      '    "lead": "Same intro.",',
      '    "body": "Repeat line.",',
      '    "tail": "Same outro.",',
      '    "pad1": "1",',
      '    "pad2": "2",',
      '    "pad3": "3",',
      '    "pad4": "4",',
      '    "pad5": "5"',
      "  },",
      '  "b": {',
      '    "lead": "Same intro.",',
      '    "body": "Repeat line.",',
      '    "tail": "Same outro.",',
      '    "pad1": "1",',
      '    "pad2": "2",',
      '    "pad3": "3",',
      '    "pad4": "4",',
      '    "pad5": "5"',
      "  },",
      '  "u": {',
      '    "lead": "Unique intro.",',
      '    "body": "Unique line.",',
      '    "tail": "Unique outro."',
      "  }",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(fake.origin, "data/dup.json"), dupContent, "utf8");
    git(fake.origin, "add", "data/dup.json");
    git(fake.origin, "commit", "-q", "-m", "add dup file");
    git(fake.clone, "fetch", "-q", "origin");
    git(fake.clone, "merge", "--ff-only", "origin/main");

    // Branch edits block "a".
    const wt1 = path.join(wtRoot, "storybook-review-2026-12-10");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-10", wt1, "origin/main");
    fs.writeFileSync(
      path.join(wt1, "data/dup.json"),
      dupContent.replace('"body": "Repeat line.",', '"body": "Changed line.",'),
      "utf8",
    );
    git(wt1, "add", "data/dup.json");
    git(wt1, "commit", "-q", "-m", "branch edits block a");

    // Main edits block "b" (NOT "a") with the exact same hunk body and 3 lines of context!
    const lastIdx = dupContent.lastIndexOf('"body": "Repeat line.",');
    const mainDup = dupContent.slice(0, lastIdx) + '"body": "Changed line.",' + dupContent.slice(lastIdx + '"body": "Repeat line.",'.length);
    fs.writeFileSync(path.join(fake.origin, "data/dup.json"), mainDup, "utf8");
    git(fake.origin, "add", "data/dup.json");
    git(fake.origin, "commit", "-q", "-m", "main edits block b instead of a");
    git(fake.clone, "fetch", "-q", "origin");

    const sesAmbig = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(sesAmbig.baseKind, "main-plus-carry", "ambiguous duplicate block must not count as landed");
    assert.ok(
      sesAmbig.staleMarks.some((m) => m.reason === "edit-needs-look" && m.file === "data/dup.json"),
      "ambiguous hunk is listed as needing a look",
    );

    // Unique block shifted by lines inserted at top on main MUST still count as landed.
    const wt2 = path.join(wtRoot, "storybook-review-2026-12-20");
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-20", wt2, "origin/main");
    fs.writeFileSync(
      path.join(wt2, "data/dup.json"),
      mainDup.replace('"body": "Unique line."', '"body": "Unique updated."'),
      "utf8",
    );
    git(wt2, "add", "data/dup.json");
    git(wt2, "commit", "-q", "-m", "branch edits unique block");
    // Main inserts lines near the top and also applies the unique block edit.
    const shiftedMain = mainDup
      .replace('  "a": {', '  "top": "extra",\n  "top2": "extra2",\n  "a": {')
      .replace('"body": "Unique line."', '"body": "Unique updated."');
    fs.writeFileSync(path.join(fake.origin, "data/dup.json"), shiftedMain, "utf8");
    git(fake.origin, "add", "data/dup.json");
    git(fake.origin, "commit", "-q", "-m", "main inserts header and applies unique block");
    git(fake.clone, "fetch", "-q", "origin");

    const sesUnique = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.ok(
      !sesUnique.staleMarks.some((m) => m.sourceBranch === "storybook/review-2026-12-20" && m.file === "data/dup.json"),
      "shifted unique block still counts as landed",
    );
  } finally {
    fake.cleanup();
  }
}));

test("L2 round 3: landed edit that main later reverted still counts as landed (deliberate policy)", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const wt1 = path.join(wtRoot, "storybook-review-2026-12-10");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-10", wt1, "origin/main");
    fs.writeFileSync(
      path.join(wt1, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Temporary rewrite."),
      "utf8",
    );
    git(wt1, "add", "data/squad.json");
    git(wt1, "commit", "-q", "-m", "branch edit");

    // Squash-merge into origin/main, then explicitly revert it on main.
    git(fake.origin, "fetch", "-q", fake.clone, "storybook/review-2026-12-10:refs/heads/tmp-rv");
    git(fake.origin, "merge", "--squash", "tmp-rv");
    git(fake.origin, "commit", "-q", "-m", "squash branch edit");
    git(fake.origin, "branch", "-D", "tmp-rv");
    git(fake.origin, "revert", "--no-edit", "HEAD");
    git(fake.clone, "fetch", "-q", "origin");

    const ses = await ensureSession(fake.clone, { now: new Date("2026-12-26T12:00:00Z"), create: false, managedPath: mp });
    assert.equal(ses.baseKind, "main", "reverted squash-merged branch still counts as finished");
    assert.equal(ses.hasAppliedEdits, false);
    assert.equal(ses.staleMarks.length, 0);
  } finally {
    fake.cleanup();
  }
}));

test("L3 round 3: dismissals are keyed by content so recreated branch with different content shows again", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    // Old branch with an edit-needs-look file edit and a stale sheet mark.
    const wtOld = path.join(wtRoot, "storybook-review-2026-12-01");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-01", wtOld, "origin/main");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Old draft v1."),
      "utf8",
    );
    git(wtOld, "add", "data/squad.json");
    git(wtOld, "commit", "-q", "-m", "old v1 edit");
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-01T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: WARY, action: "redo", note: "note v1" }]);
    await apiOld.commit();

    // Advance main so both become stale / edit-needs-look.
    fs.writeFileSync(path.join(fake.origin, "data/squad.json"), FILES["data/squad.json"].replace("A former paramedic.", "Main squad."), "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc nods."), "utf8");
    fs.writeFileSync(path.join(fake.origin, SHEET), FILES[SHEET].replace("Doc frowns.", "Doc nods."), "utf8");
    git(fake.origin, "add", "data/squad.json", "data/trader_relations.json", SHEET);
    git(fake.origin, "commit", "-q", "-m", "main diverges");
    git(fake.clone, "fetch", "-q", "origin");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g0 = await api.get();
    assert.equal(g0.staleMarks?.length, 2);
    for (const m of g0.staleMarks) assert.ok(m.contentHash, "staleMark includes contentHash");

    // Dismiss both items (using legacy body without contentHash too, proving server-side lookup works).
    await api.dismissStale({ sourceBranch: g0.staleMarks[0].sourceBranch, key: g0.staleMarks[0].key });
    await api.dismissStale({ sourceBranch: g0.staleMarks[1].sourceBranch, key: g0.staleMarks[1].key, contentHash: g0.staleMarks[1].contentHash });
    const gDismissed = await api.get();
    assert.equal(gDismissed.staleMarks?.length ?? 0, 0);

    // Recreate storybook/review-2026-12-01 with DIFFERENT content under the same branch name.
    git(fake.clone, "worktree", "remove", "--force", wtOld);
    git(fake.clone, "branch", "-D", "storybook/review-2026-12-01");
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-01", wtOld, "origin/main~1");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Completely different draft v2."),
      "utf8",
    );
    const oldSheetV2 = applyMarks(
      fs.readFileSync(path.join(wtOld, SHEET), "utf8"),
      [{ target: WARY, action: "redo", note: "note v2" }],
    ).text;
    fs.writeFileSync(path.join(wtOld, SHEET), oldSheetV2, "utf8");
    git(wtOld, "add", "data/squad.json", SHEET);
    git(wtOld, "commit", "-q", "-m", "old v2 edit");

    const gAfter = await api.get();
    assert.equal(gAfter.staleMarks?.length, 2, "old dismissals must NOT carry over to different content under the same branch name");
  } finally {
    fake.cleanup();
  }
}));

test("L4 round 3: Review page preview on main-plus-carry runs tool dry run and catches refusals before creating a branch", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const refusingPack = FAKE_REVIEW_PACK.replace(
    '            if cur_val != csv_unsafe(r["current_text"]):',
    '            print(f"  REFUSED {rp} {r[\'data_path\']}: policy blocked")\n            problems += 1\n            continue\n            if cur_val != csv_unsafe(r["current_text"]):',
  );
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": refusingPack });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-20T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: DOCK_TITLE, action: "edit", text: "Harbor Runs" }]);
    await apiOld.commit();

    fs.writeFileSync(path.join(fake.origin, "README.md"), "main moved\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main moved");
    git(fake.clone, "fetch", "-q", "origin");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const prev = await api.previewApply();
    assert.equal(prev.hasTool, true);
    assert.equal(prev.freshBase, true);
    assert.equal(prev.counts.changes, 0, "refused edit is NOT listed as ready");
    assert.equal(prev.counts.skipped, 1, "refused edit is moved to skipped");
    assert.match(prev.skipped[0].reason, /policy blocked/);
    assert.equal(
      git(fake.clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-2026-12-26"),
      "",
      "preview does not create today's branch",
    );
  } finally {
    fake.cleanup();
  }
}));

test("M1 round 4: failed git diff in inspectReviewBranch is never cached, treated as unknown (503), does not drop applied edits, and recovers next read", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  const binDir = path.join(fake.root, "fake-bin");
  const flagFile = path.join(fake.root, "fail-diff.flag");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const origPath = process.env.PATH;
  try {
    clearBranchInspectCache();
    // Create today's review branch with an applied edit that is behind main.
    const wtOld = path.join(wtRoot, "storybook-review-2026-12-26");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-26", wtOld, "origin/main");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Applied edit to keep."),
      "utf8",
    );
    git(wtOld, "add", "data/squad.json");
    git(wtOld, "commit", "-q", "-m", "applied edit");

    // Advance main on an unrelated file so behindCount > 0.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "main moved\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "main moved");
    git(fake.clone, "fetch", "-q", "origin");

    // Real wrapper script earlier in PATH that fails `git diff --name-only` while flag file exists.
    fs.mkdirSync(binDir, { recursive: true });
    const wrapper = path.join(binDir, "git");
    fs.writeFileSync(
      wrapper,
      `#!/bin/sh\nif [ -f "${flagFile}" ]; then\n  case " $* " in\n    *" diff --name-only "*) echo "simulated diff failure" >&2; exit 2 ;;\n  esac\nfi\nPATH="${origPath}"\nexport PATH\nexec "${realGit}" "$@"\n`,
      { encoding: "utf8", mode: 0o755 },
    );
    fs.writeFileSync(flagFile, "1", "utf8");
    process.env.PATH = `${binDir}${path.delimiter}${origPath}`;

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await assert.rejects(
      () => api.get(),
      (err) => err?.status === 503 && /could not check your review branch/i.test(err.message),
      "GET fails safely with 503 when git diff fails",
    );
    await assert.rejects(
      () => api.set([{ target: BIO, action: "ok" }]),
      (err) => err?.status === 503 && /could not check your review branch/i.test(err.message),
      "set() refuses with 503 instead of creating a new branch from main",
    );
    assert.equal(branchInspectCacheStats().size, 0, "failed git diff must NOT populate inspect cache");
    assert.equal(
      git(fake.clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-2026-12-26*"),
      "storybook/review-2026-12-26",
      "no fresh -r02 branch created when inspection failed",
    );

    // Clear the failure flag -> next read tries again and sees the real applied edit!
    fs.rmSync(flagFile);
    const recovered = await api.get();
    assert.equal(recovered.branch, "storybook/review-2026-12-26");
    assert.equal(recovered.compareKind, "open-review-behind");
    assert.equal(branchInspectCacheStats().size, 1, "successful inspection is cached");
  } finally {
    process.env.PATH = origPath;
    fake.cleanup();
  }
}));

test("M2 round 4: dismissal hash covers main's current text (newText for sheet marks, mainBlob for edit-needs-look)", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    clearBranchInspectCache();
    const wtOld = path.join(wtRoot, "storybook-review-2026-12-01");
    fs.mkdirSync(wtRoot, { recursive: true });
    git(fake.clone, "worktree", "add", "-b", "storybook/review-2026-12-01", wtOld, "origin/main");
    fs.writeFileSync(
      path.join(wtOld, "data/squad.json"),
      FILES["data/squad.json"].replace("A former paramedic.", "Old branch draft."),
      "utf8",
    );
    git(wtOld, "add", "data/squad.json");
    git(wtOld, "commit", "-q", "-m", "old squad edit");

    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-01T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: WARY, action: "redo", note: "tighten line" }]);
    await apiOld.commit();

    // Main changes both files to version B.
    fs.writeFileSync(path.join(fake.origin, "data/squad.json"), FILES["data/squad.json"].replace("A former paramedic.", "Main squad B."), "utf8");
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc text B."), "utf8");
    fs.writeFileSync(path.join(fake.origin, SHEET), FILES[SHEET].replace("Doc frowns.", "Doc text B."), "utf8");
    git(fake.origin, "add", "data/squad.json", "data/trader_relations.json", SHEET);
    git(fake.origin, "commit", "-q", "-m", "main version B");
    git(fake.clone, "fetch", "-q", "origin");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const gB = await api.get();
    assert.equal(gB.staleMarks?.length, 2);
    const sheetB = gB.staleMarks.find((m) => m.reason === "text-changed");
    const editB = gB.staleMarks.find((m) => m.reason === "edit-needs-look");
    assert.ok(sheetB && editB);

    await api.dismissStale({
      items: [
        { sourceBranch: sheetB.sourceBranch, key: sheetB.key, contentHash: sheetB.contentHash },
        { sourceBranch: editB.sourceBranch, key: editB.key, contentHash: editB.contentHash },
      ],
    });
    assert.equal((await api.get()).staleMarks?.length ?? 0, 0, "both dismissed at main version B");

    // Main changes ONLY the sheet mark line to version C -> sheet mark comes back, edit-needs-look stays dismissed.
    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc text C."), "utf8");
    fs.writeFileSync(path.join(fake.origin, SHEET), FILES[SHEET].replace("Doc frowns.", "Doc text C."), "utf8");
    git(fake.origin, "add", "data/trader_relations.json", SHEET);
    git(fake.origin, "commit", "-q", "-m", "main sheet version C");
    git(fake.clone, "fetch", "-q", "origin");

    const gC1 = await api.get();
    assert.equal(gC1.staleMarks?.length, 1, "changed sheet newText brings back dismissed sheet mark");
    assert.equal(gC1.staleMarks[0].reason, "text-changed");
    assert.equal(gC1.staleMarks[0].newText, "Doc text C.");
    assert.notEqual(gC1.staleMarks[0].contentHash, sheetB.contentHash);

    // Main changes the edit-needs-look file to version C -> edit-needs-look comes back too!
    fs.writeFileSync(path.join(fake.origin, "data/squad.json"), FILES["data/squad.json"].replace("A former paramedic.", "Main squad C."), "utf8");
    git(fake.origin, "add", "data/squad.json");
    git(fake.origin, "commit", "-q", "-m", "main squad version C");
    git(fake.clone, "fetch", "-q", "origin");

    const gC2 = await api.get();
    assert.equal(gC2.staleMarks?.length, 2, "changed main blob brings back dismissed edit-needs-look");
    const editC = gC2.staleMarks.find((m) => m.reason === "edit-needs-look");
    assert.notEqual(editC.contentHash, editB.contentHash);
  } finally {
    fake.cleanup();
  }
}));

test("L1/L2 round 4: set() and reload return the same staleMarks, and dismissing a missing item without hash returns 409", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    clearBranchInspectCache();
    // Old branch with a mark on WARY that becomes stale when main changes WARY.
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-12-20T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: WARY, action: "redo", note: "old wary note" }]);
    await apiOld.commit();

    fs.writeFileSync(path.join(fake.origin, "data/trader_relations.json"), FILES["data/trader_relations.json"].replace("Doc frowns.", "Doc smiles."), "utf8");
    fs.writeFileSync(path.join(fake.origin, SHEET), FILES[SHEET].replace("Doc frowns.", "Doc smiles."), "utf8");
    git(fake.origin, "add", "data/trader_relations.json", SHEET);
    git(fake.origin, "commit", "-q", "-m", "main updates wary");
    git(fake.clone, "fetch", "-q", "origin");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g0 = await api.get();
    assert.equal(g0.staleMarks?.length, 1);

    // L2: dismissing a key that isn't in the list (without contentHash) fails with 409 instead of silently returning ok:true.
    await assert.rejects(
      () => api.dismissStale({ sourceBranch: "storybook/review-2026-12-20", key: "missing\u0000key" }),
      (err) => err?.status === 409 && /no longer in the list/i.test(err.message),
      "dismissStale without hash on missing item returns 409 plain error",
    );

    // L1: marking the stale row on today's sheet returns the same staleMarks as a subsequent GET.
    const waryNow = { ...WARY, seen: "Doc smiles." };
    const saved = await api.set([{ target: waryNow, action: "redo", note: "reviewed updated line" }]);
    const reloaded = await api.get();
    assert.deepEqual(saved.staleMarks ?? [], reloaded.staleMarks ?? [], "set() response and reload return the exact same staleMarks");
    assert.equal(reloaded.staleMarks?.length ?? 0, 0);
  } finally {
    fake.cleanup();
  }
}));

test("H1 round 5: unrelated-history old review branch is skipped with warning, does not block reads or Apply", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    clearBranchInspectCache();
    // Create an old review branch with completely unrelated (orphan) history.
    git(fake.clone, "checkout", "-q", "--orphan", "storybook/review-2026-01-01");
    git(fake.clone, "rm", "-rf", "-q", ".");
    fs.writeFileSync(path.join(fake.clone, "orphan.txt"), "unrelated\n", "utf8");
    git(fake.clone, "add", "orphan.txt");
    git(fake.clone, "commit", "-q", "-m", "orphan commit");
    git(fake.clone, "checkout", "-q", "main");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g = await api.get();
    assert.equal(g.exists, false);
    assert.ok(Array.isArray(g.warnings) && g.warnings.some((w) => w.includes("storybook/review-2026-01-01")),
      `expected warning naming orphan branch, got: ${JSON.stringify(g.warnings)}`);

    // Setting a mark on today's fresh branch still works.
    const saved = await api.set([{ target: WARY, action: "redo", note: "still works" }]);
    assert.equal(saved.marks.length, 1);
  } finally {
    fake.cleanup();
  }
}));

test("H1 round 5: old review branch with missing git object is skipped with warning, does not block reads", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  try {
    clearBranchInspectCache();
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-01-02T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: WARY, action: "redo", note: "old note" }]);
    await apiOld.commit();
    const oldBranch = "storybook/review-2026-01-02";
    const oldWt = mp(fake.clone, oldBranch);
    git(fake.clone, "worktree", "remove", "--force", oldWt);
    const oldBlob = git(fake.clone, "rev-parse", `${oldBranch}:${SHEET}`).trim();
    const oldTree = git(fake.clone, "rev-parse", `${oldBranch}^{tree}`).trim();
    // Delete the old branch's unique sheet blob so reading it fails deterministically.
    fs.rmSync(path.join(fake.clone, ".git", "objects", oldBlob.slice(0, 2), oldBlob.slice(2)));
    // Also remove its tree if it exists as a loose object (blob alone is enough to fail `git show`).
    const treePath = path.join(fake.clone, ".git", "objects", oldTree.slice(0, 2), oldTree.slice(2));
    if (fs.existsSync(treePath)) fs.rmSync(treePath);

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g = await api.get();
    assert.equal(g.exists, false);
    assert.ok(Array.isArray(g.warnings) && g.warnings.some((w) => w.includes(oldBranch)),
      `expected warning naming corrupt branch, got: ${JSON.stringify(g.warnings)}`);
  } finally {
    fake.cleanup();
  }
}));

test("H1 round 5: transient git failure (spawn error) returns 503 unknown and is never cached", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const wtRoot = path.join(fake.root, "wt");
  const mp = wtPathFor(wtRoot);
  const origPath = process.env.PATH;
  const binDir = path.join(fake.root, "fake-bin");
  try {
    clearBranchInspectCache();
    const apiOld = marksFor(fake.clone, { now: () => new Date("2026-01-03T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await apiOld.set([{ target: WARY, action: "redo", note: "note on healthy branch" }]);
    await apiOld.commit();

    // Advance main so the old branch is checked against main.
    fs.writeFileSync(path.join(fake.origin, "README.md"), "bump\n", "utf8");
    git(fake.origin, "add", "README.md");
    git(fake.origin, "commit", "-q", "-m", "bump");
    git(fake.clone, "fetch", "-q", "origin");

    // Replace PATH with a dir whose `git` forwards everything except `merge-base`, where it terminates with SIGTERM
    // so runGit receives code === null inside inspectReviewBranch (transient failure).
    clearBranchInspectCache();
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.mkdirSync(binDir, { recursive: true });
    const shim = path.join(binDir, "git");
    fs.writeFileSync(
      shim,
      `#!/bin/sh\ncase "$*" in\n  *"merge-base"*) kill -TERM $$ ;;\nesac\nPATH="${origPath}"\nexport PATH\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}${path.delimiter}${origPath}`;

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    await assert.rejects(
      () => api.get(),
      (err) => err?.status === 503 && /try again/i.test(err.message),
      "transient git signal/timeout error must stay 503 unknown",
    );
    assert.equal(branchInspectCacheStats().size, 0, "transient failure must never be cached");

    // Once PATH is restored, the read succeeds immediately.
    process.env.PATH = origPath;
    const g = await api.get();
    assert.ok(g && g.branch === "storybook/review-2026-01-03");

    // Also verify a hard spawn error (ENOENT: no git in PATH) stays 503.
    const emptyBin = path.join(fake.root, "empty-bin");
    fs.mkdirSync(emptyBin, { recursive: true });
    process.env.PATH = emptyBin;
    await assert.rejects(
      () => api.get(),
      (err) => err?.status === 503 && /try again/i.test(err.message),
      "spawn error (ENOENT) must stay 503 unknown",
    );
  } finally {
    process.env.PATH = origPath;
    fake.cleanup();
  }
}));

test("H1/M1/L1 round 6: broken old branch with uncommitted edit skips safely and keeps edit intact; broken today branch uses sibling -r02 and reuses it", async () => withGitEnv(async () => {
  // 1. Old broken branch (missing object) WITH an uncommitted edit in its live worktree.
  const fakeOld = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const mpOld = wtPathFor(path.join(fakeOld.root, "wt"));
  try {
    clearBranchInspectCache();
    const apiOld = marksFor(fakeOld.clone, { now: () => new Date("2026-01-04T12:00:00Z"), autoCommitMs: 0, managedPath: mpOld });
    await apiOld.set([{ target: WARY, action: "redo", note: "committed note" }]);
    await apiOld.commit();
    await apiOld.set([{ target: WARY, action: "redo", note: "uncommitted owner edit" }]);
    const oldBranch = "storybook/review-2026-01-04";
    const oldWt = path.resolve(mpOld(fakeOld.clone, oldBranch));
    const sheetPath = path.join(oldWt, SHEET);
    const editBytesBefore = fs.readFileSync(sheetPath);
    const oldBlob = git(fakeOld.clone, "rev-parse", `${oldBranch}:${SHEET}`).trim();
    fs.rmSync(path.join(fakeOld.clone, ".git", "objects", oldBlob.slice(0, 2), oldBlob.slice(2)));
    clearBranchInspectCache();

    const api = marksFor(fakeOld.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mpOld });
    const g = await api.get();
    assert.equal(g.exists, false);
    const oldWarn = (g.warnings ?? []).find((w) => w.includes(oldBranch));
    assert.ok(oldWarn, `expected warning naming ${oldBranch}, got: ${JSON.stringify(g.warnings)}`);
    assert.match(oldWarn, /old review branch/i);
    assert.match(oldWarn, /notes and applied lines are not shown here/i);
    assert.match(oldWarn, /unsaved edits/i);
    assert.ok(oldWarn.includes(oldWt), `expected full folder path ${oldWt} in warning: ${oldWarn}`);
    assert.match(oldWarn, /not shown here/i);

    const ses = await ensureSession(fakeOld.clone, { now: new Date("2026-12-26T12:00:00Z"), create: true, managedPath: mpOld });
    assert.equal(ses.branch, "storybook/review-2026-12-26");
    assert.ok(ses.warnings?.some((w) => w.includes(oldBranch) && w.includes(oldWt)));

    const saved = await api.set([{ target: WARY, action: "redo", note: "fresh mark today" }]);
    assert.equal(saved.branch, "storybook/review-2026-12-26");
    assert.equal(saved.marks.length, 1);
    assert.ok(saved.warnings?.some((w) => w.includes(oldBranch) && w.includes(oldWt)));

    const committed = await api.commit();
    assert.equal(committed.branch, "storybook/review-2026-12-26");
    assert.ok(committed.committed);
    assert.ok(committed.warnings?.some((w) => w.includes(oldBranch) && w.includes(oldWt)));

    assert.ok(fs.existsSync(oldWt), "old broken worktree must remain on disk");
    assert.deepEqual(fs.readFileSync(sheetPath), editBytesBefore, "uncommitted edit must remain byte for byte");
  } finally {
    fakeOld.cleanup();
  }

  // 2. Old broken branch (unrelated history via commit-tree + reset --soft) WITH an uncommitted edit.
  const fakeOrph = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const mpOrph = wtPathFor(path.join(fakeOrph.root, "wt"));
  try {
    clearBranchInspectCache();
    const apiOld = marksFor(fakeOrph.clone, { now: () => new Date("2026-01-05T12:00:00Z"), autoCommitMs: 0, managedPath: mpOrph });
    await apiOld.set([{ target: WARY, action: "redo", note: "committed note" }]);
    await apiOld.commit();
    await apiOld.set([{ target: WARY, action: "redo", note: "unsaved orphan edit" }]);
    const oldBranch = "storybook/review-2026-01-05";
    const oldWt = path.resolve(mpOrph(fakeOrph.clone, oldBranch));
    const sheetPath = path.join(oldWt, SHEET);
    const editBytesBefore = fs.readFileSync(sheetPath);
    const treeSha = git(oldWt, "rev-parse", "HEAD^{tree}").trim();
    const orphanSha = git(oldWt, "commit-tree", treeSha, "-m", "unrelated root").trim();
    git(oldWt, "reset", "--soft", orphanSha);
    clearBranchInspectCache();

    const api = marksFor(fakeOrph.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mpOrph });
    const g = await api.get();
    const oldWarn = (g.warnings ?? []).find((w) => w.includes(oldBranch));
    assert.ok(oldWarn, `expected warning naming ${oldBranch}, got: ${JSON.stringify(g.warnings)}`);
    assert.match(oldWarn, /notes and applied lines are not shown here/i);
    assert.match(oldWarn, /unsaved edits/i);
    assert.ok(oldWarn.includes(oldWt), `expected full folder path ${oldWt} in warning: ${oldWarn}`);
    await api.set([{ target: WARY, action: "redo", note: "works anyway" }]);
    await api.commit();
    assert.deepEqual(fs.readFileSync(sheetPath), editBytesBefore, "uncommitted edit must remain byte for byte");
  } finally {
    fakeOrph.cleanup();
  }

  // 3. Broken TODAY branch WITHOUT pending edits: read warns (not "old", no "unsaved edits"); writes land on -r02 and reuse it.
  const fakeToday = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const mpToday = wtPathFor(path.join(fakeToday.root, "wt"));
  try {
    clearBranchInspectCache();
    const todayBranch = "storybook/review-2026-12-26";
    git(fakeToday.clone, "checkout", "-q", "--orphan", todayBranch);
    git(fakeToday.clone, "rm", "-rf", "-q", ".");
    fs.writeFileSync(path.join(fakeToday.clone, "orphan.txt"), "today orphan\n", "utf8");
    git(fakeToday.clone, "add", "orphan.txt");
    git(fakeToday.clone, "commit", "-q", "-m", "today orphan");
    git(fakeToday.clone, "checkout", "-q", "main");

    const api = marksFor(fakeToday.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mpToday });
    const g = await api.get();
    const w = (g.warnings ?? []).find((msg) => msg.includes(todayBranch));
    assert.ok(w, `expected warning naming ${todayBranch}, got: ${JSON.stringify(g.warnings)}`);
    assert.doesNotMatch(w, /\bold\b/i, `today branch warning must not say "old": ${w}`);
    assert.doesNotMatch(w, /unsaved edits/i, `clean broken today branch must not claim unsaved edits: ${w}`);
    assert.match(w, /notes and applied lines are not shown here/i);

    const saved1 = await api.set([{ target: WARY, action: "redo", note: "first write on sibling" }]);
    assert.equal(saved1.branch, `${todayBranch}-r02`);
    await api.commit();

    const saved2 = await api.set([{ target: WARY, action: "redo", note: "second write reuses sibling" }]);
    assert.equal(saved2.branch, `${todayBranch}-r02`);
    assert.ok(saved2.warnings?.some((msg) => msg.includes(todayBranch) && !/\bold\b/i.test(msg)));
    await api.commit();

    const branches = git(fakeToday.clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-2026-12-26*").trim().split("\n").sort();
    assert.deepEqual(branches, [todayBranch, `${todayBranch}-r02`], "second write must reuse -r02 and not create -r03");
  } finally {
    fakeToday.cleanup();
  }

  // 4. Broken TODAY branch WITH pending edits: allocates -r02, warns with folder path (not "old"), keeps edit byte-for-byte, second write reuses -r02.
  const fakeTodayDirty = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const mpTodayDirty = wtPathFor(path.join(fakeTodayDirty.root, "wt"));
  try {
    clearBranchInspectCache();
    const todayBranch = "storybook/review-2026-12-26";
    const apiInit = marksFor(fakeTodayDirty.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mpTodayDirty });
    await apiInit.set([{ target: WARY, action: "redo", note: "committed today" }]);
    await apiInit.commit();
    await apiInit.set([{ target: WARY, action: "redo", note: "unsaved today edit" }]);
    const brokenWt = path.resolve(mpTodayDirty(fakeTodayDirty.clone, todayBranch));
    const sheetPath = path.join(brokenWt, SHEET);
    const editBytesBefore = fs.readFileSync(sheetPath);
    const treeSha = git(brokenWt, "rev-parse", "HEAD^{tree}").trim();
    const orphanSha = git(brokenWt, "commit-tree", treeSha, "-m", "today unrelated root").trim();
    git(brokenWt, "reset", "--soft", orphanSha);
    clearBranchInspectCache();

    const api = marksFor(fakeTodayDirty.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mpTodayDirty });
    const g = await api.get();
    const w = (g.warnings ?? []).find((msg) => msg.includes(todayBranch));
    assert.ok(w, `expected warning naming ${todayBranch}, got: ${JSON.stringify(g.warnings)}`);
    assert.doesNotMatch(w, /\bold\b/i, `today branch warning must not say "old": ${w}`);
    assert.match(w, /unsaved edits/i);
    assert.ok(w.includes(brokenWt), `expected full folder path ${brokenWt} in warning: ${w}`);
    assert.match(w, /notes and applied lines are not shown here/i);

    const saved1 = await api.set([{ target: WARY, action: "redo", note: "fresh sibling mark" }]);
    assert.equal(saved1.branch, `${todayBranch}-r02`);
    await api.commit();
    const saved2 = await api.set([{ target: WARY, action: "redo", note: "reused sibling mark" }]);
    assert.equal(saved2.branch, `${todayBranch}-r02`);
    const g2 = await api.get();
    const w2 = (g2.warnings ?? []).find((msg) => msg.includes(todayBranch));
    assert.ok(w2 && !/\bold\b/i.test(w2) && w2.includes(brokenWt) && /unsaved edits/i.test(w2),
      `subsequent read after -r02 must still warn properly without "old": ${w2}`);
    assert.deepEqual(fs.readFileSync(sheetPath), editBytesBefore, "uncommitted edit on broken today branch must remain byte for byte");
  } finally {
    fakeTodayDirty.cleanup();
  }
}));

test("L1 round 6: skip warning for clean old branch includes notes-not-shown wording and never claims unsaved edits", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": FAKE_REVIEW_PACK });
  const mp = wtPathFor(path.join(fake.root, "wt"));
  try {
    clearBranchInspectCache();
    git(fake.clone, "checkout", "-q", "--orphan", "storybook/review-2026-01-01");
    git(fake.clone, "rm", "-rf", "-q", ".");
    fs.writeFileSync(path.join(fake.clone, "orphan.txt"), "unrelated\n", "utf8");
    git(fake.clone, "add", "orphan.txt");
    git(fake.clone, "commit", "-q", "-m", "orphan");
    git(fake.clone, "checkout", "-q", "main");

    const api = marksFor(fake.clone, { now: () => new Date("2026-12-26T12:00:00Z"), autoCommitMs: 0, managedPath: mp });
    const g = await api.get();
    const w = (g.warnings ?? []).find((msg) => msg.includes("storybook/review-2026-01-01"));
    assert.ok(w);
    assert.match(w, /notes and applied lines are not shown here/i);
    assert.doesNotMatch(w, /unsaved edits/i);
  } finally {
    fake.cleanup();
  }
}));

