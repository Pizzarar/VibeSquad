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
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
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
    // One Decide: no Needs-you list in the right rail and no sticky stack over the transcript.
    assert.equal(await page.getByRole("region", { name: "Needs you" }).count(), 0);
    assert.equal(await chat.getByTestId("decision-sticky-stack").count(), 0);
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

    await t.test("3b: chat DecisionCard jump row stays inside the card with no inline answer buttons (narrow pane, big font)", async () => {
      await timeline.evaluate(el => { el.scrollTop = 0; });
      for (const [width, font] of [[240, 20], [315, 14], [560, 14]]) {
        await page.getByTestId("shell-v2-right-stack").evaluate((el, [w, f]) => {
          el.style.cssText += `;width:${w}px;max-width:${w}px;min-width:0;font-size:${f}px`;
          for (const panel of el.querySelectorAll(".shell-v2-right-panels")) panel.style.cssText += `;width:${w}px;max-width:${w}px`;
        }, [width, font]);
        const card = chat.getByTestId("decision-card-inline").first();
        await card.waitFor();
        assert.equal(await card.getByTestId("decision-do").count(), 0, "no decision-do in chat");
        assert.equal(await card.getByTestId("decision-more").count(), 0, "no decision-more in chat");
        const askId = await card.getAttribute("data-ask-id");
        const jumpBtn = card.getByTestId(`decision-jump-${askId}`);
        assert.ok(await jumpBtn.isVisible(), `jump button visible at ${width}px/${font}px`);
        await jumpBtn.scrollIntoViewIfNeeded();
        await jumpBtn.hover();
        const hits = await jumpBtn.evaluate(btn => {
          const r = btn.getBoundingClientRect();
          const y = r.top + r.height / 2;
          const dx = Math.min(4, r.width / 4);
          return [["left", r.left + dx], ["middle", r.left + r.width / 2], ["right", r.right - dx]].map(([name, x]) => {
            const hit = document.elementFromPoint(x, y);
            return { name, ok: Boolean(hit && (hit === btn || btn.contains(hit))), tag: hit?.tagName, cls: hit?.className };
          });
        });
        assert.deepEqual(hits.filter(h => !h.ok), [], `jump button covered while hovered at ${width}px/${font}px: ${JSON.stringify(hits)}`);
        const applyBtn = card.locator("xpath=ancestor::div[contains(concat(' ',normalize-space(@class),' '),' tl-assistant ')][1]").locator(".promise-action");
        assert.ok(await applyBtn.isVisible(), `Apply to Promise visible while hovered at ${width}px/${font}px`);
        const applyHit = await applyBtn.evaluate(btn => {
          const r = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && (hit === btn || btn.contains(hit)));
        });
        assert.equal(applyHit, true, `Apply to Promise reachable by mouse at ${width}px/${font}px`);
        await applyBtn.focus();
        assert.equal(await applyBtn.evaluate(el => document.activeElement === el), true, `Apply to Promise reachable by keyboard at ${width}px/${font}px`);
      }
      await page.getByTestId("shell-v2-right-stack").evaluate(el => {
        el.style.width = ""; el.style.maxWidth = ""; el.style.fontSize = "";
        for (const panel of el.querySelectorAll(".shell-v2-right-panels")) { panel.style.width = ""; panel.style.maxWidth = ""; }
      });
    });

    await t.test("5: Follow output in the rail is short and out of the transcript's way", async () => {
      await timeline.evaluate(el => { el.scrollTop = 0; });
      const m = await chat.getByTestId("tl-jump-bottom").evaluate(b => ({ h: b.getBoundingClientRect().height, inside: Boolean(b.closest(".timeline")) }));
      assert.equal(m.inside, false);
      assert.ok(m.h <= 28, `Follow output is ${m.h}px tall`);
    });

    await t.test("3 & 4: jumping to Decide hides blank options, preserves ORIGINAL POSTed answer indices, and highlights lean", async () => {
      await timeline.evaluate(el => { el.scrollTop = 0; });
      const card = chat.getByTestId("decision-card-inline").first();
      const askId = await card.getAttribute("data-ask-id");
      const jumpBtn = card.getByTestId(`decision-jump-${askId}`);
      await jumpBtn.click();
      await page.getByTestId("boring-decision-desk").waitFor();
      await page.locator(`[data-ask-id="${askId}"][data-targeted="true"]`).waitFor();
      const deskCard = page.getByTestId("boring-decision-card-ny-w4a");
      await deskCard.waitFor();
      const deferredFold = page.getByTestId("boring-decision-deferred");
      if (await deferredFold.count()) await deferredFold.locator("summary").click();
      const letterCard = page.getByTestId("boring-decision-card-ny-w4b");
      await letterCard.waitFor();

      // No blank option buttons are rendered for the empty "" entry at index 1.
      for (const [name, c] of [["ny-w4a", deskCard], ["ny-w4b", letterCard]]) {
        const texts = (await c.locator(".boring-decision-choice").allTextContents()).map(t => t.trim());
        assert.ok(texts.length >= 3, `${name}: renders non-blank options`);
        assert.ok(texts.every(Boolean), `${name}: no blank option button rendered: ${JSON.stringify(texts)}`);
      }

      // Clicking an option on Decide and sending POSTs its ORIGINAL index ("alt:0", "alt:2", "alt:3") despite the hidden blank alt at index 1.
      const clickAndPost = async (c, label) => {
        answers.length = 0;
        const btn = c.locator(".boring-decision-choice").filter({ hasText: label }).first();
        await btn.click();
        await page.getByTestId("boring-decision-send-btn").click();
        await page.getByTestId("boring-decision-send-now-btn").click();
        await page.waitForFunction(() => true);
        for (let i = 0; i < 40 && !answers.length; i++) await page.waitForTimeout(50);
        assert.equal(answers.length, 1, `one answer posted for ${label}`);
        const payload = JSON.stringify(answers[0]);
        // Unstage the option (mock returned 500 to keep the row) before testing the next option.
        if (await btn.getAttribute("aria-pressed") === "true") await btn.click();
        return payload;
      };
      // fixture alts: [0 long override, 1 blank, 2 Re-slice, 3 Hold, 4 longToken]
      assert.match(await clickAndPost(deskCard, "Re-slice s0 into smaller reviewable pieces and re-run the whole suite"), /"alt:2"/);
      assert.match(await clickAndPost(deskCard, "Hold"), /"alt:3"/);
      assert.match(await clickAndPost(deskCard, longAlt), /"alt:0"/);
      // lettered lean "C" -> original index 3, not the filtered index 2
      assert.match(await clickAndPost(letterCard, "A: Ship it now"), /"alt:0"/);
      assert.match(await clickAndPost(letterCard, "B: Wait a day"), /"alt:2"/);
      assert.match(await clickAndPost(letterCard, "C: Cancel the release"), /"alt:3"/);

      const lean = await letterCard.locator(".boring-decision-choice.is-lean").allTextContents();
      assert.match(lean.join(" "), /C: Cancel the release/);
      const textLean = await deskCard.locator(".boring-decision-choice.is-lean").allTextContents();
      assert.match(textLean.join(" "), new RegExp(longAlt.slice(0, 30)));
    });

    await t.test("6 (idea-3542): Apply to Promise reserves no idle space, shifts nothing on hover/focus, and never covers text", async () => {
      const measureMsg = async (msg) => msg.evaluate(el => {
        const tl = el.closest(".timeline");
        const all = [...tl.querySelectorAll(".tl-assistant")];
        const next = all[all.indexOf(el) + 1] ?? null;
        const r = el.getBoundingClientRect();
        const nr = next ? next.getBoundingClientRect() : null;
        const act = el.querySelector(".promise-actions");
        const btn = el.querySelector(".promise-action");
        const meta = el.querySelector(".shell-v2-chat-meta, .tl-stamp");
        const md = el.querySelector(".tl-md");
        const rectsOf = (root) => {
          const out = [];
          if (!root) return out;
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            if (!node.textContent.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const cr of range.getClientRects()) if (cr.width > 0 && cr.height > 0) out.push(cr);
          }
          return out;
        };
        const overlaps = (a, list) => list.some(b => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5);
        const br = btn ? btn.getBoundingClientRect() : null;
        const metaCs = meta ? getComputedStyle(meta) : null;
        const metaVisible = Boolean(metaCs && metaCs.visibility !== "hidden" && parseFloat(metaCs.opacity) > 0);
        const hit = br ? document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2) : null;
        return {
          top: r.top,
          height: r.height,
          nextTop: nr ? nr.top : null,
          gapToNext: nr ? nr.top - r.bottom : null,
          scrollTop: tl.scrollTop,
          hasActions: Boolean(act),
          actionsOpacity: act ? getComputedStyle(act).opacity : null,
          focused: Boolean(btn && document.activeElement === btn),
          overlapsText: br ? overlaps(br, rectsOf(md)) : false,
          overlapsMeta: br && metaVisible ? overlaps(br, rectsOf(meta)) : false,
          btnClickable: Boolean(hit && btn && (hit === btn || btn.contains(hit))),
        };
      });
      const checkWidth = async (label, { width, height, narrowRail }) => {
        await page.setViewportSize({ width, height });
        if (narrowRail) {
          await page.getByTestId("shell-v2-right-stack").evaluate(el => {
            el.style.cssText += ";width:260px;max-width:260px;min-width:0";
            for (const panel of el.querySelectorAll(".shell-v2-right-panels")) panel.style.cssText += ";width:260px;max-width:260px";
          });
        } else if (await page.getByTestId("shell-v2-right-stack").count()) {
          await page.getByTestId("shell-v2-right-stack").evaluate(el => {
            el.style.width = ""; el.style.maxWidth = ""; el.style.minWidth = "";
            for (const panel of el.querySelectorAll(".shell-v2-right-panels")) { panel.style.width = ""; panel.style.maxWidth = ""; }
          });
        }
        await page.waitForFunction(() => {
          const tl = document.querySelector(".timeline");
          return Boolean(tl && tl.querySelectorAll(".tl-assistant:not(:has(.decision-card))").length >= 2);
        });
        const tl = page.locator(".timeline").first();
        const msgs = tl.locator(".tl-assistant:not(:has(.decision-card))");
        const count = await msgs.count();
        assert.ok(count >= 2, `${label}: need at least 2 assistant messages`);
        const msg = msgs.nth(count - 2);
        await msg.scrollIntoViewIfNeeded();
        // Move pointer off any message before measuring idle state.
        await page.mouse.move(1, 1);

        const idle = await measureMsg(msg);
        if (!idle.hasActions) {
          // Phone layout hides .promise-actions behind the ⋯ sheet: verify no extra idle space and zero shift on hover.
          assert.equal(await msg.locator(".promise-actions").count(), 0, `${label}: phone chat omits .promise-actions`);
          await msg.hover();
          const hovered = await measureMsg(msg);
          assert.ok(Math.abs(hovered.top - idle.top) <= 0.5, `${label}: hover moved message top (${idle.top} -> ${hovered.top})`);
          assert.ok(Math.abs(hovered.height - idle.height) <= 0.5, `${label}: hover changed message height (${idle.height} -> ${hovered.height})`);
          assert.ok(Math.abs(hovered.scrollTop - idle.scrollTop) <= 0.5, `${label}: hover changed scrollTop (${idle.scrollTop} -> ${hovered.scrollTop})`);
          return;
        }

        const noBtn = await msg.evaluate(el => {
          const act = el.querySelector(".promise-actions");
          const prev = act.style.display;
          act.style.display = "none";
          const tl = el.closest(".timeline");
          const all = [...tl.querySelectorAll(".tl-assistant")];
          const next = all[all.indexOf(el) + 1] ?? null;
          const r = el.getBoundingClientRect();
          const nr = next ? next.getBoundingClientRect() : null;
          const out = { height: r.height, gapToNext: nr ? nr.top - r.bottom : null, nextTop: nr ? nr.top : null };
          act.style.display = prev;
          return out;
        });
        assert.ok(Math.abs(idle.height - noBtn.height) <= 0.5, `${label}: idle message height ${idle.height.toFixed(1)}px must equal height without Apply button ${noBtn.height.toFixed(1)}px (reserved ${(idle.height - noBtn.height).toFixed(1)}px)`);
        assert.ok(Math.abs(idle.nextTop - noBtn.nextTop) <= 0.5, `${label}: idle next message top ${idle.nextTop.toFixed(1)}px must equal without Apply button ${noBtn.nextTop.toFixed(1)}px`);

        await msg.hover();
        const applyBtn = msg.locator(".promise-action");
        await applyBtn.waitFor({ state: "visible" });
        const hovered = await measureMsg(msg);
        assert.equal(hovered.actionsOpacity, "1", `${label}: hover must reveal Apply to Promise`);
        assert.ok(Math.abs(hovered.top - idle.top) <= 0.5, `${label}: hover moved message top (${idle.top} -> ${hovered.top})`);
        assert.ok(Math.abs(hovered.height - idle.height) <= 0.5, `${label}: hover changed message height (${idle.height} -> ${hovered.height})`);
        assert.ok(Math.abs(hovered.nextTop - idle.nextTop) <= 0.5, `${label}: hover moved next message (${idle.nextTop} -> ${hovered.nextTop})`);
        assert.ok(Math.abs(hovered.scrollTop - idle.scrollTop) <= 0.5, `${label}: hover changed scrollTop (${idle.scrollTop} -> ${hovered.scrollTop})`);
        assert.equal(hovered.overlapsText, false, `${label}: Apply to Promise must not cover bubble text on hover`);
        assert.equal(hovered.overlapsMeta, false, `${label}: Apply to Promise must not cover visible timestamp text on hover`);
        assert.equal(hovered.btnClickable, true, `${label}: Apply to Promise must remain clickable`);

        await page.mouse.move(1, 1);
        await applyBtn.focus();
        const focused = await measureMsg(msg);
        assert.equal(focused.focused, true, `${label}: Apply to Promise must be keyboard focusable`);
        assert.equal(focused.actionsOpacity, "1", `${label}: keyboard focus must reveal Apply to Promise`);
        assert.ok(Math.abs(focused.top - idle.top) <= 0.5, `${label}: focus moved message top (${idle.top} -> ${focused.top})`);
        assert.ok(Math.abs(focused.height - idle.height) <= 0.5, `${label}: focus changed message height (${idle.height} -> ${focused.height})`);
        assert.ok(Math.abs(focused.nextTop - idle.nextTop) <= 0.5, `${label}: focus moved next message (${idle.nextTop} -> ${focused.nextTop})`);
        assert.ok(Math.abs(focused.scrollTop - idle.scrollTop) <= 0.5, `${label}: focus changed scrollTop (${idle.scrollTop} -> ${focused.scrollTop})`);
        assert.equal(focused.overlapsText, false, `${label}: Apply to Promise must not cover bubble text on focus`);
        assert.equal(focused.overlapsMeta, false, `${label}: Apply to Promise must not cover visible timestamp text on focus`);
        await applyBtn.blur();
      };

      await checkWidth("narrow 260px", { width: 1440, height: 900, narrowRail: true });
      await checkWidth("full rail", { width: 1440, height: 900, narrowRail: false });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ausage", { waitUntil: "domcontentloaded" });
      await checkWidth("phone 390px", { width: 390, height: 844, narrowRail: false });
      await page.setViewportSize({ width: 1440, height: 900 });
      if (await page.getByTestId("shell-v2-right-stack").count()) {
        await page.getByTestId("shell-v2-right-stack").evaluate(el => {
          el.style.width = ""; el.style.maxWidth = ""; el.style.minWidth = "";
          for (const panel of el.querySelectorAll(".shell-v2-right-panels")) { panel.style.width = ""; panel.style.maxWidth = ""; }
        });
      }
    });
  });
});
