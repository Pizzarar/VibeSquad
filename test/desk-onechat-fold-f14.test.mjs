import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

// F14 (docs/PLAN_DESK_ONECHAT_FOLD.md, idea-3240): BriefEditor's "Brief updated" ping still goes to the agent; with One Chat on screen it also
// shows as one muted receipt line in the One Chat timeline (flag vs.onechat.fold.f14, needs f0). Flag off / no One Chat = no note.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "onechat-fold-f14-"));
const entry = join(ROOT, "test", "onechat-fold-f14-entry.js");
const bundle = await rolldown({
  input: entry, platform: "node", shimMissingExports: true,
  plugins: [{
    name: "e",
    resolveId(s) { if (s === entry) return entry; if (s.endsWith(".css")) return "\0css"; },
    load(id) { if (id === "\0css") return ""; if (id === entry) return `export * from "../src/oneChatBriefNote.ts"; export * from "../src/oneChatReceipts.ts";`; },
  }],
});
await bundle.write({ file: join(dir, "f14.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "f14.mjs")));
rmSync(dir, { recursive: true, force: true });

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
const composer = { offsetParent: {} };
const panel = (chatId) => ({ querySelector: q => q.includes("textarea") ? composer : { dataset: { targetId: chatId } } });
let visible = null;
globalThis.document = { querySelector: () => visible };
const reset = (chat = "ov1") => { store.clear(); visible = chat ? panel(chat) : null; };

test("one note per ping, in the One Chat's own timeline", () => {
  reset();
  const before = M.getOneChatReceipts("ov1").length;
  assert.equal(M.noteBriefPing("Buddy", "+3 lines"), true);
  const got = M.getOneChatReceipts("ov1");
  assert.equal(got.length, before + 1);
  assert.equal(got.at(-1).text, "Brief updated · told Buddy: +3 lines");
  assert.equal(got.at(-1).tone, "ok");
  M.noteBriefPing("Buddy", "+1 line");
  assert.equal(M.getOneChatReceipts("ov1").length, before + 2, "a second ping is a second note");
});

test("fold off (f14 or f0) or no One Chat on screen = no note", () => {
  for (const off of ["vs.onechat.fold.f14", "vs.onechat.fold.f0"]) {
    reset(); store.set(off, "0");
    const n = M.getOneChatReceipts("ov1").length;
    assert.equal(M.noteBriefPing("Buddy", "x"), false, off);
    assert.equal(M.getOneChatReceipts("ov1").length, n);
  }
  reset(null);
  assert.equal(M.noteBriefPing("Buddy", "x"), false, "no panel");
});

test("receipt time shows ET like the bubbles (R15)", () => {
  const src = readFileSync(join(ROOT, "src", "Timeline.tsx"), "utf8");
  assert.match(src, /<time dateTime=\{receipt\.ts\}>\{etClock\(receipt\.ts\)\}<\/time>/);
});

test("the receipt reads in plain words; the agent still gets the raw summary", async () => {
  assert.equal(M.humanBriefSummary("header +3"), "3 lines added to header");
  assert.equal(M.humanBriefSummary("Goal +1 −2"), "1 line added, 2 lines removed in Goal");
  assert.equal(M.humanBriefSummary("Goal −2, new section Plan"), "2 lines removed in Goal; new section Plan");
  assert.equal(M.humanBriefSummary("no content changes"), "no content changes");
  reset();
  const sent = [];
  await M.sendBriefPing(async (id, t) => { sent.push([id, t]); }, { id: "buddy1", title: "Buddy" }, "docs/brainstorm/x.md", "header +3");
  assert.deepEqual(sent, [["buddy1", "Brief updated: header +3. Re-read docs/brainstorm/x.md."]]);
  assert.equal(M.getOneChatReceipts("ov1").at(-1).text, "Brief updated · told Buddy: 3 lines added to header");
});

test("two agents: the note lands in the on-screen One Chat and names the pinged agent", async () => {
  reset("ov1");
  await M.sendBriefPing(async () => {}, { id: "buddy2", title: "Buddy" }, "p.md", "Goal +1");
  assert.equal(M.getOneChatReceipts("ov1").at(-1).text, "Brief updated · told Buddy: 1 line added to Goal");
  assert.equal(M.getOneChatReceipts("buddy2").length, 0, "not keyed to the pinged agent");
});

test("a rejected send adds no receipt; the receipt itself is never sent", async () => {
  reset();
  const n = M.getOneChatReceipts("ov1").length;
  const sent = [];
  await assert.rejects(M.sendBriefPing(async (id, t) => { sent.push(t); throw new Error("down"); }, { id: "b", title: "Buddy" }, "p.md", "header +1"), /down/);
  assert.equal(M.getOneChatReceipts("ov1").length, n);
  assert.equal(sent.length, 1);
  await M.sendBriefPing(async (id, t) => { sent.push(t); }, { id: "b", title: "Buddy" }, "p.md", "header +1");
  assert.equal(sent.length, 2, "exactly one send per ping");
  assert.ok(sent.every(t => !t.includes("told Buddy")), "no receipt text ever goes to sendMessage");
  assert.equal(M.getOneChatReceipts("ov1").length, n + 1);
});
