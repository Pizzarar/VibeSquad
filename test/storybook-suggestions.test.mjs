// PLAN_STORYBOOK_V2 V13a: server suggestions schema/storage/routes + client matching/stale/resolved/sorting + Adopt-as-Note regression tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import {
  DISMISSED_MAX,
  dismissedPath,
  readDismissed,
  readSuggestions,
  suggestionsPath,
  updateDismissed,
  validateSuggestionsFile,
  writeDismissed,
  writeSuggestions,
} from "../server/storybook/suggestions.mjs";
import { handleStorybookRoute } from "../server/storybook/api.mjs";
import { agentWriteAllowed } from "../server/vibesquad-api.mjs";

const L = await import("../src/storybookLogic.ts");
const M = await import("../src/storybookMarksLogic.ts");
const R = await import("../src/storybookReview.ts");
const S = await import("../src/storybookSuggestionsLogic.ts");

function validFile(over = {}) {
  return {
    version: 1,
    project: "efi",
    efiSha: "1234567890abcdef1234567890abcdef12345678",
    judge: "gemini-4-neon",
    createdAt: "2026-11-29T21:00:00Z",
    rubric: ["docs/VOICE_BIBLE.md@a1b2c3d4", "docs/QUEST_AUDIT.md@e5f6a7b8"],
    suggestions: [
      {
        target: {
          file: "data/questlines.json",
          data_path: '["questlines","popper","steps",1,"story"]',
          where_seen: "quests",
          line: "12",
          seen: "Bring thirty casings.",
        },
        severity: "high",
        tags: ["voice", "tone"],
        note: "Too flat for Popper; tighten rhythm and add a dry trade detail.",
      },
    ],
    ...over,
  };
}

function mockReq(method, url, body) {
  const s = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from(s ? [Buffer.from(s, "utf8")] : []);
  req.method = method;
  req.url = url;
  req.headers = { "content-type": "application/json" };
  return req;
}

function mockRes() {
  let status = 200;
  const headers = {};
  const chunks = [];
  let done;
  const finished = new Promise((resolve) => { done = resolve; });
  const res = {
    get statusCode() { return status; },
    set statusCode(v) { status = v; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      done({ status, headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
    },
  };
  return { res, finished };
}

test("V13a schema validation accepts valid file and rejects malformed or forbidden fields", () => {
  const ok = validateSuggestionsFile(validFile(), { expectedProject: "efi" });
  assert.equal(ok.ok, true);
  assert.equal(ok.data.suggestions.length, 1);

  assert.equal(validateSuggestionsFile(null).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ version: 2 })).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ project: "other" }), { expectedProject: "efi" }).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ efiSha: "not-a-sha" })).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ judge: "" })).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ createdAt: "not-a-date" })).ok, false);
  assert.equal(validateSuggestionsFile(validFile({ rubric: [""] })).ok, false);

  // Bad suggestion fields
  const badTag = validFile();
  badTag.suggestions[0].tags = ["madeup"];
  assert.equal(validateSuggestionsFile(badTag).ok, false);

  const badSev = validFile();
  badSev.suggestions[0].severity = "critical";
  assert.equal(validateSuggestionsFile(badSev).ok, false);

  const longNote = validFile();
  longNote.suggestions[0].note = "x".repeat(241);
  assert.equal(validateSuggestionsFile(longNote).ok, false);

  // Forbidden fields: never OK, never rewrite
  for (const field of ["rewrite", "owner_rewrite", "action", "ok", "verdict"]) {
    const f = validFile();
    f.suggestions[0][field] = "nope";
    const res = validateSuggestionsFile(f);
    assert.equal(res.ok, false, `expected ${field} to be rejected`);
    assert.match(res.error, /forbidden field/);
  }
});

