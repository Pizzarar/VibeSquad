import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { seedConferenceDraft } from "../src/conferenceDraftSeed.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

// idea-3166 FC2a: the Pitch composer is its own component. Draft text (drafts.ts, per room) and attached images
// (owned by the parent) survive the composer unmounting, rooms never share them, and it is styled with no .conference ancestor.
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skipBrowser = browserSkipReason({ pw, exe }) || false;
const src = readFileSync(new URL("../src/ConferenceRoom.tsx", import.meta.url), "utf8");

test("Stop and Mark interrupted sit in the Relay Chat header, not the pitch form", () => {
  const head = src.match(/<div className="conf-relay-head">[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? "";
  assert.match(head, /<h2>Relay Chat<\/h2>/);
  // Stop shows for every running round except one a restart orphaned (relayActive exactly false), which gets Mark interrupted instead.
  assert.match(head, /\{running && room\.relayActive !== false && <button[^>]*data-testid="conf-stop"[\s\S]*?>Stop<\/button>\}/);
  assert.match(head, /\{running && latest && room\.relayActive === false && <button[\s\S]*?Mark interrupted<\/button>\}/);
  const composer = src.slice(src.indexOf("export function ConferencePitchComposer"), src.indexOf("function RoomWorkspace"));
  assert.doesNotMatch(composer, />Stop<|Mark interrupted/);
  assert.match(composer, />Pitch to Conference<\/button>/);
});

test("draft seeding: local text wins; handoff appends; intentional empty is not refilled", () => {
  // (a) handoff must not clobber non-empty local text: appended after a blank line.
  assert.equal(seedConferenceDraft({ local: "my edits", touched: true, server: "old", handoff: "handed" }), "my edits\n\nhanded");
  assert.equal(seedConferenceDraft({ local: "", touched: false, server: "old", handoff: "handed" }), "handed");
  // (b) owner emptied the draft (touched, ""): the stale server draftPitch must not come back.
  assert.equal(seedConferenceDraft({ local: "", touched: true, server: "old" }), null);
  // never drafted locally: the server draft seeds; a non-empty local draft is never replaced.
  assert.equal(seedConferenceDraft({ local: "", touched: false, server: "old" }), "old");
  assert.equal(seedConferenceDraft({ local: "mine", touched: true, server: "old" }), null);
  assert.equal(seedConferenceDraft({ local: "", touched: false, server: "" }), null);
  assert.match(src, /markDraftTouched\(conferenceDraftKey\(roomId\)\)/);
});

test("composer styles stand on .conf-composer, not the bare .conference scope", () => {
  const css = readFileSync(new URL("../src/ConferenceRoom.css", import.meta.url), "utf8");
  assert.match(css, /^\.conference, \.conf-composer \{/m);
  assert.doesNotMatch(css, /\.conference \.conf-pitch-form/);
});

test("composer keeps text and images across unmount, never shares them between rooms, and renders styled outside .conference", { timeout: 60_000 + BROWSER_SLOT_WAIT_MS, skip: skipBrowser }, async (t) => {
  const entry = fileURLToPath(new URL("./conf-composer-fc2a-harness.jsx", import.meta.url));
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "conf-composer-fixture",
      resolveId(source) { if (source === entry) return entry; },
      load(id) {
        if (id.endsWith(".css")) return { code: "export {};", moduleType: "js" }; // rolldown does not bundle CSS; the real file is injected below
        if (id !== entry) return;
        return `
          import { useState } from "react";
          import { createRoot } from "react-dom/client";
          import { ConferencePitchComposer } from "../src/ConferenceRoom.tsx";
          const lineup = [{ provider: "claude", model: "opus", label: "Opus", family: "claude" }];
          const images = { a: [{ id: "img-a", name: "a.png", mime: "image/png" }], b: [] };
          function Harness() {
            const [room, setRoom] = useState("a");
            const [shown, setShown] = useState(true);
            const [pending, setPending] = useState(images);
            const sent = [];
            return (
              <div>
                <button data-testid="toggle" onClick={() => setShown(!shown)}>toggle</button>
                <button data-testid="room-a" onClick={() => setRoom("a")}>a</button>
                <button data-testid="room-b" onClick={() => setRoom("b")}>b</button>
                {shown && <ConferencePitchComposer key={room} roomId={room} lineup={lineup} seats={[]} pending={pending[room]}
                  locked={false} imgBusy={false} imageError="" pitchError="" imageBlock={() => ""} onImageError={() => {}}
                  onSaveDraft={() => {}} onPitch={t => { window.__sent = t; }}
                  onAddImages={files => setPending(p => ({ ...p, [room]: [...p[room], { id: "n" + p[room].length, name: files[0].name, mime: "image/png" }] }))}
                  onRemoveImage={() => {}} />}
              </div>
            );
          }
          createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    const js = output.find(o => o.type === "chunk").code;
    const css = readFileSync(new URL("../src/ConferenceRoom.css", import.meta.url), "utf8");
    await withBrowserSession({ chromium: pw.chromium, exe, signal: t.signal, workTimeoutMs: 60_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      // A real origin: about:blank denies localStorage, which drafts.ts and profiles read.
      await page.route("http://fc2a.test/", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body></body></html>" }));
      await page.goto("http://fc2a.test/");
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: js });
      const box = page.getByRole("textbox", { name: "Pitch", exact: true });
      const thumbs = page.getByTestId("conf-pending-image");

      // Styled with no .conference ancestor.
      const form = page.getByTestId("conf-pitch-form");
      assert.equal(await page.locator(".conference").count(), 0);
      assert.equal(await form.evaluate(el => getComputedStyle(el).display), "grid");
      assert.notEqual(await box.evaluate(el => getComputedStyle(el).borderTopWidth), "0px");
      const send = page.getByRole("button", { name: "Pitch to Conference", exact: true });
      assert.ok(await send.isDisabled());
      assert.notEqual(await send.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");

      // Phone width, still no .conference ancestor: remove target is 44x44 and the textarea resizes vertically only.
      await page.setViewportSize({ width: 360, height: 700 });
      const x = page.getByRole("button", { name: "Remove a.png" });
      const xb = await x.boundingBox();
      assert.ok(xb.width >= 44 && xb.height >= 44, `remove target ${xb.width}x${xb.height}`);
      assert.equal(await box.evaluate(el => getComputedStyle(el).resize), "vertical");

      // Room a: text + an added image, then unmount and remount.
      await box.fill("room a words");
      await page.getByTestId("conf-image-input").setInputFiles({ name: "b.png", mimeType: "image/png", buffer: Buffer.from([1, 2, 3]) });
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="conf-pending-image"]').length === 2);
      await page.getByTestId("toggle").click();
      assert.equal(await page.getByTestId("conf-pitch-form").count(), 0);
      await page.getByTestId("toggle").click();
      assert.equal(await box.inputValue(), "room a words");
      assert.equal(await thumbs.count(), 2);

      // Room b shares neither.
      await page.getByTestId("room-b").click();
      assert.equal(await box.inputValue(), "");
      assert.equal(await thumbs.count(), 0);
      await box.fill("room b words");
      await page.getByTestId("room-a").click();
      assert.equal(await box.inputValue(), "room a words");
      assert.equal(await thumbs.count(), 2);
      await page.getByTestId("room-b").click();
      assert.equal(await box.inputValue(), "room b words");

      // Send hands the text to the parent.
      await send.click();
      assert.equal(await page.evaluate(() => window.__sent), "room b words");
    });
  } finally {
    await bundle.close();
  }
});

test("pitch success clears the touched marker so a later server draft seeds; failure keeps text and marker", async () => {
  const { clearDraft, clearDraftTouched, getDraft, isDraftTouched, markDraftTouched, setDraft } = await import("../src/drafts.ts");
  const key = "conf-marker-test-room";
  // success path: type (touched), send (clearDraft + clearDraftTouched), then another browser saves a draft.
  markDraftTouched(key); setDraft(key, "pitch text");
  clearDraft(key); clearDraftTouched(key);
  assert.equal(getDraft(key), "");
  assert.equal(isDraftTouched(key), false);
  assert.equal(seedConferenceDraft({ local: getDraft(key), touched: isDraftTouched(key), server: "from other browser" }), "from other browser");
  // failure path: the marker is never cleared and the text is restored.
  const bad = "conf-marker-test-room-fail";
  markDraftTouched(bad); setDraft(bad, "keep me");
  clearDraft(bad); setDraft(bad, "keep me"); // pitch() restores the draft in its catch
  assert.equal(getDraft(bad), "keep me");
  assert.equal(isDraftTouched(bad), true);
  // wiring: only the success branch clears the marker, after conference.pitch resolves and before the catch.
  const body = src.slice(src.indexOf("async function pitch("), src.indexOf("function resyncRoom") );
  const ok = body.indexOf("await conference.pitch"), clr = body.indexOf("clearDraftTouched(draftKey, editGen)"), cat = body.indexOf("} catch");
  assert.ok(ok > 0 && clr > ok && clr < cat, "clearDraftTouched sits in the success branch");
  assert.equal(body.match(/clearDraftTouched/g).length, 1);
});

test("edits during a pending pitch (even emptying) keep the marker when the pitch succeeds", async () => {
  const { clearDraft, clearDraftTouched, draftEditGen, getDraft, isDraftTouched, markDraftTouched, setDraft } = await import("../src/drafts.ts");
  const key = "conf-gen-test-room";
  markDraftTouched(key); setDraft(key, "first pitch");
  let resolve; const inflight = new Promise(r => { resolve = r; });
  const editGen = draftEditGen(key); // pitch() captures at submit
  clearDraft(key);
  const run = inflight.then(() => clearDraftTouched(key, editGen));
  // remounted composer: owner types, then deliberately empties the draft while the pitch is in flight
  markDraftTouched(key); setDraft(key, "typed");
  markDraftTouched(key); setDraft(key, "");
  resolve(); await run;
  assert.equal(isDraftTouched(key), true);
  assert.equal(seedConferenceDraft({ local: getDraft(key), touched: isDraftTouched(key), server: "draft from another browser" }), null);
  // uninterrupted send still clears
  const calm = "conf-gen-test-room-calm";
  markDraftTouched(calm); setDraft(calm, "x");
  const g = draftEditGen(calm); clearDraft(calm); clearDraftTouched(calm, g);
  assert.equal(isDraftTouched(calm), false);
  assert.equal(seedConferenceDraft({ local: getDraft(calm), touched: isDraftTouched(calm), server: "later" }), "later");
});
