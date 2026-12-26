import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeFakeRepo, git } from "./storybook-fake-repo.mjs";
import {
  resolveRef, readFile, listTree, exists, makeReader, fetchRepo, fetchStampPath, readFetchStamp,
  defaultBranch, readCommitDate, isValidReviewBranchName, listSelectableRefs, resolveSelectableRef,
} from "../server/storybook/git-read.mjs";
import { parseCsv, parseCsvObjects } from "../server/storybook/csv.mjs";

const fake = makeFakeRepo();
after(() => fake.cleanup());

test("resolveRef: origin/<default> detected, explicit sha and bad refs", async () => {
  assert.equal(await defaultBranch(fake.clone), "main");
  assert.equal(await resolveRef(fake.clone), fake.sha);
  assert.equal(await resolveRef(fake.clone, "origin/main"), fake.sha);
  assert.equal(await resolveRef(fake.clone, fake.sha), fake.sha);
  await assert.rejects(resolveRef(fake.clone, "origin/nope"), /cannot resolve/);
  await assert.rejects(resolveRef(fake.clone, "--upload-pack=x"), /bad ref/);
});

test("reads the pinned sha, never the working tree", async () => {
  fs.writeFileSync(path.join(fake.clone, "data/items.json"), "DIRTY WORKING TREE");
  const txt = await readFile(fake.clone, fake.sha, "data/items.json");
  assert.match(txt, /scrap_metal/);
  assert.doesNotMatch(txt, /DIRTY/);
  assert.equal(await readFile(fake.clone, fake.sha, "data/nope.json"), null);
  assert.equal(await exists(fake.clone, fake.sha, "data/items.json"), true);
  assert.equal(await exists(fake.clone, fake.sha, "data"), true);
  assert.equal(await exists(fake.clone, fake.sha, "data/nope.json"), false);
  await assert.rejects(readFile(fake.clone, fake.sha, "../etc/passwd"), /bad path/);
  git(fake.clone, "checkout", "--", "data/items.json");
});

test("listTree: dir, recursive, missing", async () => {
  const flat = await listTree(fake.clone, fake.sha, "data");
  assert.ok(flat.some((e) => e.path === "data/traders.json" && e.type === "blob"));
  const rec = await listTree(fake.clone, fake.sha, "docs", { recursive: true });
  assert.ok(rec.some((e) => e.path === "docs/narrative/VOICE_BIBLE.md"));
  assert.deepEqual(await listTree(fake.clone, fake.sha, "nope"), []);
  const top = await listTree(fake.clone, fake.sha, "");
  assert.ok(top.some((e) => e.path === "data" && e.type === "tree"));
});

test("makeReader binds repo+sha", async () => {
  const r = makeReader(fake.clone, fake.sha);
  assert.equal(r.sha, fake.sha);
  assert.match(await r.readFile("data/rooms.json"), /Barracks/);
  assert.equal(await r.exists("systems/ScavengingSystem.gd"), true);
});