test("V13a server storage writes suggestions and dismissals atomically under <home>/storybook/<project>/", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-sb-sug-"));
  try {
    assert.equal(suggestionsPath("efi", { home }), path.join(home, "storybook", "efi", "suggestions.json"));
    assert.equal(dismissedPath("efi", { home }), path.join(home, "storybook", "efi", "suggestions-dismissed.json"));
    assert.equal(readSuggestions("efi", { home }), null);
    assert.deepEqual(readDismissed("efi", { home }), []);

    const { data } = writeSuggestions("efi", validFile(), { home });
    assert.equal(data.judge, "gemini-4-neon");
    assert.equal(readSuggestions("efi", { home })?.suggestions.length, 1);

    const d1 = updateDismissed("efi", "key-1", { home });
    assert.deepEqual(d1, ["key-1"]);
    const d2 = updateDismissed("efi", "key-2", { home });
    assert.deepEqual(d2, ["key-1", "key-2"]);
    const d3 = updateDismissed("efi", "key-1", { undo: true, home });
    assert.deepEqual(d3, ["key-2"]);
    assert.deepEqual(readDismissed("efi", { home }), ["key-2"]);

    // Corrupt file on disk is ignored cleanly
    fs.writeFileSync(suggestionsPath("efi", { home }), "{bad json", "utf8");
    assert.equal(readSuggestions("efi", { home }), null);

    // Dismissed list cap drops oldest entries (both custom max and default DISMISSED_MAX=5000)
    assert.equal(DISMISSED_MAX, 5000);
    writeDismissed("efi", ["a", "b", "c"], { home, max: 3 });
    assert.deepEqual(updateDismissed("efi", "d", { home, max: 3 }), ["b", "c", "d"]);
    // Re-dismissing an existing key refreshes its recency
    assert.deepEqual(updateDismissed("efi", "b", { home, max: 3 }), ["c", "d", "b"]);
    const many = Array.from({ length: DISMISSED_MAX + 5 }, (_, i) => `k-${i}`);
    const capped = writeDismissed("efi", many, { home });
    assert.equal(capped.length, DISMISSED_MAX);
    assert.equal(capped[0], "k-5");
    assert.equal(capped[capped.length - 1], `k-${DISMISSED_MAX + 4}`);

    // Atomic write cleans up its .tmp file if rename fails
    const dirCollision = path.join(home, "storybook", "badproj");
    fs.mkdirSync(path.join(dirCollision, "suggestions.json"), { recursive: true });
    assert.throws(() => writeSuggestions("badproj", validFile({ project: "badproj" }), { home }));
    const leftovers = fs.readdirSync(dirCollision).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "failed atomic write must not leave .tmp files behind");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("V13a HTTP routes: GET/POST suggestions, POST dismiss, role & allowlist gates", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-sb-api-"));
  const deps = {
    suggestionsHome: home,
    resolveProject: async (p) => (p === "efi" ? { key: "efi", repoPath: "/fake", adapter: {} } : null),
  };
  try {
    // Allowlist check: agents may POST /suggestions (handler checks role), never /suggestions/dismiss
    assert.equal(agentWriteAllowed("/api/storybook/efi/suggestions"), true);
    assert.equal(agentWriteAllowed("/api/storybook/efi/suggestions/dismiss"), false);

    // GET before import
    let r = mockRes();
    assert.equal(handleStorybookRoute(mockReq("GET", "/api/storybook/efi/suggestions"), r.res, deps), true);
    let out = await r.finished;
    assert.equal(out.status, 200);
    assert.equal(out.body.exists, false);
    assert.deepEqual(out.body.suggestions, []);

    // Worker agent refused 403 on POST /suggestions
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-w1", role: "worker", team: "efi", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 403);

    // Lead agent of another team refused 403 on POST /suggestions (team binding)
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-other-lead", role: "lead", team: "vibesquad", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 403);
    assert.match(out.body.error, /Squad "vibesquad", not "efi"/);

    // Overlord of another team refused 403 on POST /suggestions (no cross-Squad write grant)
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-overlord", role: "lead", team: "vibesquad", overlord: true },
    });
    out = await r.finished;
    assert.equal(out.status, 403);

    // Agent with no team refused 403 on POST /suggestions
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-orphan", role: "lead", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 403);

    // Lead agent of matching team accepted 200 on POST /suggestions
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-lead", role: "lead", team: "efi", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.count, 1);

    // Buddy of matching team (case-insensitive) accepted 200 on POST /suggestions
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", validFile()), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-buddy", role: "brainstorm", team: "EFI", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 200);

    // Bad payload rejected 400
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions", { version: 1, project: "efi" }), r.res, deps);
    out = await r.finished;
    assert.equal(out.status, 400);

    // GET after import
    r = mockRes();
    handleStorybookRoute(mockReq("GET", "/api/storybook/efi/suggestions"), r.res, deps);
    out = await r.finished;
    assert.equal(out.status, 200);
    assert.equal(out.body.exists, true);
    assert.equal(out.body.judge, "gemini-4-neon");
    assert.equal(out.body.suggestions.length, 1);

    // Agent refused 403 on POST /suggestions/dismiss
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions/dismiss", { key: "k1" }), r.res, {
      ...deps,
      caller: { kind: "agent", id: "rn-lead", role: "lead", overlord: false },
    });
    out = await r.finished;
    assert.equal(out.status, 403);

    // Owner accepted 200 on POST /suggestions/dismiss
    r = mockRes();
    handleStorybookRoute(mockReq("POST", "/api/storybook/efi/suggestions/dismiss", { key: "k1" }), r.res, {
      ...deps,
      caller: { kind: "owner" },
    });
    out = await r.finished;
    assert.equal(out.status, 200);
    assert.deepEqual(out.body.dismissed, ["k1"]);

    // Unknown project returns 404
    r = mockRes();
    handleStorybookRoute(mockReq("GET", "/api/storybook/nope/suggestions"), r.res, deps);
    out = await r.finished;
    assert.equal(out.status, 404);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("V13a client matching: stale hidden+counted, dismissed hidden, resolved leaves Flagged, severity + story-first sort", () => {
  const storyLine = {
    kind: "line", id: "l-story", display: "Story line", links: [],
    data: { origin: "csv", rowClass: "story", file: "data/questlines.json", data_path: '["q",1,"story"]', where_seen: "quests", line: "10", current_text: "Bring thirty casings.", text: "Bring thirty casings.", status: "DRAFT" },
  };
  const uiLine = {
    kind: "line", id: "l-ui", display: "UI line", links: [],
    data: { origin: "csv", rowClass: "ui", file: "scripts/ui.gd", data_path: "", where_seen: "ui_toast", line: "42", current_text: "Stash full.", text: "Stash full.", status: "DRAFT" },
  };
  const flavorLine = {
    kind: "line", id: "l-flavor", display: "Flavor line", links: [],
    data: { origin: "csv", rowClass: "flavor", file: "data/items.json", data_path: '["items","bolt","desc"]', where_seen: "items", line: "8", current_text: "A rusty bolt.", text: "A rusty bolt.", status: "DRAFT" },
  };
  const tplLine = {
    kind: "line", id: "l-tpl", display: "Deliver template", links: [],
    data: { origin: "csv", rowClass: "ui", id: "contract_title", file: "scripts/ContractSystem.gd", data_path: "", where_seen: "contract_title", line: "99", current_text: "Deliver {count} {item}", text: "Deliver {count} {item}", status: "DRAFT" },
  };
  const contractEnt = {
    kind: "contract", id: "c_deliver_1", display: "Deliver 3 Bolts", links: [],
    data: { type: "deliver", trader: "popper", rendered: { title: "Deliver 3 Bolts", detail: "Drop off 3 bolts." } },
  };

  const entities = [storyLine, uiLine, flavorLine, tplLine, contractEnt];
  const idx = L.indexEntities(entities);
  const lines = M.allLines(idx);
  const rows = R.buildReviewRows(entities, idx, []);

  const sUiHigh = { target: M.lineTarget(uiLine), severity: "high", tags: ["clarity"], note: "Say where to clear space." };
  const sStoryHigh = { target: M.lineTarget(storyLine), severity: "high", tags: ["voice"], note: "Too flat for Popper." };
  const sFlavorMed = { target: M.lineTarget(flavorLine), severity: "med", tags: ["tone"], note: "Add texture." };
  const sContractLow = { target: M.lineTarget(tplLine), contract: "c_deliver_1", severity: "low", tags: ["consistency"], note: "Check item pluralization." };
  const sStaleText = { target: { ...M.lineTarget(storyLine), seen: "Old text that changed." }, severity: "high", tags: ["typo"], note: "Stale note." };
  const sStaleMissing = { target: { file: "data/gone.json", data_path: '["x"]', where_seen: "", line: "1", seen: "Gone." }, severity: "med", tags: ["lore"], note: "Missing row." };

  const payload = {
    exists: true,
    version: 1,
    project: "efi",
    efiSha: "abcdef12",
    judge: "gemini-4-neon",
    createdAt: "2026-11-29T21:00:00Z",
    rubric: [],
    suggestions: [sUiHigh, sStoryHigh, sFlavorMed, sContractLow, sStaleText, sStaleMissing],
    dismissed: [],
  };

  const noMarks = new Map();
  const stateOf = (e) => M.markState(e, lines, noMarks, true);
  const sum = S.matchSuggestions(payload, rows, idx, lines, stateOf);

  assert.equal(sum.exists, true);
  assert.equal(sum.judge, "gemini-4-neon");
  assert.equal(sum.staleCount, 2);
  assert.equal(sum.openCount, 4);
  assert.equal(sum.resolvedCount, 0);
  assert.equal(sum.dismissedCount, 0);

  // Sorting: high (story before ui), then med (flavor), then low (contract)
  const sorted = S.sortFlaggedRows(rows, sum.byRowId);
  assert.deepEqual(sorted.map((r) => r.entityId), ["l-story", "l-ui", "l-flavor", "c_deliver_1"]);

  const grouped = S.groupFlaggedRows(rows, sum.byRowId);
  assert.deepEqual(grouped.map((g) => g.severity), ["high", "med", "low"]);
  assert.deepEqual(grouped[0].rows.map((r) => r.entityId), ["l-story", "l-ui"]);

  // Dismissing one hides it and increments dismissedCount
  const sumDismissed = S.matchSuggestions({ ...payload, dismissed: [S.suggestionKey(sFlavorMed)] }, rows, idx, lines, stateOf);
  assert.equal(sumDismissed.openCount, 3);
  assert.equal(sumDismissed.dismissedCount, 1);

  // Marking a line (OK/redo/edit) or adding a contract note resolves it out of Flagged
  const serverMarks = M.marksByKey([
    {
      key: M.targetKey(M.lineTarget(storyLine)),
      file: storyLine.data.file, line: storyLine.data.line, data_path: storyLine.data.data_path, where_seen: storyLine.data.where_seen,
      status: "NEEDS-REWRITE", note: "Too flat for Popper.", contracts: {}, rewrite: "", text: storyLine.data.current_text, hashOk: true,
    },
    {
      key: M.targetKey(M.lineTarget(tplLine)),
      file: tplLine.data.file, line: tplLine.data.line, data_path: tplLine.data.data_path, where_seen: tplLine.data.where_seen,
      status: "NEEDS-REWRITE", note: "", contracts: { c_deliver_1: "Check item pluralization." }, rewrite: "", text: tplLine.data.current_text, hashOk: true,
    },
  ]);
  const sumResolved = S.matchSuggestions(payload, rows, idx, lines, (e) => M.markState(e, lines, serverMarks, true));
  assert.equal(sumResolved.resolvedCount, 2);
  assert.equal(sumResolved.openCount, 2);
  assert.equal(sumResolved.byRowId.has(L.entityKey("line", "l-story")), false);
  assert.equal(sumResolved.byRowId.has(L.entityKey("contract", "c_deliver_1")), false);
});

