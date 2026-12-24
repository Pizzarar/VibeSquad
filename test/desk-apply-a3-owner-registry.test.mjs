import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

test("Apply slots hand off on unmount and keep the survivor on remount under StrictMode", { timeout: 45_000 + BROWSER_SLOT_WAIT_MS }, async t => {
  const entry = fileURLToPath(new URL("./apply-owner-harness.jsx", import.meta.url));
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "apply-owner-test-fixture",
      resolveId(source) {
        if (source === entry) return entry;
        if (source === "./ProposalApplyCard") return "\0apply-card-stub";
        if (source === "./useSkin") return "\0old-look";
      },
      load(id) {
        if (id === "\0apply-card-stub") {
          return 'import { createElement } from "react"; export const ProposalApplyCard = () => createElement("button", null, "Apply");';
        }
        if (id === "\0old-look") return "export const useDesktopSkin = () => false;"; // the ids below are the old look's words
        if (id !== entry) return;
        return `
          import { StrictMode, useLayoutEffect } from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { ChatProposalApplyCard, useProposalOwners } from "../src/ChatProposalApplyCard.tsx";
          const root = createRoot(document.body.appendChild(document.createElement("div")));
          globalThis.strictMounts = 0;
          function RegistrySize() {
            return <output>{useProposalOwners().size}</output>;
          }
          function Slot({ name }) {
            useLayoutEffect(() => { globalThis.strictMounts++; }, []);
            return <section data-slot={name}>
              <ChatProposalApplyCard teamId="fixture" proposalId="prop-a3000001" />
            </section>;
          }
          globalThis.renderSlots = names => flushSync(() => root.render(<StrictMode>
            <RegistrySize />
            {names.map(name => <Slot key={name} name={name} />)}
          </StrictMode>));
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ chromium, exe: findBrowser(), signal: t.signal, workTimeoutMs: 45_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      await page.addScriptTag({ content: output[0].code });
      const render = names => page.evaluate(names => globalThis.renderSlots(names), names);
      const button = slot => page.locator(`[data-slot="${slot}"] button`).textContent();
      await render(["first", "second"]);
      assert.equal(await page.evaluate(() => globalThis.strictMounts), 4, "React actually replayed both mount effects");
      assert.equal(await button("first"), "Apply");
      assert.equal(await button("second"), "View prop-a3000001");
      await render(["second"]);
      assert.equal(await button("second"), "Apply");
      await render(["first", "second"]);
      assert.equal(await button("first"), "View prop-a3000001");
      assert.equal(await button("second"), "Apply");
      await render([]);
      assert.equal(await page.locator("output").textContent(), "0", "unmounting every slot clears the owner map");
      await render(["first"]);
      assert.equal(await button("first"), "Apply");
    });
  } finally {
    await bundle.close();
  }
});
