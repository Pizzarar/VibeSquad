import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const agent = { id: "rn-overlord", title: "Overlord", status: "idle", provider: "codex",
  cwd: "/workspace/project", labels: { team: "vibesquad", lane: "hub", role: "lead" } };
const teams = [{ id: "vibesquad", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
const timestamp = index => new Date(1700000000000 + index * 1000).toISOString();
const longAlt = "Override: one review each on the three disputed slices before the merge window closes tonight";
const decision = "```vs:decision\nsummary: Pick how to land the stalled slices\ndo: Approve the whole stack\nalt: " + longAlt +
  "\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\n```";
const needsYou = { id: "ny-w4a", squad: "vibesquad", lane: "hub", ask: "Reviews are split; how do we land s0?", ts: Date.now(),
  source: "log", structured: true, kind: "answer", decides: "What lands tonight",
  lean: "Override: one review each on the three disputed slices before the merge window closes tonight",
  alts: [longAlt, "", "Re-slice s0 into smaller reviewable pieces and re-run the whole suite", "Hold"] };
const row = (text, index, type = "assistant_message") => ({
  item: { type, text, ...(type === "user_message" && { owner: true }) }, timestamp: timestamp(index), seqStart: index + 1,
});

test("rail chat is container-sized, Follow output never covers text, decision buttons never clip", {
  skip: browserSkipReason({ pw, exe }), timeout: 120_000,
}, async t => {
  const entries = [
    row(decision, 0),
    ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog and keeps on running past the fence line.", i + 1)),
  ];
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
    const { page } = await openPage({
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        window.EventSource = class {
          constructor() {
            window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
            setTimeout(() => { this.onopen(); window.emitRunner({ kind: "roster", agents: [${JSON.stringify(agent)}] }); }, 0);
          }
          close() {}
        };
      `,
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, route => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", route => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, lanEnabled: false, localAccess: "owner", allowedTeams: ["vibesquad"] } })],
        ["**/__vibesquad/runner/status", route => route.fulfill({ json: { enabled: true } })],
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [needsYou] } })],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
    });
    const chat = page.getByRole("region", { name: "Overlord chat" });
    const timeline = chat.locator(".timeline");
    await chat.getByTestId("decision-sticky-stack").waitFor();
    await timeline.locator(".tl-assistant").first().waitFor();

    await t.test("1: rail chat uses the Timeline's normal size (not viewport scaled)", async () => {
      for (const [width, rail] of [[1440, 315], [1920, 420], [2560, 560]]) {
        await page.setViewportSize({ width, height: 1080 });
        await page.getByTestId("shell-v2-right-stack").evaluate((el, w) => { el.style.cssText += `;width:${w}px;max-width:${w}px;min-width:0`; }, rail);
        const m = await timeline.locator(".tl-assistant").last().evaluate(el => {
          const cs = getComputedStyle(el);
          const bubble = el.getBoundingClientRect().width;
          const probe = document.createElement("span");
          probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap;font:" + cs.font;
          probe.textContent = "0".repeat(50);
          el.append(probe);
          const ch = probe.getBoundingClientRect().width / 50;
          probe.remove();
          const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
          return { font: parseFloat(cs.fontSize), cpl: (bubble - pad) / ch };
        });
        assert.ok(m.font <= 14, `chat font ${m.font}px at ${width}px wide`);
        assert.ok(m.cpl >= 28 && m.cpl <= 90, `only ~${m.cpl.toFixed(0)} chars per line at ${width}px wide`);
      }
      await page.setViewportSize({ width: 1920, height: 1080 });
    });

    await t.test("2: Follow output never covers the transcript", async () => {
      const dims = await timeline.evaluate(el => { el.scrollTop = 0; return [el.scrollHeight, el.clientHeight, el.scrollTop, el.children.length]; });
      assert.ok(dims[0] > dims[1] + 200, "fixture scrolls");
      await timeline.evaluate(el => { el.scrollTop = 300; });
      const jump = chat.getByTestId("tl-jump-bottom");
      await jump.waitFor();
      for (const top of [null, 0]) {
        await timeline.evaluate((el, pos) => { el.scrollTop = pos ?? el.scrollHeight - el.clientHeight - 100; }, top);
        await jump.waitFor();
        const overlap = await timeline.evaluate(tl => {
          const btn = tl.parentElement.querySelector(".tl-jump-bottom").getBoundingClientRect();
          const area = tl.getBoundingClientRect();
          return btn.top < area.bottom - 0.5 && btn.bottom > area.top;
        });
        assert.equal(overlap, false, "button sits over the scrolling transcript");
      }
    });

    for (const width of [315, 480, 560, 840]) {
      await t.test(`3: decision buttons wrap, are never blank or clipped at ${width}px`, async () => {
        await page.getByTestId("shell-v2-right-stack").evaluate((el, w) => {
          el.style.cssText += `;width:${w}px;max-width:${w}px;min-width:0`;
          for (const panel of el.querySelectorAll(".shell-v2-right-panels")) panel.style.cssText += `;width:${w}px;max-width:${w}px`;
        }, width);
        const rows = page.locator(".shell-v2-right-decision").filter({ hasText: "how do we land s0" });
        await rows.first().waitFor();
        const bad = await rows.first().evaluate(row => {
          const box = row.closest(".shell-v2-right-stack, .shell-v2-right-panels").getBoundingClientRect();
          const buttons = [...row.querySelectorAll(".boring-decision-choice")];
          return { count: buttons.length, bad: buttons.map(b => {
            const r = b.getBoundingClientRect();
            const text = (b.textContent || "").trim();
            return {
              text, blank: !text,
              clipped: b.scrollHeight > b.clientHeight + 1 || b.scrollWidth > b.clientWidth + 1,
              untitled: b.scrollWidth > b.clientWidth + 1 && b.title !== text,
              outside: r.right > box.right + 1 || r.left < box.left - 1,
              flat: r.height < 20,
            };
          }).filter(b => b.blank || b.clipped || b.untitled || b.outside || b.flat) };
        });
        assert.ok(bad.count >= 3, "needs-you decision renders its options");
        assert.deepEqual(bad.bad, []);
      });
    }
  });
});