test("V13a regression: buildAdoptMark always sends action redo + note, never ok/edit/rewrite (line and contract)", () => {
  const lineEnt = {
    kind: "line", id: "l1", display: "Line 1", links: [],
    data: { origin: "csv", file: "data/questlines.json", data_path: '["q",1,"story"]', where_seen: "quests", line: "12", current_text: "Bring thirty casings." },
  };
  const tplEnt = {
    kind: "line", id: "tpl1", display: "Deliver tpl", links: [],
    data: { origin: "csv", id: "contract_title", file: "scripts/ContractSystem.gd", data_path: "", where_seen: "contract_title", line: "99", current_text: "Deliver {count} {item}" },
  };
  const contractEnt = {
    kind: "contract", id: "c_deliver_9", display: "Deliver 3 Bolts", links: [],
    data: { type: "deliver", trader: "popper" },
  };
  const lines = [lineEnt, tplEnt];

  const lineMark = S.buildAdoptMark(lineEnt, lines, { note: "Tighten Popper voice." });
  assert.ok(lineMark);
  assert.equal(lineMark.action, "redo");
  assert.equal(lineMark.note, "Tighten Popper voice.");
  assert.equal("text" in lineMark, false);
  assert.equal("rewrite" in lineMark, false);
  assert.equal("owner_rewrite" in lineMark, false);
  assert.equal("contract" in lineMark, false);
  assert.notEqual(lineMark.action, "ok");
  assert.notEqual(lineMark.action, "edit");

  const contractMark = S.buildAdoptMark(contractEnt, lines, { contract: "c_deliver_9", note: "Pluralize item name." });
  assert.ok(contractMark);
  assert.equal(contractMark.action, "redo");
  assert.equal(contractMark.note, "Pluralize item name.");
  assert.equal(contractMark.contract, "c_deliver_9");
  assert.equal("text" in contractMark, false);
  assert.equal("rewrite" in contractMark, false);
  assert.equal("owner_rewrite" in contractMark, false);
  assert.notEqual(contractMark.action, "ok");
  assert.notEqual(contractMark.action, "edit");
});

