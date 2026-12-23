import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

// One Chat fold F4 (idea-3240): a context question's free text is typed in One Chat, behind the "Context question" chip.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

test("context answer: chip in One Chat, countdown in the form, old box without the fold", { timeout: 180_000 + BROWSER_SLOT_WAIT_MS, skip }, async t => {
  const { build, preview } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const outDir = mkdtempSync(join(tmpdir(), "onechat-fold-f4-dist-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  let spied = false;
  await build({
    configFile: false, root: ROOT, base: "./", logLevel: "error",
    plugins: [{
      name: "f4-spies", enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/chatContext.ts")) return `${code}\nglobalThis.__openContextAnswer = openContextAnswer;\n`;
        if (!id.endsWith("/src/paseo.ts")) return;
        const out = code.replace("export async function sendMessage(", `export async function sendMessage(...a: any[]) {
          (globalThis.__sent ??= []).push([a[0], a[1]]);
          return (realSendMessage as any)(...a);
        }
        async function realSendMessage(`);
        spied = out !== code;
        return out;
      },
    }, react()],
    build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false },
  });
  assert.ok(spied, "send spy installed");
  const serve = async () => {
    const p = await preview({ configFile: false, root: ROOT, logLevel: "error", build: { outDir }, preview: { port: 0, host: "127.0.0.1" } });
    return { server: p.httpServer, baseUrl: `http://127.0.0.1:${p.httpServer.address().port}` };
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, ensure: null, serve }, async ({ openPage, baseUrl }) => {
    const routeHandlers = [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]];
    const wide = { width: 1920, height: 1080 }, narrow = { width: 1000, height: 900 };
    // In a lane One Chat docks beside the chat from 1091px; narrower it is a closed bottom drawer. The context panel is closed: open (its
    // default from 1600px) it covers the lane chat and the form in it, fold or not.
    const open = async (shell, extra = "", viewport = wide) => (await openPage({
      url: `${baseUrl}/?demo=1&view=home`, routeHandlers,
      contextOptions: { viewport, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "${shell}"); localStorage.setItem("vs.context-panel.open", "0"); ${extra}`,
    })).page;
    const agentId = "demo-lead-ui-bois";
    const QUESTION = "Which header should ship first, the slim one or the tall one?";
    const ask = (page, undoMs) => page.evaluate(([agentId, question, undoMs]) => globalThis.__openContextAnswer({
      agentId, question, undoMs,
      send: async text => {
        (globalThis.__answers ??= []).push(text);
        if (globalThis.__hold) await new Promise(r => { globalThis.__release = r; });
        if (globalThis.__fails) throw new Error("inbox is down");
      },
    }), [agentId, QUESTION, undoMs]);
    const answers = page => page.evaluate(() => globalThis.__answers ?? []);
    const formOf = page => page.locator(".vs-context-answer:visible").first();

    // ── fold on ──
    const page = await open("v2");
    const chat = page.locator("#shell-v2-overlord-chat");
    const area = chat.locator(".composer textarea").first();
    const armed = chat.getByTestId("one-chat-armed");
    const receipts = chat.locator("[data-testid^=one-chat-receipt]:visible");
    const form = formOf(page);
    const button = name => form.getByRole("button", { name, exact: true });
    const shoot = async (name, page_ = page) => {
      if (!shots) return;
      for (const colorScheme of ["dark", "light"]) {
        await page_.emulateMedia({ colorScheme });
        await page_.waitForTimeout(150);
        await page_.screenshot({ path: join(shots, `${name}-${colorScheme}.png`) });
      }
      await page_.emulateMedia({ colorScheme: "dark" });
    };
    const focused = () => page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer textarea"));
    await area.waitFor({ timeout: 15_000 });

    await ask(page, 30_000);
    await armed.waitFor();
    assert.match(await armed.innerText(), /^Context question: Which header should ship first/);
    assert.equal(await armed.getAttribute("data-tone"), "blocking");
    assert.ok((await form.innerText()).includes(QUESTION));
    assert.equal(await form.locator("textarea").count(), 0, "no second input");
    await focused();
    await area.fill("  the slim one ");
    await shoot("chip-1920");

    // Accepted, not sent: the form counts down with the reply read-only, and One Chat is free again.
    await area.press("Enter");
    await form.getByRole("status").waitFor();
    assert.match(await form.getByRole("status").innerText(), /^Sending in (30|29|28)s…$/);
    assert.equal(await form.locator("textarea").inputValue(), "the slim one");
    assert.equal(await form.locator("textarea").evaluate(el => el.readOnly), true);
    assert.equal(await armed.count(), 0);
    assert.equal(await area.inputValue(), "");
    assert.match(await receipts.last().innerText(), /Context question · sending in 30s: the slim one$/);
    assert.deepEqual(await answers(page), []);
    await shoot("countdown-1920");

    // Undo puts the text and the chip back where they were typed.
    await button("Undo").click();
    await armed.waitFor();
    assert.equal(await area.inputValue(), "the slim one");
    assert.equal(await form.locator("textarea").count(), 0);
    assert.match(await receipts.last().innerText(), /undone, not sent$/);

    // A failure after the countdown does too.
    await page.evaluate(() => { globalThis.__fails = true; });
    await area.press("Enter");
    await button("Send now").click();
    await form.getByRole("alert").waitFor();
    assert.match(await form.getByRole("alert").innerText(), /inbox is down/);
    await armed.waitFor();
    assert.equal(await area.inputValue(), "the slim one");
    assert.match(await receipts.last().innerText(), /not sent \(inbox is down\): the slim one$/);

    // Delivered: same trimmed payload, to the question only.
    await page.evaluate(() => { globalThis.__fails = false; globalThis.__answers = []; });
    await area.press("Enter");
    await button("Send now").click();
    await form.waitFor({ state: "detached" });
    assert.deepEqual(await answers(page), ["the slim one"]);
    assert.match(await receipts.last().innerText(), /Context question · sent: the slim one$/);
    assert.equal(await armed.count(), 0);
    assert.equal(await area.inputValue(), "");

    // The countdown delivers by itself.
    await ask(page, 700);
    await armed.waitFor();
    await area.fill("on its own");
    await area.press("Enter");
    await form.waitFor({ state: "detached" });
    assert.deepEqual(await answers(page), ["the slim one", "on its own"]);

    // No undo window: straight out, once; a failure is shown in One Chat and keeps the text and the chip.
    await page.evaluate(() => { globalThis.__answers = []; globalThis.__fails = true; });
    await ask(page);
    await armed.waitFor();
    await area.fill("right away");
    await area.press("Enter");
    await chat.getByTestId("send-error").waitFor();
    assert.match(await chat.getByTestId("send-error").innerText(), /inbox is down/);
    assert.equal(await area.inputValue(), "right away");
    assert.equal(await armed.count(), 1);
    assert.equal(await form.locator("textarea").count(), 0);
    await page.evaluate(() => { globalThis.__answers = []; globalThis.__fails = false; globalThis.__hold = true; });
    await area.press("Enter");
    await area.press("Enter");
    await page.waitForFunction(() => globalThis.__release);
    await page.evaluate(() => { globalThis.__hold = false; globalThis.__release(); });
    await form.waitFor({ state: "detached" });
    assert.deepEqual(await answers(page), ["right away"], "a double Enter sends once");

    // Esc clears the chip, the form re-arms it, Cancel closes both.
    await ask(page, 30_000);
    await armed.waitFor();
    await focused();
    await area.press("Escape");
    await armed.waitFor({ state: "detached" });
    await button("Answer in One Chat").click();
    await armed.waitFor();
    await focused();
    await button("Cancel").click();
    await form.waitFor({ state: "detached" });
    assert.equal(await armed.count(), 0);

    // One Chat goes away with the question open: the box comes back here, and what is typed in it stays.
    await ask(page, 30_000);
    await armed.waitFor();
    await page.setViewportSize(narrow);
    await form.locator("textarea").waitFor();
    await form.locator("textarea").fill("typed here");
    await page.setViewportSize(wide);
    await area.waitFor();
    await page.waitForTimeout(900);
    assert.equal(await form.locator("textarea").inputValue(), "typed here");
    assert.equal(await armed.count(), 0);
    await button("Cancel").click();
    assert.deepEqual(await page.evaluate(() => globalThis.__sent ?? []), [], "nothing went to the chat's own agent");

    // ── the old box: fold off, and a shell without One Chat ──
    for (const [why, shell, extra, viewport] of [
      ["flag off", "v2", `localStorage.setItem("vs.onechat.fold.f4", "0");`],
      ["no One Chat", "classic", ""],
      ["One Chat in a closed drawer", "v2", "", narrow],
    ]) {
      const old = await open(shell, extra, viewport);
      await old.waitForFunction(() => globalThis.__openContextAnswer);
      if (shell === "v2") await old.locator("#shell-v2-overlord-chat .composer textarea").first().waitFor({ timeout: 15_000 });
      else await old.waitForTimeout(1500);
      await ask(old, 30_000);
      const box = formOf(old).locator("textarea");
      await box.waitFor();
      assert.equal(await box.getAttribute("placeholder"), "Enter to send", why);
      assert.equal(await old.getByTestId("one-chat-armed").count(), 0, why);
      await old.waitForFunction(() => document.activeElement?.matches(".vs-context-answer textarea"));
      await box.fill("old way");
      if (viewport === narrow) await shoot("drawer-closed-1440", old);
      await box.press("Enter");
      assert.match(await formOf(old).getByRole("status").innerText(), /^Sending in \d+s…$/, why);
      assert.equal(await box.evaluate(el => el.readOnly), true, why);
      await box.press("Escape");
      assert.equal(await box.inputValue(), "old way", why);
      assert.equal(await box.evaluate(el => el.readOnly), false, why);
      await box.press("Enter");
      await formOf(old).getByRole("button", { name: "Send now" }).click();
      await formOf(old).waitFor({ state: "detached" });
      assert.deepEqual(await answers(old), ["old way"], why);
    }
  });
});
