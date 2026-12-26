// B2: Storybook game-data check dismissals store, API routes, owner-only guards,
// damaged-file safety, stable ID parity, and send-to-lane inbox integration.
// Uses invented fixture names only and temp dir under ~/.cache/vs-test-tmp/content-dismiss.
import { after, test } from "node:test";
import assert from "node:assert/strict";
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
  checkDismissalsPath,
  findingDismissId: serverDismissId,
  readCheckDismissals,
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

test("server and client findingDismissId match; stable on line shifts, changes when facts change", () => {
  // Explicit id from #17/#20/#21/#22 is preserved verbatim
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

  // Findings without explicit id: shifting line numbers stays identical, changing facts changes id
  const f1 = {
    check: "#3",
    severity: "warn",
    entityRef: { kind: "item", id: "lantern" },
    msg: "doc says 10, data says 12 (data/items.json:42)",
    source: { path: "docs/guide.md", line: 18 },
  };
  const f1LineShifted = {
    ...f1,
    msg: "doc says 10, data says 12 (data/items.json:99)",
    source: { path: "docs/guide.md", line: 54 },
  };
  const f1ChangedFact = {
    ...f1,
    msg: "doc says 10, data says 15 (data/items.json:42)",
  };
  const f1OtherEntity = {
    ...f1,
    entityRef: { kind: "item", id: "compass" },
  };

  assert.equal(serverDismissId(f1), clientDismissId(f1));
  assert.equal(serverDismissId(f1), serverDismissId(f1LineShifted));
  assert.notEqual(serverDismissId(f1), serverDismissId(f1ChangedFact));
  assert.notEqual(serverDismissId(f1), serverDismissId(f1OtherEntity));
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
  ];
  fs.writeFileSync(path.join(rootDir, "teams.json"), JSON.stringify({ teams }), "utf8");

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

    // send-to-lane reuses addStorybookInboxCard, rejects removed lane & unknown finding, dedupes repeats
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "retired" })).status, 400);
    assert.equal((await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: "check:#99:missing", laneId: "economy" })).status, 404);

    const s1 = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "economy" });
    assert.equal(s1.status, 200);
    assert.equal(s1.body.ok, true);
    assert.equal(s1.body.reused, false);

    const s2 = await call("POST", "/api/storybook/efi/checks/send-to-lane", owner, { id: fid, laneId: "economy" });
    assert.equal(s2.status, 200);
    assert.equal(s2.body.reused, true);

    const cards = listInboxCards(rootDir).filter((c) => c.source === "storybook");
    assert.equal(cards.length, 1);
    assert.equal(cards[0].laneId, "economy");
    assert.equal(cards[0].storybook?.finding?.id, fid);
    assert.equal(cards[0].storybook?.finding?.rule, "#20");

    // Damaged file via HTTP: GET surfaces damaged=true, POST refuses 409 without overwriting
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
  } finally {
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  }
});
