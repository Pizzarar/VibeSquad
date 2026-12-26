// B2: Storybook game-data check dismissals store, API routes, owner-only guards,
// damaged-file safety, stable ID parity, and send-to-lane inbox integration.
// Uses invented fixture names only and temp dir under ~/.cache/vs-test-tmp/content-dismiss.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { makeFakeRepo } from "./storybook-fake-repo.mjs";

const testBase = path.join(os.homedir(), ".cache", "vs-test-tmp", "content-dismiss");
fs.mkdirSync(testBase, { recursive: true });
const tmp = fs.mkdtempSync(path.join(testBase, "b2-"));
const home = path.join(tmp, "vs-home");
fs.mkdirSync(home, { recursive: true });
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VIBESQUAD_TEAMS_FILE;
const fake = makeFakeRepo();
after(() => {
  fake.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const {
  CHECK_ID_MAX_LEN,
  checkDismissalsPath,
  findingDismissId: serverDismissId,
  readCheckDismissals,
  resetDamagedCheckDismissals,
  updateCheckDismissal,
} = await import("../server/storybook/check-dismissals.mjs");
const { clearStorybookCache } = await import("../server/storybook/api.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { localTokenHeaders } = await import("../server/local-token.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { listInboxCards } = await import("../server/inbox.mjs");
const {
  buildListItems,
  findingDismissId: clientDismissId,
  partitionDismissedItems,
  problemCount,
  scopeCounts,
} = await import("../src/storybookLogic.ts");

getLocalToken();

test("server and client findingDismissId match; prevents collisions, surfaces changed facts, caps long ids", () => {
  const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

  // Explicit short id from #17/#20/#21/#22 is preserved verbatim
  const dupAsk = {
    id: "check:#20:dup-ask:salve:420:herbalist:encouragement:enc:h:0+apothecary:encouragement:enc:a:1",
    check: "#20",
    severity: "warn",
    entityRef: { kind: "item", id: "salve" },
    msg: "duplicate ask: Herbal Salve (salve) x420",
    source: { path: "data/relations.json", line: 38 },
  };
  assert.equal(serverDismissId(dupAsk), dupAsk.id);
  assert.equal(clientDismissId(dupAsk), dupAsk.id);

  // M2: Explicit id > 512 chars (e.g. 60-chain opener) is hashed deterministically to <= CHECK_ID_MAX_LEN
  const sixtyChains = Array.from({ length: 60 }, (_, i) => `trader_${String(i).padStart(2, "0")}`).join("+");
  const longOpener = {
    id: `check:#21:opener:deliver:60of60:${sixtyChains}`,
    check: "#21",
    severity: "warn",
    entityRef: null,
    msg: "60/60 quest chains open with deliver",
    source: { path: "data/quests.json", line: 10 },
  };
  assert.ok(longOpener.id.length > CHECK_ID_MAX_LEN);
  const longServer = serverDismissId(longOpener);
  const longClient = clientDismissId(longOpener);
  assert.equal(longServer, longClient);
  assert.equal(longServer, `check:#21:h:${sha(longOpener.id)}`);
  assert.ok(longServer.length <= CHECK_ID_MAX_LEN);
  const longOpenerChanged = { ...longOpener, id: `${longOpener.id}+trader_60` };
  assert.notEqual(serverDismissId(longOpener), serverDismissId(longOpenerChanged));

  // M1: entity-anchored finding stays dismissed on unrelated source.line shifts, changes on fact change
  const f1 = {
    check: "#12",
    severity: "warn",
    entityRef: { kind: "item", id: "lantern" },
    msg: "lantern (item:lantern) has 2 location values: North Pier (location:7, data/a.json) vs South Quay (location:8, data/b.json)",
    source: { path: "data/a.json", line: 18 },
  };
  const f1LineShifted = {
    ...f1,
    source: { path: "data/a.json", line: 54 },
  };
  const f1NumericIdChanged = {
    ...f1,
    msg: "lantern (item:lantern) has 2 location values: North Pier (location:9, data/a.json) vs South Quay (location:8, data/b.json)",
  };
  const f1OtherEntity = {
    ...f1,
    entityRef: { kind: "item", id: "compass" },
  };
  assert.equal(serverDismissId(f1), clientDismissId(f1));
  assert.equal(serverDismissId(f1), serverDismissId(f1LineShifted));
  assert.notEqual(serverDismissId(f1), serverDismissId(f1NumericIdChanged), "numeric entity id change must show again");
  assert.notEqual(serverDismissId(f1), serverDismissId(f1OtherEntity));

  // M1 probe: #8 duplicate TODO comments in the same file at different lines must NOT collide
  const todo10 = {
    check: "#8",
    severity: "info",
    entityRef: null,
    msg: "STORY-TODO comment in scripts/x.gd:10: STORY-TODO: write this",
    source: { path: "scripts/x.gd", line: 10 },
  };
  const todo80 = {
    check: "#8",
    severity: "info",
    entityRef: null,
    msg: "STORY-TODO comment in scripts/x.gd:80: STORY-TODO: write this",
    source: { path: "scripts/x.gd", line: 80 },
  };
  assert.equal(serverDismissId(todo10), clientDismissId(todo10));
  assert.equal(serverDismissId(todo80), clientDismissId(todo80));
  assert.notEqual(serverDismissId(todo10), serverDismissId(todo80), "duplicate TODOs at different lines must not collide");

  // M1 probe: #3 repeated quote cited twice in one doc (different doc lines, and same doc line citing different data lines)
  const quoteLine12 = {
    check: "#3",
    severity: "warn",
    entityRef: null,
    msg: 'GUIDE quotes "old lantern glow" at data/items.json:10, which no longer contains it (not found anywhere in the data)',
    source: { path: "docs/guide.md", line: 12 },
  };
  const quoteLine48 = {
    ...quoteLine12,
    source: { path: "docs/guide.md", line: 48 },
  };
  const quoteSameLineOtherCite = {
    ...quoteLine12,
    msg: 'GUIDE quotes "old lantern glow" at data/items.json:99, which no longer contains it (not found anywhere in the data)',
  };
  assert.notEqual(serverDismissId(quoteLine12), serverDismissId(quoteLine48), "repeated quote on different doc lines must not collide");
  assert.notEqual(serverDismissId(quoteLine12), serverDismissId(quoteSameLineOtherCite), "different cited data lines must not collide");

  // Unicode & emoji SHA-256 parity (multi-byte UTF-8)
  const uni = {
    check: "#10",
    severity: "warn",
    entityRef: { kind: "line", id: "cafe_é_🦀" },
    msg: "tone ban (test): “café — 🏮” in text",
    source: { path: "data/lines.json", line: 3 },
  };
  assert.equal(serverDismissId(uni), clientDismissId(uni));

  // Randomized 1,000-sample parity check between server and client findingDismissId
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = (arr) => arr[rand() % arr.length];
  const checks = ["#1", "#3", "#8", "#10", "#12", "#17", "#20", "#21", "#22", ""];
  const words = ["alpha", "location:7", "location:9", "scripts/a.gd:10", "é", "🏮", "  ", "\u0000", "x".repeat(600)];
  for (let i = 0; i < 1000; i++) {
    const hasId = rand() % 4 === 0;
    const hasRef = rand() % 2 === 0;
    const hasSrc = rand() % 3 !== 0;
    const f = {
      ...(hasId ? { id: `${pick(checks)}:${pick(words)}:${rand()}` } : {}),
      check: pick(checks),
      entityRef: hasRef ? { kind: pick(["item", "location", "line", "a:b"]), id: pick(words) } : null,
      source: hasSrc ? { path: `data/${pick(words)}.json`, line: rand() % 3 === 0 ? null : rand() % 500 } : null,
      msg: `${pick(words)} ${pick(words)} ${pick(words)}`,
    };
    assert.equal(serverDismissId(f), clientDismissId(f), `mismatch at sample ${i}: ${JSON.stringify(f)}`);
  }
});

test("partitionDismissedItems filters dismissed findings out of counts and surfaces changed facts", () => {
  const fKeep = { check: "#1", severity: "error", entityRef: null, msg: "missing item apple", source: { path: "data/quests.json", line: 10 } };
  const fDismiss = {
    id: "check:#20:dup-ask:salve:100:baker:quest:b1+miller:quest:m1",
    check: "#20",
    severity: "warn",
    entityRef: { kind: "item", id: "salve" },
    msg: "duplicate ask: salve x100",
    source: { path: "data/quests.json", line: 20 },
  };
  const fChanged = {
    id: "check:#20:dup-ask:salve:150:baker:quest:b1+miller:quest:m1",
    check: "#20",
    severity: "warn",
    entityRef: { kind: "item", id: "salve" },
    msg: "duplicate ask: salve x150",
    source: { path: "data/quests.json", line: 20 },
  };
  const items = buildListItems({ entities: [], findings: [fKeep, fDismiss, fChanged] });
  const dismissals = [{ id: fDismiss.id, reason: "Intentional rival ask", by: "owner", at: "2026-12-26T18:00:00.000Z" }];
  const { active, dismissed } = partitionDismissedItems(items, dismissals);
  assert.equal(active.length, 2);
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0].item.dismissId, fDismiss.id);
  assert.equal(dismissed[0].dismissal.reason, "Intentional rival ask");
  assert.equal(problemCount(active), 1);
  assert.equal(scopeCounts(active).other, 1);
  assert.ok(active.some((it) => it.dismissId === fChanged.id), "changed fact must show again");
});

test("store persists atomically and refuses to overwrite or hide a damaged file", () => {
  const storeHome = path.join(tmp, "store-home");
  const proj = "sample";
  const filePath = checkDismissalsPath(proj, { home: storeHome });

  const initial = readCheckDismissals(proj, { home: storeHome });
  assert.equal(initial.ok, true);
  assert.equal(initial.exists, false);
  assert.equal(initial.damaged, false);
  assert.deepEqual(initial.dismissals, []);

  // Write dismissal + reload + undo
  const added = updateCheckDismissal(proj, { id: "check:#20:dup-ask:tea:5:a:quest:1+b:quest:2", reason: "Planned overlap", at: "2026-12-26T18:00:00.000Z" }, { home: storeHome });
  assert.equal(added.dismissals.length, 1);
  const reloaded = readCheckDismissals(proj, { home: storeHome });
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.exists, true);
  assert.deepEqual(reloaded.dismissals, [{ id: "check:#20:dup-ask:tea:5:a:quest:1+b:quest:2", reason: "Planned overlap", by: "owner", at: "2026-12-26T18:00:00.000Z" }]);

  const undone = updateCheckDismissal(proj, { id: "check:#20:dup-ask:tea:5:a:quest:1+b:quest:2", undo: true }, { home: storeHome });
  assert.deepEqual(undone.dismissals, []);

  // Corrupt JSON -> must report damaged and MUST NOT overwrite on write or undo
  const damagedJson = "{ not valid json !!!";
  fs.writeFileSync(filePath, damagedJson, "utf8");
  const badRead = readCheckDismissals(proj, { home: storeHome });
  assert.equal(badRead.ok, false);
  assert.equal(badRead.exists, true);
  assert.equal(badRead.damaged, true);
  assert.match(badRead.error, /damaged/i);
  assert.doesNotMatch(badRead.error, new RegExp(storeHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  assert.throws(
    () => updateCheckDismissal(proj, { id: "check:#21:opener:deliver:a+b", reason: "ok" }, { home: storeHome }),
    (err) => err.status === 409 && err.code === "damaged",
  );
  assert.throws(
    () => updateCheckDismissal(proj, { id: "check:#21:opener:deliver:a+b", undo: true }, { home: storeHome }),
    (err) => err.status === 409 && err.code === "damaged",
  );
  assert.equal(fs.readFileSync(filePath, "utf8"), damagedJson, "damaged file must stay untouched");

  // Schema-invalid JSON -> also damaged and untouched
  const badSchema = JSON.stringify({ version: 99, dismissals: "nope" });
  fs.writeFileSync(filePath, badSchema, "utf8");
  const badSchemaRead = readCheckDismissals(proj, { home: storeHome });
  assert.equal(badSchemaRead.damaged, true);
  assert.equal(fs.readFileSync(filePath, "utf8"), badSchema);

  // L5: resetDamagedCheckDismissals keeps the damaged copy aside and starts fresh
  const reset = resetDamagedCheckDismissals(proj, { home: storeHome, now: new Date("2026-12-26T20:30:00.000Z") });
  assert.equal(reset.ok, true);
  assert.match(reset.backupName, /^check-dismissals\.damaged-2026-12-26T20-30-00Z-[0-9a-f]{6}\.json$/);
  const backupPath = path.join(path.dirname(filePath), reset.backupName);
  assert.equal(fs.readFileSync(backupPath, "utf8"), badSchema, "damaged copy must be preserved verbatim");
  const afterReset = readCheckDismissals(proj, { home: storeHome });
  assert.equal(afterReset.ok, true);
  assert.equal(afterReset.damaged, false);
  assert.deepEqual(afterReset.dismissals, []);

  // Refuses to reset a healthy file
  assert.throws(
    () => resetDamagedCheckDismissals(proj, { home: storeHome }),
    (err) => err.status === 409 && err.code === "not_damaged",
  );
  // New writes succeed after reset
  const afterWrite = updateCheckDismissal(proj, { id: "check:#21:opener:deliver:4of4:a+b+c+d", reason: "ok" }, { home: storeHome });
  assert.equal(afterWrite.dismissals.length, 1);

  // Symlink is treated as damaged and moved aside (without deleting the symlink target)
  const symProj = "symlink-sample";
  const symFile = checkDismissalsPath(symProj, { home: storeHome });
  fs.mkdirSync(path.dirname(symFile), { recursive: true });
  const targetFile = path.join(tmp, "external-keep.txt");
  fs.writeFileSync(targetFile, "do not touch", "utf8");
  fs.symlinkSync(targetFile, symFile);
  assert.equal(readCheckDismissals(symProj, { home: storeHome }).damaged, true);
  const symReset = resetDamagedCheckDismissals(symProj, { home: storeHome });
  assert.equal(fs.lstatSync(path.join(path.dirname(symFile), symReset.backupName)).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(targetFile, "utf8"), "do not touch");
  assert.equal(readCheckDismissals(symProj, { home: storeHome }).damaged, false);
});

test("HTTP routes: owner-only dismiss/undo/damaged refusal and send-to-lane inbox card", async () => {
  const rootDir = path.join(tmp, "root");
  fs.mkdirSync(rootDir, { recursive: true });
  const teams = [
    {
      id: "efi",
      name: "Sample Game",
      paths: ["fake-sample"],
      lanes: [
        { id: "economy", name: "Economy", code: "eco" },
        { id: "retired", name: "Retired", code: "ret", state: "removed" },
      ],
    },
    {
      id: "other-squad",
      name: "Other Squad",
      paths: [],
      lanes: [
        { id: "other-lane", name: "Other Lane", code: "oth" },
      ],
    },
  ];
  fs.writeFileSync(path.join(rootDir, "teams.json"), JSON.stringify({ teams }), "utf8");

  const longChains = Array.from({ length: 65 }, (_, i) => `chain_${String(i).padStart(2, "0")}`).join("+");
  const SAMPLE_FINDINGS = [
    {
      id: "check:#20:dup-ask:salve:420:herbalist:encouragement:enc:h:0+apothecary:encouragement:enc:a:1",
      check: "#20",
      severity: "warn",
      entityRef: { kind: "item", id: "salve" },
      msg: "duplicate ask: Herbal Salve (salve) x420 is asked by herbalist and apothecary",
      source: { path: "data/relations.json", line: 38 },
    },
    {
      check: "#1",
      severity: "error",
      entityRef: null,
      msg: "broken ref: missing item ember",
      source: { path: "data/quests.json", line: 12 },
    },
    {
      id: `check:#21:opener:deliver:65of65:${longChains}`,
      check: "#21",
      severity: "warn",
      entityRef: null,
      msg: "65/65 quest chains open with deliver",
      source: { path: "data/quests.json", line: 2 },
    },
  ];

  const dismissalsHome = path.join(tmp, "http-dismissals-home");
  clearStorybookCache();
  const mw = createVibesquadMiddleware(rootDir, {
    storybook: {
      teams,
      resolvePath: (p) => (p === "fake-sample" ? fake.clone : null),
      runChecks: async () => SAMPLE_FINDINGS,
      dismissalsHome,
    },
  });
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("not found"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const call = (method, url, headers = {}, body = undefined) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: url,
      headers: {
        ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let data = "";
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data || "{}") }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });

  try {
    const owner = localTokenHeaders();
    const fid = SAMPLE_FINDINGS[0].id;

    // Non-owner refused 403 on write endpoints
    assert.equal((await call("POST", "/api/storybook/efi/checks/dismiss", {}, { id: fid, reason: "nope" })).status, 403);
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", {}, { id: fid, laneId: "economy" })).status, 403);

    // Owner GET starts clean
    const g0 = await call("GET", "/api/storybook/efi/checks/dismissals");
    assert.equal(g0.status, 200);
    assert.equal(g0.body.damaged, false);
    assert.deepEqual(g0.body.dismissals, []);

    // Owner dismisses with reason; persists on reload GET
    const d1 = await call("POST", "/api/storybook/efi/checks/dismiss", owner, { id: fid, reason: "Both traders share this sink for now" });
    assert.equal(d1.status, 200);
    assert.equal(d1.body.dismissals.length, 1);
    assert.equal(d1.body.dismissals[0].id, fid);
    assert.equal(d1.body.dismissals[0].reason, "Both traders share this sink for now");

    const g1 = await call("GET", "/api/storybook/efi/checks/dismissals");
    assert.equal(g1.body.dismissals.length, 1);
    assert.equal(g1.body.dismissals[0].reason, "Both traders share this sink for now");

    // Wrong HTTP methods return 405
    assert.equal((await call("POST", "/api/storybook/efi/checks/dismissals", owner, {})).status, 405);
    assert.equal((await call("GET", "/api/storybook/efi/checks/dismiss")).status, 405);

    // Owner undoes dismissal
    const u1 = await call("POST", "/api/storybook/efi/checks/dismiss", owner, { id: fid, undo: true });
    assert.equal(u1.status, 200);
    assert.deepEqual(u1.body.dismissals, []);

    // send-to-lane reuses addStorybookInboxCard, rejects removed lane, other-Squad lane & unknown finding, dedupes repeats
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "retired" })).status, 400);
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "other-lane" })).status, 400);
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: "check:#99:missing", laneId: "economy" })).status, 404);

    const s1 = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "economy" });
    assert.equal(s1.status, 200);
    assert.equal(s1.body.ok, true);
    assert.equal(s1.body.reused, false);

    const s2 = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "economy" });
    assert.equal(s2.status, 200);
    assert.equal(s2.body.reused, true);

    // Finding without its own id (fallback id) can be sent and creates an inbox card
    const fallbackId = clientDismissId(SAMPLE_FINDINGS[1]);
    const sFallback = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fallbackId, laneId: "economy" });
    assert.equal(sFallback.status, 200);
    assert.equal(sFallback.body.ok, true);
    assert.equal(sFallback.body.reused, false);

    // M2: Finding with >512-char explicit id is dismissable AND sendable using the shortened hash id
    assert.ok(SAMPLE_FINDINGS[2].id.length > CHECK_ID_MAX_LEN);
    const longId = clientDismissId(SAMPLE_FINDINGS[2]);
    assert.ok(longId.length <= CHECK_ID_MAX_LEN);
    const dLong = await call("POST", "/api/storybook/efi/checks/dismiss", owner, { id: longId, reason: "Intentional opener" });
    assert.equal(dLong.status, 200);
    assert.ok(dLong.body.dismissals.some((d) => d.id === longId));
    const sLong = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: longId, laneId: "economy" });
    assert.equal(sLong.status, 200);
    assert.equal(sLong.body.ok, true);

    const cards = listInboxCards(rootDir).filter((c) => c.source === "storybook");
    assert.equal(cards.length, 3);
    assert.equal(cards[0].laneId, "economy");
    assert.ok(cards.some((c) => c.storybook?.finding?.id === fid && c.storybook?.finding?.rule === "#20"));
    assert.ok(cards.some((c) => c.storybook?.finding?.id === fallbackId && c.storybook?.finding?.rule === "#1"));
    assert.ok(cards.some((c) => c.storybook?.finding?.id === longId && c.storybook?.finding?.rule === "#21"));

    // Resetting a healthy file is refused with 409
    assert.equal((await call("POST", "/api/storybook/efi/checks/reset-damaged", {}, {})).status, 403);
    const rHealthy = await call("POST", "/api/storybook/efi/checks/reset-damaged", owner, {});
    assert.equal(rHealthy.status, 409);
    assert.equal(rHealthy.body.code, "not_damaged");

    // Damaged file via HTTP: GET surfaces damaged=true, POST dismiss refuses 409 without overwriting,
    // reset-damaged keeps damaged copy aside and restores healthy empty store.
    const fp = checkDismissalsPath("efi", { home: dismissalsHome });
    fs.writeFileSync(fp, "{broken", "utf8");
    const gd = await call("GET", "/api/storybook/efi/checks/dismissals");
    assert.equal(gd.status, 200);
    assert.equal(gd.body.damaged, true);
    assert.match(gd.body.error, /damaged/i);

    const pd = await call("POST", "/api/storybook/efi/checks/dismiss", owner, { id: fid, reason: "try overwrite" });
    assert.equal(pd.status, 409);
    assert.equal(pd.body.code, "damaged");
    assert.equal(fs.readFileSync(fp, "utf8"), "{broken");

    const rDam = await call("POST", "/api/storybook/efi/checks/reset-damaged", owner, {});
    assert.equal(rDam.status, 200);
    assert.equal(rDam.body.ok, true);
    assert.match(rDam.body.backupName, /^check-dismissals\.damaged-/);
    assert.doesNotMatch(rDam.body.backupName, /[\\/]/, "backupName must be basename only (no host paths)");
    assert.equal(fs.readFileSync(path.join(path.dirname(fp), rDam.body.backupName), "utf8"), "{broken");

    const gAfterReset = await call("GET", "/api/storybook/efi/checks/dismissals");
    assert.equal(gAfterReset.body.damaged, false);
    assert.deepEqual(gAfterReset.body.dismissals, []);
    const dAfterReset = await call("POST", "/api/storybook/efi/checks/dismiss", owner, { id: fid, reason: "works again" });
    assert.equal(dAfterReset.status, 200);
    assert.equal(dAfterReset.body.dismissals.length, 1);
  } finally {
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});