test("fetchRepo is rate limited to once per hour per repo via a stamp file", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sb-home-"));
  try {
    const t0 = 1_000_000_000_000;
    const a = await fetchRepo(fake.clone, { home, now: t0 });
    assert.equal(a.ok, true); assert.equal(a.fetched, true);
    assert.ok(fs.existsSync(fetchStampPath(fake.clone, { home })));
    assert.ok(fetchStampPath(fake.clone, { home }).startsWith(path.join(home, "storybook")));
    const b = await fetchRepo(fake.clone, { home, now: t0 + 59 * 60_000 });
    assert.equal(b.fetched, false); assert.equal(b.skipped, "rate-limited");
    assert.equal(b.nextAllowedAt, t0 + 3_600_000);
    const c = await fetchRepo(fake.clone, { home, now: t0 + 61 * 60_000 });
    assert.equal(c.fetched, true);
    // a different repo has its own stamp
    assert.notEqual(fetchStampPath(fake.clone, { home }), fetchStampPath(fake.origin, { home }));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("CSV: quoted newlines, escaped quotes, CRLF, BOM, trailing newline", () => {
  const { rows } = parseCsv('﻿a,b\r\n"x\ny","he said ""hi"""\r\n,\r\n');
  assert.deepEqual(rows, [["a", "b"], ["x\ny", 'he said "hi"'], ["", ""]]);
  const { records } = parseCsvObjects('h1,h2\n"l1\nl2",z\nq,r');
  assert.equal(records.length, 2);
  assert.equal(records[0].row.h1, "l1\nl2");
  assert.equal(records[0].line, 2);
  assert.equal(records[1].line, 4);
});

test("readCommitDate returns UTC ISO string; readFetchStamp tracks successful fetches only", async () => {
  const iso = await readCommitDate(fake.clone, fake.sha);
  assert.ok(iso && Number.isFinite(Date.parse(iso)));
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "sb-stamp-"));
  try {
    assert.equal(readFetchStamp(fake.clone, { home }), null);
    const t0 = 1_700_000_000_000;
    const ok = await fetchRepo(fake.clone, { home, now: t0 });
    assert.equal(ok.fetchedAt, new Date(t0).toISOString());
    assert.equal(readFetchStamp(fake.clone, { home }), new Date(t0).toISOString());
    // Explicit failed stamp with no prior success -> null
    const other = path.join(home, "other-repo");
    fs.writeFileSync(fetchStampPath(other, { home }), JSON.stringify({ at: t0, ok: false }));
    assert.equal(readFetchStamp(other, { home }), null);
    // Failed stamp with prior fetchedAt -> preserves prior successful time
    fs.writeFileSync(fetchStampPath(other, { home }), JSON.stringify({ at: t0 + 1000, fetchedAt: t0, ok: false }));
    assert.equal(readFetchStamp(other, { home }), new Date(t0).toISOString());
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("ref allowlist: isValidReviewBranchName, listSelectableRefs, resolveSelectableRef, and symlink/symref rejection", async () => {
  assert.equal(isValidReviewBranchName("storybook/review-2026-12-26"), true);
  assert.equal(isValidReviewBranchName("storybook/review-2026-12-26-a"), true);
  for (const bad of [
    "", "main", "origin/main", "origin/nope", "storybook/other", "storybook/review-",
    "storybook/review-..x", "storybook/review-a..b", "storybook/review-a.lock",
    "storybook/review-a.", "storybook/review-a/b", "--upload-pack=x",
    "storybook/review-a\nb", "storybook/review-a ", "storybook/review-a@{0}",
  ]) {
    assert.equal(isValidReviewBranchName(bad), false, `should reject ${JSON.stringify(bad)}`);
  }

  const f = makeFakeRepo();
  try {
    const revBranch = "storybook/review-2026-12-26";
    git(f.clone, "branch", revBranch, f.sha);
    const listed = await listSelectableRefs(f.clone);
    assert.equal(listed.defaultRef, "origin/main");
    assert.deepEqual(listed.refs, ["origin/main", revBranch]);

    const rDef = await resolveSelectableRef(f.clone, undefined);
    assert.equal(rDef.ok, true);
    assert.equal(rDef.ref, "origin/main");
    assert.equal(rDef.sha, f.sha);
    assert.equal(rDef.isDefault, true);

    const rDefExplicit = await resolveSelectableRef(f.clone, "origin/main");
    assert.equal(rDefExplicit.ok, true);
    assert.equal(rDefExplicit.ref, "origin/main");

    const rRev = await resolveSelectableRef(f.clone, revBranch);
    assert.equal(rRev.ok, true);
    assert.equal(rRev.ref, revBranch);
    assert.equal(rRev.isDefault, false);

    // Disallowed / invalid refs -> 400
    for (const bad of ["main", "origin/other", "HEAD", f.sha, "--upload-pack=x", "../main", "storybook/review-missing", "storybook/review-2026-12-26 "]) {
      const res = await resolveSelectableRef(f.clone, bad);
      assert.equal(res.ok, false, `expected reject for ${bad}`);
      assert.equal(res.status, 400, `expected 400 for ${bad}, got ${res.status}`);
    }

    // Git symref pointing a storybook/review-* ref to refs/heads/main -> rejected
    const symRefBranch = "storybook/review-symref";
    const refsDir = path.join(f.clone, ".git", "refs", "heads", "storybook");
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(refsDir, "review-symref"), "ref: refs/heads/main\n");
    const symRes = await resolveSelectableRef(f.clone, symRefBranch);
    assert.equal(symRes.ok, false);
    assert.equal(symRes.status, 400);
    assert.match(symRes.reason, /symlink/i);
    assert.ok(!(await listSelectableRefs(f.clone)).refs.includes(symRefBranch));
    fs.unlinkSync(path.join(refsDir, "review-symref"));

    // OS symlinked loose ref -> rejected
    const osLinkBranch = "storybook/review-oslink";
    const mainRefFile = path.join(f.clone, ".git", "refs", "heads", "main");
    fs.symlinkSync(mainRefFile, path.join(refsDir, "review-oslink"));
    const linkRes = await resolveSelectableRef(f.clone, osLinkBranch);
    assert.equal(linkRes.ok, false);
    assert.equal(linkRes.status, 400);
    assert.match(linkRes.reason, /symlink/i);
    assert.ok(!(await listSelectableRefs(f.clone)).refs.includes(osLinkBranch));
    fs.unlinkSync(path.join(refsDir, "review-oslink"));

    // Unresolvable default ref on bare repo -> 404
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "sb-bare-"));
    try {
      git(bare, "init", "-q");
      const bareRes = await resolveSelectableRef(bare, undefined);
      assert.equal(bareRes.ok, false);
      assert.equal(bareRes.status, 404);
    } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  } finally {
    f.cleanup();
  }
});