test("V13a Sto4 (A): contract flags on same ContractSystem.gd line + identical note collapse into one card; Adopt writes N per-contract Note marks", () => {
  const tplLine = {
    kind: "line", id: "l-kill-tpl", display: "Eliminate template", links: [],
    data: { origin: "csv", id: "contract_title", file: "systems/ContractSystem.gd", data_path: "", where_seen: "contract_title", line: "782", current_text: "Eliminate %d × %s for %s", text: "Eliminate %d × %s for %s", status: "DRAFT" },
  };
  const c1 = { kind: "contract", id: "k_doc_exo_trooper", display: "Eliminate Heavy Trooper", links: [], data: { type: "kill", trader: "doc", rendered: { title: "Eliminate 37-73 × Heavy Trooper for Doc", detail: "Kill." } } };
  const c2 = { kind: "contract", id: "k_doc_boilerman", display: "Eliminate Boilerman", links: [], data: { type: "kill", trader: "doc", rendered: { title: "Eliminate 20-40 × Boilerman for Doc", detail: "Kill." } } };
  const c3 = { kind: "contract", id: "k_doc_tank_diver", display: "Eliminate Tank Diver", links: [], data: { type: "kill", trader: "doc", rendered: { title: "Eliminate 20-40 × Tank Diver for Doc", detail: "Kill." } } };
  const cScale = { kind: "contract", id: "k_popper_scav", display: "Eliminate Scav", links: [], data: { type: "kill", trader: "popper", rendered: { title: "Eliminate 150-302 × Scav for Popper", detail: "Kill." } } };
  const entities = [tplLine, c1, c2, c3, cScale];
  const idx = L.indexEntities(entities);
  const lines = M.allLines(idx);
  const rows = R.buildReviewRows(entities, idx, []);
  const tplTarget = M.lineTarget(tplLine);
  const sharedDocNote = "Back-alley field medic Doc issuing endgame hit/wipe contracts contradicts her medic identity.";

  const payload = {
    exists: true, version: 1, project: "efi", efiSha: "abcdef12", judge: "gemini-4-neon", createdAt: "2026-11-29T21:00:00Z", rubric: [], dismissed: [],
    suggestions: [
      { target: tplTarget, contract: "k_doc_exo_trooper", severity: "high", tags: ["lore", "voice"], note: sharedDocNote },
      { target: tplTarget, contract: "k_doc_boilerman", severity: "med", tags: ["lore", "voice"], note: `  ${sharedDocNote.replace(" ", "   ")}  ` },
      { target: tplTarget, contract: "k_doc_tank_diver", severity: "med", tags: ["lore", "voice"], note: sharedDocNote },
      { target: tplTarget, contract: "k_popper_scav", severity: "high", tags: ["lore", "clarity"], note: "150-302 Scavs breaks QUEST_AUDIT R4 scale sense. Lower the count." },
    ],
  };

  const sum = S.matchSuggestions(payload, rows, idx, lines, (e) => M.markState(e, lines, new Map(), true));
  assert.equal(sum.openCount, 4);

  const blocks = S.groupFlaggedRows(rows, sum.byRowId);
  assert.equal(blocks.length, 1, "all 4 flags land in High (collapsed card takes highest severity)");
  assert.equal(blocks[0].severity, "high");
  assert.equal(blocks[0].cards.length, 2, "3 matching contracts collapse into 1 card + 1 singleton scale card");

  const collapsed = blocks[0].cards.find((c) => c.kind === "contract-group");
  assert.ok(collapsed, "expected a collapsed contract-group card");
  assert.equal(collapsed.items.length, 3);
  assert.deepEqual(collapsed.items.map((it) => it.row.entityId), ["k_doc_exo_trooper", "k_doc_boilerman", "k_doc_tank_diver"]);
  for (const it of collapsed.items) {
    assert.equal(S.normalizeContractNote(it.matched.suggestion.note), S.normalizeContractNote(collapsed.summaryNote));
  }

  // HARD RULE: Adopt on collapsed card writes N Note marks with per-contract targets (never bare template, never OK, never rewrite)
  const prepared = S.prepareAdoptGroup(
    collapsed.items.map(({ row, matched }) => ({ entity: idx.get(row.kind, row.entityId), suggestion: matched.suggestion })),
    lines,
  );
  assert.equal(prepared.notice, null);
  const marks = prepared.batch;
  assert.equal(marks.length, 3, "N contracts must produce N Note marks");
  assert.deepEqual(marks.map((m) => m.contract), ["k_doc_exo_trooper", "k_doc_boilerman", "k_doc_tank_diver"]);
  for (let i = 0; i < marks.length; i++) {
    assert.equal(marks[i].action, "redo");
    assert.equal(marks[i].note, collapsed.items[i].matched.suggestion.note.trim());
    assert.equal(Boolean(marks[i].contract), true, "must always target a specific contract, never bare template");
    assert.equal("rewrite" in marks[i], false);
    assert.equal("owner_rewrite" in marks[i], false);
    assert.equal("text" in marks[i], false);
  }
  // Passing the shared template line itself never emits a bare template mark, and prepareAdoptGroup returns a visible notice
  const emptyPrepared = S.prepareAdoptGroup([{ entity: tplLine, suggestion: { note: "Bare template note" } }], lines);
  assert.deepEqual(emptyPrepared.batch, []);
  assert.equal(emptyPrepared.notice, S.EMPTY_GROUP_ADOPT_NOTICE);
});

