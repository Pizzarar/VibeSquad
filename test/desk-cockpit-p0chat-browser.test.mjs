import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("right-stack Overlord composer gives the model and thinking controls room below the draft", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })]],
      url: baseUrl + "/?demo=1&riff=1&team=vibesquad&focus=needs-you",
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      initScript: 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2")',
    });
    const stack = page.getByTestId("shell-v2-right-stack");
    const chat = stack.getByRole("region", { name: "Overlord chat" });
    const draft = chat.getByRole("textbox", { name: "Message Overlord" });
    const send = chat.getByRole("button", { name: "Send", exact: true });
    const more = chat.getByRole("button", { name: "More composer controls" });
    await draft.waitFor();
    assert.equal(await draft.getAttribute("placeholder"), "Steer Overlord");

    async function checkComposer(expectedWidth) {
      await send.scrollIntoViewIfNeeded();
      const bounds = await stack.boundingBox();
      const textarea = await draft.boundingBox();
      const button = await send.boundingBox();
      const menu = await more.boundingBox();
      if (expectedWidth) assert.equal(Math.round(bounds.width), expectedWidth);
      assert.ok(textarea.width >= 98, `${Math.round(bounds.width)}px stack: textarea is ${textarea.width}px wide`);
      assert.ok(button.x >= bounds.x && button.x + button.width <= bounds.x + bounds.width,
        `${Math.round(bounds.width)}px stack: Send must fit inside the stack`);
      assert.ok(textarea.height >= 40 && textarea.height <= 52, `compact draft is ${textarea.height}px tall`);
      assert.ok(menu.y >= textarea.y + textarea.height, "Model and Think sit below the draft");
      // One line: only the model name may shorten, never to a stub, and the tooltip always has the full model and thinking.
      const labels = await more.evaluate(el => ({ title: el.title, height: el.getBoundingClientRect().height,
        spans: [...el.querySelectorAll(":scope > span")].filter(span => span.offsetWidth)
          .map(span => ({ model: span.matches(".shell-v2-chat-config-model"), text: span.textContent.replace("Think · ", ""),
            clipped: span.scrollWidth > span.clientWidth, width: span.clientWidth, height: span.offsetHeight })) }));
      assert.deepEqual(labels.spans.filter(span => span.clipped && !span.model), [], "only the model name may shorten");
      assert.equal(labels.spans.filter(span => span.model && span.width >= 64).length, 1, `model name is readable: ${JSON.stringify(labels)}`);
      assert.ok(labels.spans.length >= 2, "model and thinking both show");
      for (const span of labels.spans) {
        assert.ok(labels.title.includes(span.text), `tooltip has "${span.text}"`);
        assert.ok(span.height <= 20, `"${span.text}" stays on one line`);
      }
      assert.ok(labels.height <= 41, `model button is ${labels.height}px tall`);
      assert.ok(Math.abs(button.y + button.height / 2 - (menu.y + menu.height / 2)) <= 1,
        `${Math.round(bounds.width)}px stack: Send and More must align`);
      const overflowing = await stack.evaluate(el => [el, ...el.querySelectorAll(".shell-v2-right-chat, .composer, .composer-row")]
        .filter(node => node.scrollWidth > node.clientWidth)
        .map(node => node.className));
      assert.deepEqual(overflowing, [], `${Math.round(bounds.width)}px stack: horizontal overflow`);
    }

    const toggle = stack.getByRole("button", { name: "Needs you, Bugs and Overlord" });
    for (const width of [1440, 2560, 1920]) {
      await page.setViewportSize({ width, height: 1080 });
      // One Chat is always open from 1091px up, so there is no fold toggle at 1440.
      assert.equal(await toggle.isVisible(), false, `no fold toggle at ${width}px: the rail stays open`);
      await checkComposer();
    }

    // Exercise panel widths independently of the viewport breakpoints that switch cockpit layouts.
    const sizing = await page.addStyleTag({ content: "/* Panel width fixture */" });
    for (const width of [304, 320, 364]) {
      await sizing.evaluate((style, width) => {
        style.textContent = `html[data-vibe="boring"] .boring-app[data-shell="v2"]:has(> .shell-v2-right-stack) {
          grid-template-columns: minmax(0, 1fr) ${width}px; /* two-column shell: workspace, then the rail (idea-3140 removed the 310px Promise track) */
        }`;
      }, width);
      await checkComposer(width);
    }
    await sizing.evaluate(style => style.remove());

    await page.setViewportSize({ width: 700, height: 844 });
    await checkComposer(700);
    const insets = await page.addStyleTag({ content: `
      html[data-vibe="boring"] .shell-v2-right-stack { padding-inline: 24px; padding-block-end: 20px; }
    ` });
    await checkComposer(700);
    await insets.evaluate(style => style.remove());
    // Attach is a button in the row, not a menu item.
    const chooser = page.waitForEvent("filechooser");
    await chat.getByRole("button", { name: "Attach file or image" }).click();
    await chooser;
    await more.click();
    const menu = page.getByRole("dialog", { name: "Composer controls" });
    await menu.getByRole("button", { name: "Secure Input" }).waitFor();
    assert.equal(await menu.getByRole("button", { name: /Attach|^Stop$|Interrupt/ }).count(), 0, "row buttons are not repeated in the menu");
    await page.keyboard.press("Escape");
    assert.ok(await send.evaluate(button => button.getBoundingClientRect().bottom <= window.innerHeight));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    await page.setViewportSize({ width: 320, height: 844 });
    await page.getByTestId("phone-cockpit").waitFor();
    assert.equal(await stack.count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});
