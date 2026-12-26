import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

// F12 (docs/PLAN_DESK_ONECHAT_FOLD.md): the "I just thought of…" box folds into One Chat. `/idea <text>` is the F0 verb (Inbox);
// `/idea --new-team <name> <text>` pins a new team through the route the old box used (createPin, then spinUpPin).
// Fold OFF (vs.onechat.fold.f12 or f0 = "0") or no One Chat on screen = the old box.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const S = (globalThis.__f12 = { calls: [] });
const FAKES = {
  "./paseo": `export const spawnTeamAgent = async () => ({}); export const getPaseoState = () => ({ agents: new Map() });`,
  "./TeamActions": `export const buildName = () => ({ title: "", labels: {} });`,
  "./ui": "", "./demoFlag": `export const DEMO = false;`,
  "./pinActions": `export const getLastBrainstormProfile = () => "gemini-buddy";
    export const createPin = async (squad, name, idea, deps) => { globalThis.__f12.calls.push(["createPin", squad, name, idea, deps?.lastProfile]); if (globalThis.__f12.fail) throw new Error("A team needs a name"); return { lane: { name } }; };`,
  "./pinFocus": `export const spinUpPin = async (pin, profile) => { globalThis.__f12.calls.push(["spinUpPin", pin.lane.name, profile]); return "a1"; };`,
};
const dir = mkdtempSync(join(tmpdir(), "onechat-fold-f12-"));
const entry = join(ROOT, "test", "onechat-fold-f12-entry.js");
const bundle = await rolldown({
  input: entry, platform: "node", shimMissingExports: true,
  plugins: [{
    name: "fakes",
    resolveId(source) { if (source === entry) return entry; if (source in FAKES) return `\0fake:${source}`; if (source.endsWith(".css")) return "\0css"; },
    load(id) {
      if (id === "\0css") return "";
      if (id.startsWith("\0fake:")) return FAKES[id.slice(6)];
      if (id === entry) return `export * from "../src/oneChatVerbs.ts";`;
    },
  }],
});
await bundle.write({ file: join(dir, "f12.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "f12.mjs")));
rmSync(dir, { recursive: true, force: true });
globalThis.window ??= new EventTarget();

const ctx = (notes) => ({ teamId: "sq", laneId: "desk", cwd: "/w", note: (t, tone = "ok") => notes.push([tone, t]), replaceLead: () => {} });
const run = (line, notes) => M.runOneChatVerb(M.parseOneChatVerb(line), ctx(notes));

test("--new-team parses one word, a quoted name, or a name alone (the name is then the idea)", () => {
  assert.deepEqual(M.parseNewTeam("--new-team dark dark mode for inbox"), { name: "dark", idea: "dark mode for inbox" });
  assert.deepEqual(M.parseNewTeam('--new-team "Dark mode" make it so'), { name: "Dark mode", idea: "make it so" });
  assert.deepEqual(M.parseNewTeam("--new-team solo"), { name: "solo", idea: "solo" });
  assert.equal(M.parseNewTeam("--new-teams x"), null);
  assert.equal(M.parseNewTeam("dark mode --new-team x"), null, "the flag only counts first");
});

test("--new-team rejects a malformed name instead of mis-splitting it", () => {
  assert.throws(() => M.parseNewTeam('--new-team "" some idea'), /empty/);
  assert.throws(() => M.parseNewTeam('--new-team "   " some idea'), /empty/);
  assert.throws(() => M.parseNewTeam('--new-team "Dark mode some idea'), /quote/);
  assert.throws(() => M.parseNewTeam('--new-team "Da"rk" idea'), /quote/);
  assert.throws(() => M.parseNewTeam('--new-team Dark"mode idea'), /quote/);
  assert.throws(() => M.parseNewTeam('--new-team "Dark"mode idea'), /quote/);
});

test("--new-team --profile carries the Buddy profile; a bare or flag-looking value throws", () => {
  assert.deepEqual(M.parseNewTeam('--new-team --profile claude-buddy "Dark mode" idea'), { name: "Dark mode", idea: "idea", profile: "claude-buddy" });
  assert.deepEqual(M.parseNewTeam("--new-team --profile p1 solo"), { name: "solo", idea: "solo", profile: "p1" });
  assert.deepEqual(M.parseNewTeam('--new-team --profile "Claude Buddy" solo x'), { name: "solo", idea: "x", profile: "Claude Buddy" });
  assert.equal(M.newTeamVerbDraft("n", "Claude Buddy"), '/idea --new-team --profile "Claude Buddy" n ');
  assert.throws(() => M.parseNewTeam("--new-team --profile"), /profile/);
  assert.throws(() => M.parseNewTeam("--new-team --profile --x name"), /profile/);
  assert.equal(M.parseNewTeam("--new-team solo").profile, undefined);
});

test("the chat draft the button leaves", () => {
  assert.equal(M.newTeamVerbDraft("Dark mode", "claude-buddy"), '/idea --new-team --profile claude-buddy "Dark mode" ');
  assert.equal(M.newTeamVerbDraft('Say "hi"'), '/idea --new-team "Say hi" ', "quotes in the name cannot break the verb");
  assert.deepEqual(M.parseNewTeam(M.newTeamVerbDraft("Dark mode", "p1").replace("/idea ", "") + "go"), { name: "Dark mode", idea: "go", profile: "p1" });
  assert.equal(M.newTeamVerbDraft("Dark mode"), '/idea --new-team "Dark mode" ');
  assert.equal(M.newTeamVerbDraft(" dark "), "/idea --new-team dark ");
  assert.equal(M.newTeamVerbDraft(""), "/idea --new-team ");
  assert.equal(M.parseOneChatVerb(M.newTeamVerbDraft("x") + "y").verb, "idea");
});

test("/idea --new-team pins through createPin, starts the Buddy, leaves a receipt; no Inbox post", async () => {
  S.calls = []; S.fail = false;
  const posts = [];
  globalThis.fetch = async (u, i) => { posts.push([String(u), i?.body]); return { ok: true, status: 200, json: async () => ({}) }; };
  const notes = [];
  await run('/idea --new-team "Dark mode" tabs too', notes);
  assert.deepEqual(S.calls, [["createPin", "sq", "Dark mode", "tabs too", "gemini-buddy"], ["spinUpPin", "Dark mode", "gemini-buddy"]]);
  assert.deepEqual(notes, [["ok", "Pinned Dark mode: tabs too"]]);
  assert.deepEqual(posts, [], "the Inbox route is not touched");
});

test("/idea --new-team --profile uses that profile for the pin and the Buddy, not the last-used one", async () => {
  S.calls = []; S.fail = false;
  await run("/idea --new-team --profile claude-buddy solo tabs", []);
  assert.deepEqual(S.calls, [["createPin", "sq", "solo", "tabs", "claude-buddy"], ["spinUpPin", "solo", "claude-buddy"]]);
});

test("/idea --new-team with a malformed name rejects before pinning", async () => {
  S.calls = [];
  await assert.rejects(run('/idea --new-team "" x', []), /empty/);
  await assert.rejects(run('/idea --new-team "oops x', []), /quote/);
  assert.deepEqual(S.calls, []);
});

test("/idea --new-team failure paths: no name, createPin rejects (no receipt, no spin-up)", async () => {
  S.calls = []; S.fail = false;
  const notes = [];
  await assert.rejects(run("/idea --new-team", notes), /Usage|Name the team/);
  await assert.rejects(run("/idea --new-team   ", notes), /Usage|Name the team/);
  S.fail = true;
  await assert.rejects(run("/idea --new-team x y", notes), /needs a name/);
  assert.deepEqual(notes, []);
  assert.deepEqual(S.calls.map(c => c[0]), ["createPin"], "no spinUpPin after a failed pin");
});

// ── the modal ──
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

async function open({ openPage, baseUrl }, { flags = {}, drafts = {}, theme = "dark", shell = "v2", chat = false } = {}) {
  const { page, context } = await openPage({
    url: baseUrl + "/?demo=&team=vibesquad",
    defaultTimeout: 10_000,
    contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
    initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.vibeMigratedNormal", "1"); localStorage.setItem("vs.shell", ${JSON.stringify(shell)});
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": ${JSON.stringify(theme)}, "app.vibe": "fun" }));
      ${Object.entries(flags).map(([k, v]) => `localStorage.setItem("vs.onechat.fold.${k}", ${JSON.stringify(v)});`).join("\n")}
      ${Object.entries(drafts).map(([k, v]) => `localStorage.setItem("vs.draft:${k}", ${JSON.stringify(v)});`).join("\n")}`,
  });
  await page.addStyleTag({ content: ".sidebar-pins { display: block !important }" }); // the Psycho sidebar starts collapsed; its modal lives inside it
  if (chat) await page.evaluate(`(${FAKE_CHAT})()`);
  await page.locator('[aria-label="Spin up a new Brainstorm team"], [data-testid=pin-plus]').first().evaluate((b) => b.click());
  await page.getByTestId("pin-idea-box").waitFor();
  return { page, context, chat: page.locator("#shell-v2-overlord-chat"), old: page.getByTestId("pin-idea-text"), hint: page.getByTestId("pin-idea-in-onechat") };
}
const guard = (name, fn) => test(name, async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, fn);
});

// Psycho (where this box lives) does not mount the One Chat rail, so the fold is shown with a stand-in panel carrying the same hooks the live check reads.
const FAKE_CHAT = () => {
  const p = document.createElement("div");
  p.id = "shell-v2-overlord-chat";
  p.innerHTML = '<span data-target-id="nobody"></span><div class="composer"><textarea></textarea></div>';
  p.style.cssText = "position:fixed;right:0;top:80px;width:300px;height:200px;background:#222;z-index:1";
  document.body.append(p);
};
guard("fold ON: the idea box is a hint with the verb syntax; the button refuses a chat from another project", async (session) => {
  for (const theme of ["dark", "light"]) {
    const ui = await open(session, { theme, chat: true });
    await ui.hint.waitFor();
    assert.equal(await ui.old.count(), 0, "no idea textarea");
    assert.match(await ui.hint.innerText(), /--new-team/);
    assert.equal(await ui.page.getByTestId("pin-idea-submit").isDisabled(), true, "the hidden box cannot be submitted");
    if (shots) await ui.page.screenshot({ path: join(shots, `new-idea-fold-1440-${theme}.png`), animations: "disabled" });
    await ui.page.getByTestId("pin-idea-draft-in-chat").click();
    await ui.page.getByTestId("pin-idea-box").getByText(/not on screen for this project/).waitFor();
    assert.equal(await ui.chat.locator("textarea").inputValue(), "", "nothing drafted into another project's chat");
    await ui.context.close();
  }
});

guard("fold ON happy path: the button drafts the verb (with the selected profile) into that chat's draft key, focuses it and closes the box", async (session) => {
  const ui = await open(session, { chat: true });
  await ui.page.evaluate(() => {
    document.querySelector("#shell-v2-overlord-chat [data-target-id]").dataset.targetId = "demo-bs-vs";
  });
  await ui.page.getByTestId("pin-idea-box").getByRole("textbox").first().fill("Dark mode").catch(() => {});
  await ui.page.getByTestId("pin-idea-draft-in-chat").click();
  await ui.page.getByTestId("pin-idea-box").waitFor({ state: "detached" });
  const key = "vs.draft:demo-bs-vs:draft";
  await ui.page.waitForFunction((k) => (localStorage.getItem(k) || "").startsWith("/idea --new-team"), key, { timeout: 5000 });
  const draft = await ui.page.evaluate((k) => localStorage.getItem(k), key);
  assert.match(draft, /^\/idea --new-team --profile ("[^"]+"|\S+) "Dark mode" $/);
  await ui.page.waitForFunction(() => document.activeElement === document.querySelector("#shell-v2-overlord-chat textarea"), null, { timeout: 3000 });
  await ui.context.close();
});

guard("fold ON with existing draft: verb goes first so /idea still parses, and existing draft text is preserved", async (session) => {
  const key = "vs.draft:demo-bs-vs:draft";
  const ui = await open(session, { chat: true, drafts: { "demo-bs-vs:draft": "half a thought" } });
  await ui.page.evaluate(() => {
    document.querySelector("#shell-v2-overlord-chat [data-target-id]").dataset.targetId = "demo-bs-vs";
  });
  await ui.page.getByTestId("pin-idea-box").getByRole("textbox").first().fill("Dark mode").catch(() => {});
  await ui.page.getByTestId("pin-idea-draft-in-chat").click();
  await ui.page.getByTestId("pin-idea-box").waitFor({ state: "detached" });
  await ui.page.waitForFunction((k) => (localStorage.getItem(k) || "").startsWith("/idea --new-team"), key, { timeout: 5000 });
  const draft = await ui.page.evaluate((k) => localStorage.getItem(k), key);
  assert.match(draft, /^\/idea --new-team --profile ("[^"]+"|\S+) "Dark mode" half a thought$/);
  assert.equal(M.parseOneChatVerb(draft)?.verb, "idea");
  await ui.context.close();
});

guard("fold ON with existing draft and empty team name: refuses instead of eating draft's first word", async (session) => {
  const key = "vs.draft:demo-bs-vs:draft";
  const ui = await open(session, { chat: true, drafts: { "demo-bs-vs:draft": "half a thought" } });
  await ui.page.evaluate(() => {
    document.querySelector("#shell-v2-overlord-chat [data-target-id]").dataset.targetId = "demo-bs-vs";
  });
  await ui.page.getByTestId("pin-idea-draft-in-chat").click();
  await ui.page.getByTestId("pin-idea-box").getByText(/Enter a team name/).waitFor();
  assert.equal(await ui.page.evaluate((k) => localStorage.getItem(k), key), "half a thought");
  assert.equal(await ui.page.getByTestId("pin-idea-name").evaluate((el) => el === document.activeElement), true);
  // Quotes-only name is also treated as empty.
  await ui.page.getByTestId("pin-idea-name").fill('""');
  await ui.page.getByTestId("pin-idea-draft-in-chat").click();
  await ui.page.getByTestId("pin-idea-box").getByText(/Enter a team name/).waitFor();
  assert.equal(await ui.page.evaluate((k) => localStorage.getItem(k), key), "half a thought");
  await ui.context.close();
});

guard("fold OFF (f12 or f0) and classic shell (no One Chat): the old box is back", async (session) => {
  for (const o of [{ flags: { f12: "0" } }, { flags: { f0: "0" } }, { shell: "classic" }]) {
    const ui = await open(session, o);
    await ui.old.waitFor();
    assert.equal(await ui.hint.count(), 0);
    assert.equal(await ui.page.getByTestId("pin-idea-draft-in-chat").count(), 0);
    await ui.context.close();
  }
});
