// One Chat's bars in a real page with a mocked runner: context meter, Tools panel and the turn buttons, at the default and the 260px column.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const overlord = { id: "rn-overlord", title: "Overlord", status: "running", provider: "codex", model: "gpt-6-sol", cwd: "/workspace/project",
  labels: { team: "vibesquad", lane: "hub", role: "lead" }, lastUsage: { contextWindowUsedTokens: 42_000, inputTokens: 42_000 } };
// A second running agent in the same lane: Stop and Interrupt must not reach it.
const worker = { ...overlord, id: "rn-worker", title: "Worker", labels: { team: "vibesquad", lane: "hub", role: "implement" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const entries = Array.from({ length: 30 }, (_, i) => ({ item: { type: "assistant_message", text: `Chat update ${i}` },
  timestamp: new Date(1700000000000 + i * 1000).toISOString(), seqStart: i + 1 }));

async function open(openPage, baseUrl, columnWidth, skin) {
  const posts = [], keys = [];
  const { page } = await openPage({
    contextOptions: { viewport: { width: 1920, height: 1040 } },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "${skin}"); localStorage.setItem("vs.firstRunDone", "1");
      ${columnWidth ? `localStorage.setItem("vs.cockpitChatWidth.v2", "${columnWidth}");` : ""}
      window.EventSource = class { constructor() { window.emitRunner = e => this.onmessage({ data: JSON.stringify(e) });
        setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: ${JSON.stringify([worker, overlord])} }); }, 0); } close() {} };
    `,
    routeHandlers: [
      ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
      [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
      ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
      ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
      ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [] } })],
      ["**/__vibesquad/scheduler/status", route => route.fulfill({ json: { work: [], projects: {} } })],
      ["**/__vibesquad/inbox?*", route => route.fulfill({ json: { ok: true, cards: [] } })],
      ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
      [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      [/\/runner\/agents\/[^/]+\/(?:input|cancel)$/, route => {
        const [, id, verb] = /agents\/([^/]+)\/(\w+)$/.exec(route.request().url());
        posts.push({ id, verb, body: route.request().postDataJSON() });
        return route.fulfill({ json: { ok: true } });
      }],
      // One running shell, so Terminal has a live pane to take keys.
      [/\/__vibesquad\/terminals(?:\?|$)/, route => route.fulfill({ json: { terminals: [{ id: "t1", cwd: overlord.cwd, name: "shell", pty: true, exited: null }] } })],
      [/\/__vibesquad\/terminals\/t1\//, route => {
        const verb = route.request().url().split("/").pop().split("?")[0];
        if (verb === "stream") return route.fulfill({ contentType: "text/event-stream", body: 'data: {"d":"$ ","n":2}\n\n' });
        if (verb === "input") keys.push(route.request().postDataJSON().data);
        return route.fulfill({ json: { ok: true, text: "$ " } });
      }],
    ],
    url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
  });
  const chat = page.locator("#shell-v2-overlord-chat");
  await chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();
  return { page, chat, posts, keys };
}

const inside = (inner, outer) => inner.x >= outer.x - 1 && inner.x + inner.width <= outer.x + outer.width + 1
  && inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;

test("One Chat bars: context meter, Tools panel, Stop and Interrupt", { skip: browserSkipReason({ pw, exe }) }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    for (const [skin, width] of [["off", 0], ["off", 260], ["final-mock", 0]]) {
      await t.test(`${skin === "off" ? "old" : "new"} look, ${width ? `${width}px` : "default"} column`, async () => {
        const { page, chat, posts, keys } = await open(openPage, baseUrl, width, skin);
        const column = await chat.boundingBox();
        if (width) assert.ok(column.width <= width, `column is ${column.width}px`);

        const meter = chat.getByTestId("one-chat-context");
        await meter.waitFor();
        assert.match(await meter.getAttribute("aria-label"), /^Context used: 42,000 of [\d,]+ tokens$/);
        assert.ok((await meter.locator(".meter-track").boundingBox()).width >= 24, "the meter bar is visible");
        for (const part of [meter, chat.getByTestId("one-chat-tools-btn"), chat.getByRole("button", { name: "Stop", exact: true }),
          chat.getByRole("button", { name: "Interrupt & send" }), chat.getByRole("button", { name: "Send", exact: true })])
          assert.ok(inside(await part.boundingBox(), column), `${part} fits in the column`);

        const tools = chat.getByTestId("one-chat-tools-btn");
        const panel = chat.getByTestId("chat-tools-panel");
        const focused = locator => locator.evaluate(el => el === document.activeElement);
        assert.equal(await panel.count(), 0);
        await tools.click();
        await panel.waitFor();
        assert.equal(await tools.getAttribute("aria-expanded"), "true");
        assert.ok(inside(await panel.boundingBox(), column), "the panel stays in the column");
        await tools.click();
        await panel.waitFor({ state: "detached" });
        await tools.click();
        await panel.getByRole("button", { name: "Close tools" }).click();
        await panel.waitFor({ state: "detached" });
        assert.ok(await focused(tools), "✕ returns focus to Tools");

        const url = page.url();
        await tools.click();
        assert.ok(await focused(panel.getByRole("tab", { name: "Workers" })), "the open tab takes focus");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        assert.ok(await focused(tools), "Escape returns focus to Tools");
        assert.equal(page.url(), url, "Escape leaves the station open");
        assert.equal(await tools.getAttribute("aria-expanded"), "false");

        // A dialog in Files takes its own Escape; the next one closes Tools, not the station.
        await tools.click();
        await panel.getByRole("tab", { name: "Files" }).click();
        await panel.getByTestId("files-new-file-btn").click();
        const dialog = page.getByTestId("files-dialog");
        const box = await dialog.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= 1920 && box.width >= 300, `the dialog is not squeezed into the column: ${JSON.stringify(box)}`);
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        assert.equal(await panel.count(), 1, "Escape in the dialog keeps Tools open");
        await page.keyboard.press("Escape");
        await panel.waitFor({ state: "detached" });
        assert.ok(await focused(tools));
        assert.equal(page.url(), url, "neither Escape closed the station");

        // A running shell gets its Escape (vim, less); Tools and the station stay.
        await tools.click();
        await panel.getByRole("tab", { name: "Terminal" }).click();
        await panel.locator(".xterm-screen").click();
        const sent = page.waitForResponse(r => r.url().endsWith("/terminals/t1/input"));
        await page.keyboard.press("Escape");
        await sent;
        assert.deepEqual(keys, ["\x1b"]);
        assert.equal(await panel.count(), 1, "Escape in the terminal keeps Tools open");
        assert.equal(page.url(), url);
        await panel.getByRole("button", { name: "Close tools" }).click();
        await panel.waitFor({ state: "detached" });

        const interrupt = chat.getByRole("button", { name: "Interrupt & send" });
        assert.ok(await interrupt.isDisabled(), "nothing to send yet");
        await chat.getByRole("textbox", { name: "Message Overlord" }).fill("Change course");
        assert.deepEqual(posts, []);
        const posted = verb => page.waitForResponse(r => r.url().endsWith("/" + verb));
        await Promise.all([posted("input"), interrupt.click()]);
        assert.equal(posts.length, 1);
        assert.equal(posts[0].id, "rn-overlord");
        assert.match(posts[0].body.text, /Change course/);
        assert.equal(posts[0].body.activeTurnBehavior, "interrupt");
        await Promise.all([posted("cancel"), chat.getByRole("button", { name: "Stop", exact: true }).click()]);
        assert.deepEqual(posts.slice(1).map(p => [p.id, p.verb]), [["rn-overlord", "cancel"]]);

        await page.evaluate(agent => window.emitRunner({ kind: "roster", agents: [agent] }), { ...overlord, status: "idle" });
        await interrupt.waitFor({ state: "detached" });
        assert.equal(await chat.getByRole("button", { name: "Stop", exact: true }).count(), 0, "idle: no turn buttons");
      });
    }
  });
});
