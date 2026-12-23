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
const longToken = "release/2026-12-21/hotfix-with-an-unbroken-branch-name-that-never-offers-a-wrap-point-0123456789";
const decision = "```vs:decision\nsummary: Pick how to land the stalled slices\ndo: Approve the whole stack\nalt: " + longAlt +
  "\nalt: Re-slice s0 into smaller reviewable pieces\nalt: Hold\nalt: " + longToken + "\n```";
const needsYou = { id: "ny-w4a", squad: "vibesquad", lane: "hub", ask: "Reviews are split; how do we land s0?", ts: Date.now(),
  source: "log", structured: true, kind: "answer", decides: "What lands tonight",
  lean: "Override: one review each on the three disputed slices before the merge window closes tonight",
  alts: [longAlt, "", "Re-slice s0 into smaller reviewable pieces and re-run the whole suite", "Hold", longToken] };
const lettered = { ...needsYou, id: "ny-w4b", ask: "Lettered lean: which release train?", lean: "C",
  alts: ["A: Ship it now", "", "B: Wait a day", "C: Cancel the release"] };
const answers = [];
const row = (text, index, type = "assistant_message") => ({
  item: { type, text, ...(type === "user_message" && { owner: true }) }, timestamp: timestamp(index), seqStart: index + 1,
});

