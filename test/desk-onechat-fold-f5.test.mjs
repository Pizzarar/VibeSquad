import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browserSkipReason, cleanupShotsDir, findBrowser, resolvePlaywright, shotsDir, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

// F5 (docs/PLAN_DESK_ONECHAT_FOLD.md): with the fold ON a pin's reply addresses the One Chat's next send to that lane's Buddy.
// No shell renders the PinGrid beside the One Chat today (the grid is Psycho's, the chat is the cockpit's), so the test mounts the
// real PinGrid into the real cockpit from the demo roster.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();

test("pin reply: One Chat recipient for one send; flag off, no chat or no recipient keeps the input", { timeout: 180_000 + BROWSER_SLOT_WAIT_MS }, async t => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  const { build, preview } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const outDir = mkdtempSync(join(tmpdir(), "onechat-fold-f5-dist-"));
  const shots = shotsDir("desk-oc-f5");
  mkdirSync(shots, { recursive: true });
  t.after(() => { rmSync(outDir, { recursive: true, force: true }); cleanupShotsDir(shots); });
  const patched = new Set();
  const swap = (code, from, to) => { assert.ok(code.includes(from), `seam: ${from}`); patched.add(from); return code.replace(from, () => to); };
  await build({
    configFile: false, root: ROOT, base: "./", logLevel: "error",
    plugins: [{
      name: "f5-seams", enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/App.tsx")) {
          return `import { createRoot as f5Root } from "react-dom/client";\n${swap(code, "const paletteActions = useMemo(", "(globalThis as any).__views = views;\n  const paletteActions = useMemo(")}
            (globalThis as any).__mountPins = (host: HTMLElement, squadId: string) => f5Root(host).render(
              <PinGrid view={(globalThis as any).__views.find((v: any) => v.team.id === squadId)} onQuickStart={() => {}}
                onOpenAgent={(id) => { ((globalThis as any).__opened ??= []).push(id); }} />);`;
        }
        if (id.endsWith("/src/paseo.ts")) {
          return `${swap(code, "export async function sendMessage(", `export async function sendMessage(...a: any[]) {
            ((globalThis as any).__sent ??= []).push([a[0], a[1]]);
            return (realSendMessage as any)(...a);
          }
          async function realSendMessage(`)}
          (globalThis as any).__setStatus = (id: string, status: any) => upsertLocalAgent({ ...state.agents.get(id)!, status });`;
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
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, ensure: null, serve }, async ({ openPage, baseUrl }) => {
    const open = async ({ shell = "v2", theme = "dark", flags = {} } = {}) => {
      const { page, context } = await openPage({
        url: `${baseUrl}/?demo=1&view=home`,
        defaultTimeout: 10_000,
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        routeHandlers: [["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })]],
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "${shell}");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));
          for (const [k, v] of Object.entries(${JSON.stringify(flags)})) localStorage.setItem("vs.onechat.fold." + k, v);`,
      });
      const chat = page.locator("#shell-v2-overlord-chat");
      if (shell === "v2") await chat.locator("textarea").first().waitFor();
      await page.waitForFunction(() => globalThis.__views?.some(v => v.team.id === "vibesquad" && v.members.length));
      await page.evaluate(() => {
        const host = document.createElement("div");
        host.id = "f5-pins";
        const center = document.querySelector(".shell-v2-center")?.getBoundingClientRect() ?? { left: 300, top: 60, width: 760, height: 780 };
        host.style.cssText = `position:fixed;z-index:5;overflow:auto;box-sizing:border-box;padding:12px;background:var(--bg);left:${center.left}px;top:${center.top}px;width:${center.width}px;height:${center.height}px`;
        document.body.append(host);
        globalThis.__mountPins(host, "vibesquad");
      });
      const pins = page.locator("#f5-pins");
      await pins.locator(".pin-tile").first().waitFor();
      return {
        page, context, chat, pins, area: chat.locator("textarea").first(), armed: chat.getByTestId("one-chat-armed"),
        buttons: pins.locator("[data-testid^=pin-reply-chat-]"), inputs: pins.locator(".pin-reply input"),
        sent: () => page.evaluate(() => globalThis.__sent ?? []),
        focused: () => page.waitForFunction(() => document.activeElement?.matches("#shell-v2-overlord-chat .composer textarea")),
      };
    };

    for (const theme of ["dark", "light"]) {
      const ui = await open({ theme });
      await ui.buttons.first().waitFor();
      assert.equal(await ui.inputs.count(), 0, "the old input is gone");
      const lane = (await ui.buttons.first().getAttribute("data-testid")).replace("pin-reply-chat-", "");
      const name = await ui.buttons.first().innerText();
      const buddy = await ui.page.evaluate(id => globalThis.__views.flatMap(v => v.members).find(m => m.kind === "brainstorm" && m.laneId === id && m.agent.status !== "closed").agent.id, lane);
      const own = await ui.chat.getByTestId("shell-v2-right-chat-to").getAttribute("data-target-id");
      assert.notEqual(buddy, own);
      const placeholder = await ui.area.getAttribute("placeholder");
      await ui.page.screenshot({ path: join(shots, `pins-1440-${theme}.png`), animations: "disabled" });

      // By keyboard: Enter on the reply must not open the tile behind it.
      await ui.buttons.first().focus();
      await ui.page.keyboard.press("Enter");
      await ui.focused();
      assert.match(await ui.armed.innerText(), /^To: /);
      assert.match(name, /^Message .+…$/);
      assert.equal(await ui.page.evaluate(() => globalThis.__opened), undefined, "the pin itself did not open");
      assert.deepEqual(await ui.sent(), [], "a click never sends");
      await ui.page.keyboard.type("ship the header");
      await ui.page.screenshot({ path: join(shots, `recipient-1440-${theme}.png`), animations: "disabled" });
      await ui.area.press("Enter");
      await ui.armed.waitFor({ state: "detached" });
      assert.deepEqual(await ui.sent(), [[buddy, "ship the header"]], "same agent and text as the old input");
      assert.equal(await ui.area.getAttribute("placeholder"), placeholder);

      // One send only: the next message is the chat's own again.
      await ui.page.evaluate(id => globalThis.__setStatus(id, "idle"), own);
      await ui.area.fill("and you?");
      await ui.area.press("Enter");
      await ui.page.waitForFunction(() => globalThis.__sent.length === 2);
      assert.equal((await ui.sent())[1][0], own);

      // A minimized chat opens for the reply (its button only shows with the right stack expanded). Esc cancels the recipient.
      const fold = ui.page.locator('.shell-v2-right-toggle[aria-expanded="false"]');
      assert.equal(await fold.isVisible(), false, "the rail is open at 1440 (no visible folded toggle)");
      await ui.chat.getByRole("button", { name: "Minimize chat" }).click();
      const minimized = ui.chat.locator(".shell-v2-right-chat[data-minimized]");
      await minimized.waitFor();
      await ui.buttons.first().click();
      await minimized.waitFor({ state: "detached" });
      await ui.focused();
      assert.equal(await ui.armed.count(), 1);
      await ui.area.press("Escape");
      assert.equal(await ui.armed.count(), 0);
      await ui.context.close();
    }

    // Flag off, or F0 off (nothing would read the recipient), or no One Chat in this shell: the old input, sending directly.
    for (const opts of [{ flags: { f5: "off" } }, { flags: { f0: "0" } }, { shell: "classic" }]) {
      const ui = await open(opts);
      const why = JSON.stringify(opts);
      await ui.inputs.first().waitFor();
      assert.equal(await ui.buttons.count(), 0, why);
      await ui.inputs.first().fill("hello");
      await ui.inputs.first().press("Enter");
      await ui.page.waitForFunction(() => globalThis.__sent?.length === 1);
      const lane = (await ui.inputs.first().getAttribute("data-testid")).replace("pin-reply-", "");
      const [to, text] = (await ui.sent())[0];
      assert.equal(text, "hello", why);
      assert.equal(await ui.page.evaluate(id => globalThis.__views.flatMap(v => v.members).find(m => m.agent.id === id).laneId, to), lane, why);
      assert.equal(await ui.armed.count(), 0, why);
      await ui.context.close();
    }

    // The One Chat has nobody to talk to, so it has no composer: the click brings the input back, focused.
    const ui = await open();
    await ui.buttons.first().waitFor();
    await ui.page.evaluate(() => { for (const m of globalThis.__views.flatMap(v => v.members)) if (m.kind === "lead") globalThis.__setStatus(m.agent.id, "closed"); });
    await ui.chat.getByTestId("shell-v2-right-chat-none").waitFor();
    await ui.buttons.first().click();
    await ui.page.waitForFunction(() => document.activeElement?.matches("#f5-pins .pin-reply input"));
    await ui.context.close();
  });
});
