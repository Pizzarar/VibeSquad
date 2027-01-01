import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { isServerSideFsError } from "../server/file-lock.mjs";
import { laneArtifactDir } from "../server/lane-spec.mjs";
import {
  readLaneProposals, upsertProposal, upsertComparison, upsertAssumption, upsertDissent,
} from "../server/proposals.mjs";

const agent = { kind: "agent", id: "rn-123", role: "lead" };
const owner = { kind: "owner", id: "owner-1" };
const comparison = { label: " Layout ", today: " Tabs ", proposed: " Panels " };
const assumption = { text: " A panel fits " };
const dissent = { position: " Keep tabs ", rationale: " Less scrolling " };
const empty = { schemaVersion: 1, laneId: "design", updatedAt: "", proposals: [] };
const invalid = { statusCode: 400, code: "PROPOSAL_INVALID" };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "proposals-"));
  const base = join(root, "checkout");
  mkdirSync(join(base, ".git"), { recursive: true });
  const file = join(laneArtifactDir("team", "design", root, base), "PROPOSALS.json");
  const child = (fn) => (patch, actor = agent, proposalId = "p") => fn("team", "design", proposalId, patch, actor, root, base);
  return {
    file, root, base,
    read: () => readLaneProposals("team", "design", root, base),
    set: (patch, actor = agent) => upsertProposal("team", "design", patch, actor, root, base),
    compare: child(upsertComparison),
    assume: child(upsertAssumption),
    dissent: child(upsertDissent),
  };
}

test("missing store, explicit and generated ids, server fields, refs and lane isolation", () => {
  const db = fixture();
  assert.deepEqual(db.read(), empty);
  assert.equal(existsSync(db.file), false);
  const spoof = { author: owner, revision: 42, createdAt: "fake", updatedAt: "fake", dissents: [dissent] };
  const { proposal, doc } = db.set({ title: "  Design  ", ...spoof });
  assert.match(proposal.id, /^prop-[a-f0-9]{8}$/);
  assert.equal(new Date(proposal.createdAt).toISOString(), proposal.createdAt);
  assert.deepEqual(proposal, {
    id: proposal.id, title: "Design", summary: "", status: "draft", revision: 1, author: agent,
    createdAt: doc.updatedAt, updatedAt: doc.updatedAt, comparisons: [], assumptions: [], dissents: [], choices: [], refs: [],
  });
  assert.deepEqual(db.read(), doc);
  const refs = ["decision:ny-123", "judgment:j1", "plan:docs/plan.md", "version:pv_123abc"];
  db.set({ id: "p", title: "Second", summary: " Short ", refs: [...refs, " judgment:j1 "] }, owner);
  const result = db.set({ id: proposal.id, status: "open", ...spoof }, owner);
  assert.deepEqual(result.proposal, { ...proposal, revision: 2, status: "open", updatedAt: result.doc.updatedAt });
  assert.equal(result.doc.proposals.length, 2);
  assert.equal(result.doc.proposals[1].id, "p");
  assert.equal(result.doc.proposals[1].summary, "Short");
  assert.deepEqual(result.doc.proposals[1].refs, refs);
  assert.deepEqual(db.read(), result.doc);
  assert.deepEqual(JSON.parse(readFileSync(join(db.base, "docs/lanes/design/PROPOSALS.json"), "utf8")), result.doc);
  assert.deepEqual(readLaneProposals("team", "other", db.root, db.base), { ...empty, laneId: "other" });
});

test("lane aliases share the canonical id on missing, saved and unreadable documents", () => {
  const { root, base } = fixture();
  for (const [alias, canonical] of [["", "vibesquad"], [" a/b ", "a-b"]]) {
    const read = (lane) => readLaneProposals("team", lane, root, base);
    assert.deepEqual(read(alias), { ...empty, laneId: canonical });
    const { doc } = upsertProposal("team", alias, { id: "p", title: "Plan" }, agent, root, base);
    assert.equal(doc.laneId, canonical);
    assert.deepEqual(read(canonical), doc);
    const edit = upsertAssumption("team", canonical, "p", assumption, agent, root, base);
    assert.deepEqual(read(alias), edit.doc);
    const file = join(base, "docs", "lanes", canonical, "PROPOSALS.json");
    writeFileSync(file, "{");
    assert.equal(read(alias).laneId, canonical);
    assert.equal(read(alias).unreadable, true);
  }
});