test("rail chat is container-sized, Follow output never covers text, decision buttons never clip", {
  skip: browserSkipReason({ pw, exe }),
}, async t => {
  const entries = [
    row(decision, 0),
    ...Array.from({ length: 40 }, (_, i) => row("Chat update " + i + ": the quick brown fox jumps over the lazy dog and keeps on running past the fence line.", i + 1)),
  ];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ baseUrl, openPage }) => {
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
        ["**/__vibesquad/decisions", route => route.fulfill({ json: { items: [needsYou, lettered] } })],
        ["**/__vibesquad/decisions/answer", route => { answers.push(route.request().postDataJSON()); return route.fulfill({ status: 500, json: { error: "test: keep row" } }); }],
        ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, route => route.fulfill({ json: { entries, hasOlder: false } })],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage",
    });
    const chat = page.getByRole("region", { name: "Overlord chat" });
    const timeline = chat.locator(".timeline");
    // L1: decisions live once, as folded rows in the rail's Needs you (not a sticky stack over the transcript).
    const needs = page.getByRole("region", { name: "Needs you" });
    assert.equal(await chat.getByTestId("decision-sticky-stack").count(), 0);
    await needs.getByRole("list", { name: "Open decisions" }).waitFor();
    const openRow = async row => { const fold = row.locator(".shell-v2-right-fold").first(); if ((await fold.getAttribute("aria-expanded")) === "false") await fold.click(); };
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

    await t.test("3b: chat DecisionCard buttons wrap, never clip or leave the card (long label, narrow pane, big font)", async () => {
      for (const [width, font] of [[200, 14], [240, 20], [315, 14], [560, 14]]) {
        await page.getByTestId("shell-v2-right-stack").evaluate((el, [w, f]) => {
          el.style.cssText += `;width:${w}px;max-width:${w}px;min-width:0;font-size:${f}px`;
          for (const panel of el.querySelectorAll(".shell-v2-right-panels")) panel.style.cssText += `;width:${w}px;max-width:${w}px`;
        }, [width, font]);
        const chatRow = needs.getByTestId("needs-you-chat-decision");
        await openRow(chatRow);
        const card = chatRow.getByTestId("decision-card-pin");
        await card.waitFor();
        if (!(await card.getByTestId("decision-alts").count())) await card.getByTestId("decision-more").click();
        const bad = await card.evaluate(c => {
          const box = c.getBoundingClientRect();
          const buttons = [...c.querySelectorAll(".dc-actions .btn, .dc-alts .btn")];
          return { count: buttons.length, bad: buttons.map(b => {
            const r = b.getBoundingClientRect();
            return { text: (b.textContent || "").trim().slice(0, 30),
              clipped: b.scrollHeight > b.clientHeight + 1 || b.scrollWidth > b.clientWidth + 1,
              outside: r.right > box.right + 1 || r.left < box.left - 1 };
          }).filter(b => b.clipped || b.outside) };
        });
        assert.ok(bad.count >= 5, "card renders its options");
        assert.deepEqual(bad.bad, [], `card buttons at ${width}px/${font}px`);
      }
    });

    for (const width of [200, 240, 315, 480, 560, 840]) {
      await t.test(`3: decision buttons wrap, are never blank or clipped at ${width}px`, async () => {
        await page.getByTestId("shell-v2-right-stack").evaluate((el, w) => {
          el.style.cssText += `;width:${w}px;max-width:${w}px;min-width:0`;
          for (const panel of el.querySelectorAll(".shell-v2-right-panels")) panel.style.cssText += `;width:${w}px;max-width:${w}px`;
        }, width);
        const rows = page.locator(".shell-v2-right-decision").filter({ hasText: "how do we land s0" });
        await rows.first().waitFor();
        await openRow(rows.first());
        const bad = await rows.first().evaluate(row => {
          const box = row.closest(".shell-v2-right-stack, .shell-v2-right-panels").getBoundingClientRect();
          const buttons = [...row.querySelectorAll(".boring-decision-choice")];
          return { count: buttons.length, bad: buttons.map(b => {
            const r = b.getBoundingClientRect();
            const text = (b.textContent || "").trim();
            return {
              text, blank: !text,
              // An open rail answer takes at most three lines (owner-approved clamp); its full text stays in the tooltip, so a titled clamp is not a clip.
              clipped: (b.scrollHeight > b.clientHeight + 1 && !(getComputedStyle(b).webkitLineClamp === "3" && b.title === text)) || b.scrollWidth > b.clientWidth + 1,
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

    await t.test("4: hiding a blank option keeps every button's ORIGINAL answer index and lean highlight", async () => {
      await page.getByTestId("shell-v2-right-stack").evaluate(el => { el.style.cssText += ";width:560px;max-width:560px;min-width:0"; });
      const click = async (askText, label) => {
        answers.length = 0;
        const row = page.locator(".shell-v2-right-decision").filter({ hasText: askText }).first();
        await openRow(row);
        await row.getByRole("button", { name: label, exact: true }).click();
        await page.waitForTimeout(150);
        assert.equal(answers.length, 1, `one answer posted for ${label}`);
        return JSON.stringify(answers[0]);
      };
      // fixture alts: [0 long override, 1 blank, 2 Re-slice, 3 Hold]
      assert.match(await click("how do we land s0", "Re-slice s0 into smaller reviewable pieces and re-run the whole suite"), /"alt:2"/);
      assert.match(await click("how do we land s0", "Hold"), /"alt:3"/);
      assert.match(await click("how do we land s0", longAlt), /"alt:0"/);
      // lettered lean "C" -> original index 3, not the filtered index 2
      assert.match(await click("which release train", "A: Ship it now"), /"alt:0"/);
      assert.match(await click("which release train", "B: Wait a day"), /"alt:2"/);
      assert.match(await click("which release train", "C: Cancel the release"), /"alt:3"/);
      const lean = await page.locator(".shell-v2-right-decision").filter({ hasText: "which release train" }).first()
        .locator(".boring-decision-choice.is-lean").allTextContents();
      assert.deepEqual(lean.map(x => x.trim()), ["C: Cancel the release"]);
      const textLean = await page.locator(".shell-v2-right-decision").filter({ hasText: "how do we land s0" }).first()
        .locator(".boring-decision-choice.is-lean").allTextContents();
      assert.deepEqual(textLean.map(x => x.trim()), [longAlt]);
    });

    await t.test("5: Follow output in the rail is short and out of the transcript's way", async () => {
      await timeline.evaluate(el => { el.scrollTop = 0; });
      const m = await chat.getByTestId("tl-jump-bottom").evaluate(b => ({ h: b.getBoundingClientRect().height, inside: Boolean(b.closest(".timeline")) }));
      assert.equal(m.inside, false);
      assert.ok(m.h <= 28, `Follow output is ${m.h}px tall`);
    });
  });
});