test("V13a UX R2 fix: same template with different notes gives 2 separate cards; same note gives 1 card with count 2", () => {
  const tplLine = {
    kind: "line", id: "l-kill-tpl", display: "Eliminate template", links: [],
    data: { origin: "csv", id: "contract_title", file: "systems/ContractSystem.gd", data_path: "", where_seen: "contract_title", line: "782", current_text: "Eliminate %d × %s for %s", text: "Eliminate %d × %s for %s", status: "DRAFT" },
  };
  const cDoc = { kind: "contract", id: "k_doc_a", display: "Eliminate A", links: [], data: { type: "kill", trader: "doc", rendered: { title: "Eliminate 10 × A for Doc", detail: "Kill." } } };
  const cBroker = { kind: "contract", id: "k_builder_vault", display: "Eliminate Vault Clerk", links: [], data: { type: "kill", trader: "builder", rendered: { title: "Eliminate 10 × Vault Clerk for Builder", detail: "Kill." } } };
  const entities = [tplLine, cDoc, cBroker];
  const idx = L.indexEntities(entities);
  const lines = M.allLines(idx);
  const rows = R.buildReviewRows(entities, idx, []);
  const tplTarget = M.lineTarget(tplLine);
  const stateOf = (e) => M.markState(e, lines, new Map(), true);

  // Different notes (even though both mention trader reassignment keywords) -> 2 separate cards
  const diffPayload = {
    exists: true, version: 1, project: "efi", efiSha: "abcdef12", judge: "gemini-4-neon", createdAt: "2026-11-29T21:00:00Z", rubric: [], dismissed: [],
    suggestions: [
      { target: tplTarget, contract: "k_doc_a", severity: "med", tags: ["lore"], note: "Doc issuing kill contracts contradicts her medic identity. Reassign." },
      { target: tplTarget, contract: "k_builder_vault", severity: "med", tags: ["lore"], note: "Sealed Vault enemies belong to The Broker. Reassign." },
    ],
  };
  const diffSum = S.matchSuggestions(diffPayload, rows, idx, lines, stateOf);
  const diffBlocks = S.groupFlaggedRows(rows, diffSum.byRowId);
  assert.equal(diffBlocks.length, 1);
  assert.equal(diffBlocks[0].cards.length, 2, "different notes on the same template must stay 2 separate cards");
  assert.deepEqual(diffBlocks[0].cards.map((c) => c.kind), ["row", "row"]);

  // Identical note (ignoring leading/trailing/repeated whitespace) -> 1 card with count 2
  const sameNote = "Sealed Vault enemies belong to The Broker. Reassign.";
  const samePayload = {
    ...diffPayload,
    suggestions: [
      { target: tplTarget, contract: "k_doc_a", severity: "med", tags: ["lore"], note: sameNote },
      { target: tplTarget, contract: "k_builder_vault", severity: "med", tags: ["lore"], note: `  ${sameNote.replace(" ", "  ")} ` },
    ],
  };
  const sameSum = S.matchSuggestions(samePayload, rows, idx, lines, stateOf);
  const sameBlocks = S.groupFlaggedRows(rows, sameSum.byRowId);
  assert.equal(sameBlocks.length, 1);
  assert.equal(sameBlocks[0].cards.length, 1, "identical notes on the same template collapse into 1 card");
  assert.equal(sameBlocks[0].cards[0].kind, "contract-group");
  assert.equal(sameBlocks[0].cards[0].items.length, 2);
});