test("individual refs accept 200 characters and reject 201 without a revision bump", () => {
  const db = fixture();
  const ref = "plan:" + "a".repeat(195);
  const { doc } = db.set({ id: "p", title: "Plan", refs: [ref] });
  assert.deepEqual(doc.proposals[0].refs, [ref]);
  assert.throws(() => db.set({ id: "p", refs: ["plan:ok", ref + "b"] }), invalid);
  assert.deepEqual(db.read(), doc);
});

test("each create and partial update advances the parent revision and preserves nested identity", () => {
  const db = fixture();
  db.set({ id: "p", title: "Plan" });
  const cmp = db.compare({ ...comparison, todayVersionId: "pv_abc123", proposedVersionId: "pv_abc456" });
  assert.match(cmp.comparison.id, /^cmp-[a-f0-9]{8}$/);
  assert.equal(cmp.proposal.revision, 2);
  const asm = db.assume({ ...assumption, versionId: "pv_abc456" });
  assert.match(asm.assumption.id, /^asm-[a-f0-9]{8}$/);
  assert.equal(asm.assumption.status, "unverified");
  assert.equal(asm.proposal.revision, 3);
  const dis = db.dissent({ ...dissent, author: owner, createdAt: "fake" });
  assert.match(dis.dissent.id, /^dis-[a-f0-9]{8}$/);
  assert.deepEqual(dis.dissent.author, agent);
  assert.equal(dis.dissent.createdAt, dis.doc.updatedAt);
  assert.equal(dis.dissent.status, "open");
  assert.equal(dis.proposal.revision, 4);
  const updated = db.compare({ id: cmp.comparison.id, impact: " Screen space " });
  assert.equal(updated.proposal.revision, 5);
  assert.deepEqual(updated.comparison, {
    id: cmp.comparison.id, label: "Layout", today: "Tabs", proposed: "Panels", impact: "Screen space",
    todayVersionId: "pv_abc123", proposedVersionId: "pv_abc456",
  });
  const verified = db.assume({ id: asm.assumption.id, status: "verified", evidence: " Tested " });
  assert.equal(verified.proposal.revision, 6);
  assert.deepEqual(verified.assumption, {
    id: asm.assumption.id, text: "A panel fits", versionId: "pv_abc456",
    status: "verified", evidence: "Tested", updatedAt: verified.doc.updatedAt,
  });
  const resolved = db.dissent({ id: dis.dissent.id, author: owner, status: "addressed", resolution: " Tested " }, owner);
  assert.equal(resolved.proposal.revision, 7);
  assert.deepEqual(resolved.dissent, {
    ...dis.dissent, status: "addressed", resolution: "Tested", updatedAt: resolved.doc.updatedAt,
  });
  const final = db.set({ id: "p", title: "Plan B", revision: 0, comparisons: [], assumptions: [], dissents: [] });
  assert.equal(final.proposal.revision, 8);
  assert.deepEqual(final.proposal.comparisons, [updated.comparison]);
  assert.deepEqual(final.proposal.assumptions, [verified.assumption]);
  assert.deepEqual(final.proposal.dissents, [resolved.dissent]);
  assert.deepEqual(db.read(), final.doc);
});

test("only an owner can set accepted, rejected or overruled", () => {
  const db = fixture();
  const forbidden = { statusCode: 403, code: "PROPOSAL_OWNER_ONLY" };
  for (const status of ["accepted", "rejected"]) {
    const patch = { id: "p", title: "Plan", status, author: owner };
    assert.throws(() => db.set(patch), forbidden);
    assert.equal(db.set(patch, owner).proposal.status, status);
  }
  assert.throws(() => db.set({ id: "p", status: " accepted " }), invalid);
  const patch = { ...dissent, status: "overruled" };
  assert.throws(() => db.dissent(patch), forbidden);
  assert.throws(() => db.dissent({ ...patch, status: " overruled " }), invalid);
  assert.equal(db.dissent(patch, owner).dissent.status, "overruled");
});

