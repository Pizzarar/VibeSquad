import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browserSkipReason, cleanupShotsDir, findBrowser, resolvePlaywright, shotsDir, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

// One Chat folds F2 + F3 (idea-3240): a permission question's answer and a deny note are typed in One Chat, behind a chip that the
// card arms on a click. Allow and Deny stay one click. No runner raises permissions today, so the response is read at the
// respondToPermission seam: same request id and payload as the old boxes.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const AGENT = "demo-aud";
const TOOL = { id: "p1", name: "Bash", title: "Bash: rg --stats", description: "Count tokens per handoff", input: { command: "rg --stats" } };
const QUESTION = { id: "q1", kind: "question", name: "AskUser", title: "Which port should the preview use?", input: { hint: "dev" } };
const ANSWER = text => ({ behavior: "allow", updatedInput: { hint: "dev", answer: text, answers: {} } });

test("permission answer and deny note: chips in One Chat; old boxes without the fold", { timeout: 240_000 + BROWSER_SLOT_WAIT_MS }, async t => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  const { build, preview } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const outDir = mkdtempSync(join(tmpdir(), "onechat-fold-f2-dist-"));
  const shots = shotsDir("desk-oc-f2f3");
  mkdirSync(shots, { recursive: true });
  t.after(() => { rmSync(outDir, { recursive: true, force: true }); cleanupShotsDir(shots); });
  const patched = new Set();
  const swap = (code, from, to) => { assert.ok(code.includes(from), `seam: ${from}`); patched.add(from); return code.replace(from, () => to); };
  await build({
    configFile: false, root: ROOT, base: "./", logLevel: "error",
    plugins: [{
      name: "f2-seams", enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/PermissionCard.tsx")) return swap(code, "  if (DEMO) return Promise.resolve();", `  const g = globalThis as any;
          (g.__responses ??= []).push([agentId, requestId, response]);
          return (async () => {
            if (g.__hold) await new Promise(r => { g.__release = r; });
            if (g.__fails) throw new Error("runner is down");
          })();`);
        if (id.endsWith("/src/panes.ts")) return `${code}\n(globalThis as any).__openAgent = openAgent;\n`;
        if (id.endsWith("/src/paseo.ts")) {
          return `${swap(code, "export async function sendMessage(", `export async function sendMessage(...a: any[]) {
            ((globalThis as any).__sent ??= []).push([a[0], a[1]]);
            return (realSendMessage as any)(...a);
          }
          async function realSendMessage(`)}
          (globalThis as any).__setPerms = (id: string, pendingPermissions: any) => upsertLocalAgent({ ...state.agents.get(id)!, pendingPermissions });`;
        }
      },
    }, react()],
    build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false },
  });
  assert.equal(patched.size, 2);
  const serve = async () => {
    const p = await preview({ configFile: false, root: ROOT, logLevel: "error", build: { outDir }, preview: { port: 0, host: "127.0.0.1" } });
    return { server: p.httpServer, baseUrl: `http://127.0.0.1:${p.httpServer.address().port}` };
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 240_000, chromium: pw.chromium, exe, ensure: null, serve }, async ({ openPage, baseUrl }) => {
    const wide = { width: 1920, height: 1080 }, narrow = { width: 1000, height: 900 };
    const open = async ({ shell = "v2", theme = "dark", flags = {}, viewport = wide, perm = TOOL } = {}) => {
      const { page, context } = await openPage({
        url: `${baseUrl}/?demo=1&view=home`,
        defaultTimeout: 10_000,
        contextOptions: { viewport, colorScheme: theme },
        routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "${shell}"); localStorage.setItem("vs.context-panel.open", "0");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));
          for (const [k, v] of Object.entries(${JSON.stringify(flags)})) localStorage.setItem("vs.onechat.fold." + k, v);`,
      });
      const chat = page.locator("#shell-v2-overlord-chat");
      const card = page.locator(".perm-card:visible").first();
      const ui = {
        page, context, chat, card, area: chat.locator(".composer textarea").first(), armed: chat.getByTestId("one-chat-armed"),
        error: chat.getByTestId("send-error"), allow: card.getByTestId("perm-allow-btn"), deny: card.getByTestId("perm-deny-btn"),
        denyNote: card.getByTestId("perm-deny-note-chat"), noteBox: card.getByTestId("perm-deny-msg-input"),
        answer: card.getByTestId("perm-answer-chat"), answerBox: card.locator(".perm-text-input"), hint: card.getByTestId("perm-armed-hint"),
        responses: () => page.evaluate(() => globalThis.__responses ?? []),
        count: n => page.waitForFunction(n => (globalThis.__responses ?? []).length === n, n),
        set: vars => page.evaluate(vars => Object.assign(globalThis, vars), vars),
        perms: list => page.evaluate(([id, list]) => globalThis.__setPerms(id, list), [AGENT, list]),
        focused: () => page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer textarea")),
        shoot: name => page.screenshot({ path: join(shots, `${name}-${theme}.png`), animations: "disabled" }),
      };
      await page.waitForFunction(() => globalThis.__setPerms && globalThis.__openAgent);
      if (shell === "v2") await chat.waitFor({ state: "attached" });
      await ui.perms([perm]);
      await page.evaluate(id => globalThis.__openAgent(id), AGENT);
      await card.waitFor();
      return ui;
    };

    // ── F3: deny ──
    let ui = await open();
    await ui.denyNote.waitFor();
    assert.equal(await ui.noteBox.count(), 0, "no second input");
    assert.equal(await ui.armed.count(), 0, "a request never takes over One Chat by itself");

    // Plain Deny and Allow: one click, no note, nothing armed.
    await ui.deny.click();
    await ui.count(1);
    await ui.allow.click();
    await ui.count(2);
    assert.deepEqual(await ui.responses(), [[AGENT, "p1", { behavior: "deny" }], [AGENT, "p1", { behavior: "allow" }]]);
    await ui.set({ __responses: [] });

    // Esc and ✕ take the chip off and give One Chat and the card back; nothing is answered.
    const placeholder = await ui.area.getAttribute("placeholder");
    for (const cancel of [() => ui.area.press("Escape"), () => ui.armed.getByRole("button").click()]) {
      await ui.denyNote.click();
      await ui.armed.waitFor();
      assert.match(await ui.armed.innerText(), /^Denying: Bash: rg --stats/);
      await ui.focused();
      await ui.hint.waitFor();
      assert.match(await ui.hint.innerText(), /Esc in that box cancels/);
      assert.equal(await ui.armed.getAttribute("data-tone"), "blocking");
      assert.equal(await ui.denyNote.getAttribute("aria-pressed"), "true");
      await cancel();
      await ui.armed.waitFor({ state: "detached" });
      await ui.hint.waitFor({ state: "detached" });
      assert.equal(await ui.denyNote.getAttribute("aria-pressed"), "false");
      assert.equal(await ui.area.getAttribute("placeholder"), placeholder);
    }
    assert.deepEqual(await ui.responses(), []);

    // A failed note keeps the text and the chip; the retry goes out once, trimmed, and an empty Enter sends nothing.
    await ui.denyNote.click();
    await ui.focused();
    await ui.area.press("Enter");
    await ui.area.fill("  use the index instead ");
    await ui.set({ __fails: true });
    await ui.area.press("Enter");
    await ui.error.waitFor();
    assert.match(await ui.error.innerText(), /runner is down/);
    await ui.armed.waitFor();
    assert.equal(await ui.area.inputValue(), "  use the index instead ");
    await ui.hint.waitFor();
    await ui.set({ __fails: false, __hold: true, __responses: [] });
    await ui.area.press("Enter");
    await ui.area.press("Enter");
    await ui.page.waitForFunction(() => globalThis.__release);
    assert.equal(await ui.deny.isDisabled(), true, "no second answer while the note is on its way");
    await ui.page.evaluate(() => { globalThis.__hold = false; globalThis.__release(); });
    await ui.armed.waitFor({ state: "detached" });
    await ui.chat.locator("[data-testid^=one-chat-receipt]:visible").last().waitFor();
    assert.match(await ui.chat.locator("[data-testid^=one-chat-receipt]:visible").last().innerText(), /Denying: Bash: rg --stats · sent: use the index instead$/);
    assert.deepEqual(await ui.responses(), [[AGENT, "p1", { behavior: "deny", message: "use the index instead" }]]);
    assert.equal(await ui.area.inputValue(), "");
    await ui.set({ __responses: [] });

    // A button answers while the chip is armed: the chip goes. So it does when the request is gone or replaced.
    await ui.denyNote.click();
    await ui.armed.waitFor();
    await ui.allow.click();
    await ui.armed.waitFor({ state: "detached" });
    assert.deepEqual(await ui.responses(), [[AGENT, "p1", { behavior: "allow" }]]);
    await ui.denyNote.click();
    await ui.armed.waitFor();
    await ui.perms([{ ...TOOL, id: "p2", title: "Bash: rm -rf dist" }]);
    await ui.armed.waitFor({ state: "detached" });
    await ui.denyNote.click();
    await ui.armed.waitFor();
    assert.match(await ui.armed.innerText(), /^Denying: Bash: rm -rf dist/);

    // Two requests at once: arming one replaces the other's chip, and only the armed card says so. The other card going away leaves it.
    await ui.perms([TOOL, { ...TOOL, id: "p2", title: "Bash: rm -rf dist" }]);
    const notes = ui.page.locator(".perm-card:visible").getByTestId("perm-deny-note-chat");
    await notes.nth(1).waitFor();
    await notes.nth(0).click();
    await ui.page.waitForFunction(() => /rg --stats/.test(document.querySelector("[data-testid=one-chat-armed]")?.textContent ?? ""));
    await notes.nth(1).click();
    await ui.page.waitForFunction(() => /rm -rf/.test(document.querySelector("[data-testid=one-chat-armed]")?.textContent ?? ""));
    assert.equal(await ui.page.getByTestId("perm-armed-hint").count(), 1);
    await ui.perms([{ ...TOOL, id: "p2", title: "Bash: rm -rf dist" }]);
    await ui.page.waitForFunction(() => document.querySelectorAll("[data-testid=perm-deny-note-chat]").length === 1);
    assert.equal(await ui.armed.count(), 1, "another card's cleanup leaves this chip");
    await ui.perms([]);
    await ui.armed.waitFor({ state: "detached" });

    // Minimized, One Chat still shows its composer: the chip stays and the note goes out.
    await ui.perms([TOOL]);
    await ui.set({ __responses: [] });
    await ui.denyNote.click();
    await ui.armed.waitFor();
    await ui.chat.getByRole("button", { name: "Minimize chat" }).click();
    await ui.chat.locator("[data-minimized]").waitFor();
    await ui.page.waitForTimeout(900);
    assert.equal(await ui.armed.isVisible(), true);
    await ui.area.fill("while minimized");
    await ui.area.press("Enter");
    await ui.count(1);
    assert.deepEqual(await ui.responses(), [[AGENT, "p1", { behavior: "deny", message: "while minimized" }]]);
    await ui.chat.getByRole("button", { name: "Expand chat" }).click();

    // One Chat goes away while armed: the box is back and the chip does not outlive it. What is typed in the box stays visible when
    // One Chat returns, so Deny never sends a hidden note.
    await ui.set({ __responses: [] });
    await ui.denyNote.click();
    await ui.armed.waitFor();
    await ui.page.setViewportSize(narrow);
    await ui.noteBox.waitFor();
    await ui.page.setViewportSize(wide);
    await ui.denyNote.waitFor();
    assert.equal(await ui.armed.count(), 0, "the chip did not outlive the chat");
    await ui.page.setViewportSize(narrow);
    await ui.noteBox.fill("typed here");
    await ui.page.setViewportSize(wide);
    await ui.area.waitFor();
    await ui.page.waitForTimeout(900);
    assert.equal(await ui.noteBox.inputValue(), "typed here");
    assert.equal(await ui.denyNote.count(), 0);
    await ui.deny.click();
    await ui.count(1);
    assert.deepEqual(await ui.responses(), [[AGENT, "p1", { behavior: "deny", message: "typed here" }]]);

    // ── F2: answer ──
    await ui.set({ __responses: [] });
    await ui.perms([QUESTION]);
    await ui.answer.waitFor();
    assert.equal(await ui.answerBox.count(), 0, "no second input");
    assert.match(await ui.card.innerText(), /Which port should the preview use\?/);
    assert.equal(await ui.armed.count(), 0);
    await ui.answer.click();
    await ui.armed.waitFor();
    assert.match(await ui.armed.innerText(), /^Answering: Which port should the preview use\?/);
    assert.equal(await ui.armed.getAttribute("data-tone"), "blocking");
    await ui.focused();
    await ui.area.press("Escape");
    await ui.armed.waitFor({ state: "detached" });
    await ui.answer.click();
    await ui.focused();
    await ui.area.fill(" 4173 ");
    await ui.area.press("Enter");
    await ui.count(1);
    assert.deepEqual(await ui.responses(), [[AGENT, "q1", ANSWER("4173")]]);
    await ui.armed.waitFor({ state: "detached" });

    // The question can still be denied in the menu, without a note.
    await ui.card.getByTestId("perm-question-more-btn").click();
    await ui.card.getByTestId("perm-question-deny-menu-item").click();
    await ui.count(2);
    assert.deepEqual((await ui.responses())[1], [AGENT, "q1", { behavior: "deny" }]);
    assert.deepEqual(await ui.page.evaluate(() => globalThis.__sent ?? []), [], "nothing went to the chat's own agent");
    await ui.context.close();

    // ── the old boxes: each flag alone, F0 off, a shell without One Chat, and One Chat in a closed drawer ──
    for (const opts of [{ flags: { f3: "0" } }, { flags: { f0: "off" } }, { shell: "classic" }, { viewport: narrow }]) {
      const why = JSON.stringify(opts);
      const old = await open(opts);
      await old.noteBox.waitFor();
      assert.equal(await old.denyNote.count(), 0, why);
      await old.deny.click();
      await old.count(1);
      await old.noteBox.fill(" old way ");
      await old.noteBox.press("Enter");
      await old.count(2);
      assert.deepEqual(await old.responses(), [[AGENT, "p1", { behavior: "deny" }], [AGENT, "p1", { behavior: "deny", message: "old way" }]], why);
      await old.perms([QUESTION]);
      if (opts.flags?.f3) await old.answer.waitFor(); // F2 has its own switch
      else {
        await old.answerBox.fill(" 4173 ");
        await old.answerBox.press("Enter");
        await old.count(3);
        assert.deepEqual((await old.responses())[2], [AGENT, "q1", ANSWER("4173")], why);
      }
      assert.equal(await old.armed.count(), 0, why);
      await old.context.close();
    }
    ui = await open({ flags: { f2: "0" }, perm: QUESTION });
    await ui.answerBox.fill("4173");
    await ui.card.getByTestId("perm-question-submit-btn").click();
    await ui.count(1);
    assert.deepEqual(await ui.responses(), [[AGENT, "q1", ANSWER("4173")]]);
    await ui.perms([TOOL]);
    await ui.denyNote.waitFor();
    await ui.context.close();

    // ── the card's actions and a long chip stay inside their column, at 1920 and in the narrowest cockpit (a phone has no One Chat) ──
    const LONG = { ...TOOL, title: `Bash: ${"rg --stats --hidden ".repeat(12)}` };
    for (const viewport of [wide, { width: 800, height: 900 }]) {
      ui = await open({ viewport, perm: LONG });
      if (viewport === wide) await ui.denyNote.click();
      else {
        await ui.noteBox.waitFor(); // One Chat is not in view beside a lane chat here
        assert.equal(await ui.denyNote.count(), 0);
      }
      for (const box of [ui.card.locator(".perm-actions"), ...viewport === wide ? [ui.armed] : []]) {
        const [scroll, client, right, page] = await box.evaluate(el => [el.scrollWidth, el.clientWidth, el.getBoundingClientRect().right, innerWidth]);
        assert.ok(scroll <= client && right <= page, `${viewport.width}px: ${scroll} in ${client}, right ${right}`);
      }
      await ui.context.close();
    }

    // ── 1440: One Chat is a drawer beside a lane; opened, it takes the reply ──
    for (const theme of ["dark", "light"]) {
      ui = await open({ theme, viewport: narrow });
      await ui.noteBox.waitFor();
      await ui.shoot("drawer-closed-1440");
      await ui.page.locator('.shell-v2-right-toggle[aria-expanded="false"]').click();
      await ui.area.scrollIntoViewIfNeeded();
      await ui.denyNote.click();
      await ui.focused();
      await ui.area.fill("Use the index instead");
      await ui.shoot("deny-chip-1440");
      await ui.area.press("Enter");
      await ui.count(1);
      assert.deepEqual((await ui.responses())[0][2], { behavior: "deny", message: "Use the index instead" });
      await ui.perms([QUESTION]);
      await ui.answer.click();
      await ui.focused();
      await ui.area.fill("4173");
      await ui.shoot("answer-chip-1440");
      const amber = await ui.armed.evaluate(el => getComputedStyle(el).borderTopColor);
      await ui.context.close();

      // A chip the owner started (F7 riff) is not "needs you": neutral, never the amber above.
      ui = await open({ theme });
      await ui.page.route("**/__vibesquad/mock-artifacts/**", route => {
        const v = { version: 1, title: "Landing page", createdAt: "2026-12-22T09:00:00Z" };
        const html = "<body style='font:16px sans-serif;background:#fff;color:#222'><h1>Landing page</h1><p>Hero, three cards, footer.</p></body>";
        return route.fulfill({ json: new URL(route.request().url()).pathname.endsWith("/versions") ? { ok: true, versions: [v] } : { ok: true, ...v, html } });
      });
      await ui.page.evaluate(() => globalThis.__openAgent("wireframe:mock:mock_landing"));
      await ui.page.getByTestId("mock-riff-arm").click();
      await ui.armed.waitFor();
      assert.match(await ui.armed.innerText(), /^Riffing: Landing page/);
      assert.equal(await ui.armed.getAttribute("data-tone"), "neutral");
      assert.notEqual(await ui.armed.evaluate(el => getComputedStyle(el).borderTopColor), amber);
      await ui.focused();
      await ui.area.fill("Make the hero shorter");
      await ui.shoot("riff-chip-1920");
      await ui.context.close();
    }
  });
});