test("V13a Sto4 (C): balance tag accepted by validator and grouped under 'Other → Balance' (not hidden)", () => {
  const f = validFile();
  f.suggestions[0].tags = ["balance"];
  const v = validateSuggestionsFile(f, { expectedProject: "efi" });
  assert.equal(v.ok, true);
  assert.deepEqual(v.data.suggestions[0].tags, ["balance"]);

  const storyLine = {
    kind: "line", id: "l-story", display: "Story line", links: [],
    data: { origin: "csv", rowClass: "story", file: "data/questlines.json", data_path: '["q",1,"story"]', where_seen: "quests", line: "10", current_text: "Bring thirty casings.", text: "Bring thirty casings.", status: "DRAFT" },
  };
  const balLine = {
    kind: "line", id: "l-bal", display: "Balance line", links: [],
    data: { origin: "csv", rowClass: "story", file: "data/questlines.json", data_path: '["q",2,"story"]', where_seen: "quests", line: "20", current_text: "Kill 300 scavs.", text: "Kill 300 scavs.", status: "DRAFT" },
  };
  const entities = [storyLine, balLine];
  const idx = L.indexEntities(entities);
  const lines = M.allLines(idx);
  const rows = R.buildReviewRows(entities, idx, []);
  const payload = {
    exists: true, version: 1, project: "efi", efiSha: "abcdef12", judge: "gemini-4-neon", createdAt: "2026-11-29T21:00:00Z", rubric: [], dismissed: [],
    suggestions: [
      { target: M.lineTarget(storyLine), severity: "high", tags: ["voice"], note: "Voice issue." },
      { target: M.lineTarget(balLine), severity: "high", tags: ["balance"], note: "Kill count is balance-tuned." },
    ],
  };
  const sum = S.matchSuggestions(payload, rows, idx, lines, (e) => M.markState(e, lines, new Map(), true));
  assert.equal(sum.openCount, 2, "balance-tagged flag is not hidden");
  const blocks = S.groupFlaggedRows(rows, sum.byRowId);
  assert.deepEqual(blocks.map((b) => ({ severity: b.severity, label: b.label, ids: b.rows.map((r) => r.entityId) })), [
    { severity: "high", label: "High", ids: ["l-story"] },
    { severity: "balance", label: "Other → Balance", ids: ["l-bal"] },
  ]);
});