test("bad fields, refs, actors and ids cannot change a saved proposal", () => {
  const db = fixture();
  const { doc } = db.set({ title: "Plan", id: "p" });
  const long = "x".repeat(4001);
  for (const patch of [null, [], {}]) assert.throws(() => db.set(patch), invalid);
  for (const patch of [{ title: " " }, { title: 3 }, { title: long.slice(0, 201) },
    { summary: null }, { summary: long }, { status: "ready" }, { refs: "plan:x" },
    ...["", " ", "plain", ":x", "x: ", "version:bad", 1].map((ref) => ({ refs: [ref] })),
    { refs: Array.from({ length: 51 }, (_, i) => "plan:" + i) }]) {
    assert.throws(() => db.set({ id: "p", ...patch }), invalid);
  }
  for (const fn of [db.set, db.compare, db.assume, db.dissent]) {
    const complete = { title: "Plan", ...comparison, ...assumption, ...dissent };
    for (const actor of [null, {}, { kind: "lead", id: "x" }, { ...agent, id: " " }, { ...agent, id: 3 }, { ...agent, role: [] }]) {
      assert.throws(() => fn(complete, actor), invalid);
    }
    for (const id of ["", null, "A", "/bad", "-id", "z".repeat(65), 123]) {
      assert.throws(() => fn({ ...complete, id }), invalid);
    }
  }
  for (const patch of [{ label: "" }, { today: " " }, { proposed: long }, { impact: long.slice(0, 1001) },
    { todayVersionId: "pv_123" }, { proposedVersionId: "pv_UPPERCASE" }]) {
    assert.throws(() => db.compare({ ...comparison, ...patch }), invalid);
  }
  for (const patch of [{ text: " " }, { text: long.slice(0, 2001) }, { evidence: long }, { status: "open" }, { versionId: 1 }]) {
    assert.throws(() => db.assume({ ...assumption, ...patch }), invalid);
  }
  for (const patch of [{ position: long.slice(0, 1001) }, { rationale: "" }, { resolution: long }, { status: "verified" }]) {
    assert.throws(() => db.dissent({ ...dissent, ...patch }), invalid);
  }
  assert.deepEqual(db.read(), doc);
});

test("unknown parent returns 404 without creating the file", () => {
  const db = fixture();
  for (const fn of [db.compare, db.assume, db.dissent]) {
    assert.throws(() => fn({}), { statusCode: 404, code: "PROPOSAL_NOT_FOUND" });
    assert.throws(() => fn({}, agent, "/bad"), invalid);
  }
  assert.equal(existsSync(db.file), false);
});

test("caps reject additions while explicit ids can still be updated", () => {
  const db = fixture();
  const limit = { statusCode: 400, code: "PROPOSAL_LIMIT" };
  db.set({ id: "p", title: "Plan" });
  for (let i = 1; i < 100; i++) db.set({ title: "Plan " + i });
  assert.throws(() => db.set({ title: "Overflow" }), limit);
  assert.equal(db.set({ id: "p", status: "open" }).doc.proposals.length, 100);
  for (const [fn, patch, key] of [[db.compare, comparison, "comparisons"], [db.assume, assumption, "assumptions"], [db.dissent, dissent, "dissents"]]) {
    for (let i = 0; i < 50; i++) fn({ ...patch, id: "item-" + i });
    assert.throws(() => fn(patch), limit);
    assert.equal(fn({ id: "item-0" }).proposal[key].length, 50);
  }
  assert.equal(db.read().proposals[0].revision, 155);
});

test("malformed JSON, invalid roots and damaged records are never overwritten", () => {
  const db = fixture();
  const { doc, proposal } = db.set({ id: "p", title: "Plan" });
  for (const raw of ["{", "", "null", "[]", "{}", JSON.stringify({ ...doc, schemaVersion: 2 }),
    JSON.stringify({ ...doc, laneId: "other" }), JSON.stringify({ ...doc, updatedAt: "invalid" }),
    JSON.stringify({ ...doc, proposals: {} }), JSON.stringify({ ...doc, proposals: [proposal, proposal] }),
    JSON.stringify({ ...doc, proposals: [{ ...proposal, revision: 0 }] }),
    JSON.stringify({ ...doc, proposals: [{ ...proposal, assumptions: [null] }] })]) {
    writeFileSync(db.file, raw);
    const { error, ...result } = db.read();
    assert.ok(error);
    assert.deepEqual(result, { ...empty, unreadable: true });
    for (const [fn, patch] of [[db.set, { title: "New" }], [db.compare, comparison], [db.assume, assumption], [db.dissent, dissent]]) {
      assert.throws(() => fn(patch), { code: "PROPOSALS_UNREADABLE", statusCode: 409 });
      assert.equal(readFileSync(db.file, "utf8"), raw);
      assert.equal(existsSync(db.file + ".lock"), false);
    }
  }
  writeFileSync(db.file, "\uFEFF" + JSON.stringify(doc));
  assert.deepEqual(db.read(), doc);
  assert.equal(db.set({ id: "p", summary: "Edit" }).proposal.revision, 2);
});

test("a directory in place of the file is unreadable", () => {
  const db = fixture();
  mkdirSync(db.file, { recursive: true });
  assert.equal(db.read().unreadable, true);
  assert.throws(() => db.set({ title: "Plan" }), { code: "PROPOSALS_UNREADABLE", statusCode: 409 });
});

test("a blocked lane directory is a storage failure, not a corrupt document", () => {
  const db = fixture();
  const dir = dirname(db.file);
  mkdirSync(dirname(dir), { recursive: true });
  writeFileSync(dir, "blocked");
  assert.throws(() => db.set({ title: "Plan" }), isServerSideFsError);
  assert.equal(readFileSync(dir, "utf8"), "blocked");
});

test("lock directory errors retain syscall metadata for the API's 503 handler", () => {
  const db = fixture();
  const original = fs.mkdirSync;
  const error = Object.assign(new Error("No space at " + dirname(db.file)), { syscall: "mkdir", code: "ENOSPC" });
  fs.mkdirSync = (path, ...args) => {
    if (path === dirname(db.file)) throw error;
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => db.set({ title: "Plan" }), (caught) => caught === error && isServerSideFsError(caught));
  } finally {
    fs.mkdirSync = original;
    syncBuiltinESMExports();
  }
});

test("unreadable messages never echo a path from invalid JSON", () => {
  const db = fixture();
  db.set({ title: "Plan" });
  writeFileSync(db.file, db.file);
  const result = db.read();
  assert.equal(result.unreadable, true);
  assert.equal(result.error, "Cannot read PROPOSALS.json");
  assert.throws(() => db.set({ title: "New" }), {
    code: "PROPOSALS_UNREADABLE", statusCode: 409, message: result.error,
  });
});

test("concurrent writers preserve every assumption and revision", async () => {
  const db = fixture();
  db.set({ id: "p", title: "Plan" });
  const module = new URL("../server/proposals.mjs", import.meta.url);
  const script = `
    import { upsertAssumption } from ${JSON.stringify(module.href)};
    const [root, base, id] = process.argv.slice(1);
    for (let n = 0; n < 4; n++) {
      upsertAssumption("team", "design", "p", { id: id + "-" + n, text: "Check" }, { kind: "agent", id }, root, base);
    }
  `;
  await Promise.all(["a", "b", "c"].map((id) =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, db.root, db.base, id])));
  const [proposal] = db.read().proposals;
  assert.equal(proposal.assumptions.length, 12);
  assert.equal(proposal.revision, 13);
});
