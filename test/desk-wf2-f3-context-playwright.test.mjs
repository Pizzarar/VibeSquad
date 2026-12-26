import assert from "node:assert/strict";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const agentId = "demo-lead-ui-bois";
const original = "Dispatching Art Painter and Art Director.";
const absent = "Which retention window should we use?";
const versionId = "pv_9f2c4e1ab7d04c89a3259f2c4e1ab7d0";

test("One Decide Open chat opens the agent without ContextAnswerForm, and answers stay on Decide with Undo and retry", { skip }, async (t) => {
  const answers = [];
  let failAnswer = false;
  const asker = { id: agentId, title: "UI Bois Lead", live: true };
  const question = (id, ask) => ({ id, ask, squad: "vibesquad", lane: "ui-bois", kind: "answer", ts: Date.now(), asker });
  let items = [question("ny-demo-original", original), question("ny-demo-missing", absent)];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { context, page } = await openPage({
      label: "context-answer-demo",
      initScript: 'localStorage.setItem("vs.skin", "off");',
      url: baseUrl + "?demo",
      defaultTimeout: 8_000,
      contextOptions: { viewport: { width: 1920, height: 1080 } },
      routes: async context => {
        await context.route("**/__vibesquad/**", route => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
          if (path.endsWith("/versions")) return route.fulfill({ json: { versions: [{ versionId, label: "Nightly preview" }] } });
          if (path.endsWith("/decisions")) return route.fulfill({ json: { items } });
          if (path.endsWith("/decisions/answer")) {
            const body = route.request().postDataJSON();
            answers.push(...body.answers);
            if (failAnswer) return route.fulfill({ status: 409, json: { error: "Asker session is gone" } });
            items = items.filter(item => !body.answers.some(answer => answer.id === item.id));
            return route.fulfill({ json: { ok: true, results: body.answers.map(answer => ({ ...answer, status: "delivered" })) } });
          }
          return route.fulfill({ status: 404, json: {} });
        });
      },
    });
    try {
      const desk = () => page.getByTestId("boring-decisions-nav").click();
      const openChat = (id) => page.getByTestId(`boring-decision-open-chat-${id}`).click();
      await desk();
      assert.equal(await page.getByRole("button", { name: "Answer in context" }).count(), 0, "no Answer in context button on Decide");
      await openChat("ny-demo-original");
      const header = page.getByTestId("boring-agent-header");
      await header.waitFor();
      assert.equal(await header.getAttribute("data-agent-id"), agentId);
      assert.equal(await page.locator('form[aria-label="Answer in context"]').count(), 0, "Open chat does not mount ContextAnswerForm");
      const chip = header.getByTestId("context-chip");
      await chip.getByText("Nightly preview", { exact: false }).waitFor();
      assert.match(await chip.innerText(), /VibeSquad › UI Bois/i);
      assert.match(await chip.getAttribute("title"), new RegExp(versionId));

      await desk();
      const input = page.getByTestId("boring-decision-input-ny-demo-original");
      await input.fill("Keep 14 days.");
      await page.getByTestId("boring-decision-send-btn").click();
      await page.getByTestId("boring-decision-undo-msg").waitFor();
      await page.getByTestId("boring-decision-undo-btn").click();
      assert.deepEqual(answers, []);
      assert.equal(await input.inputValue(), "Keep 14 days.");
      await page.getByTestId("boring-decision-send-btn").click();
      await page.getByTestId("boring-decision-send-now-btn").click();
      await page.getByTestId("boring-decision-card-ny-demo-original").waitFor({ state: "detached" });
      assert.deepEqual(answers, [{ id: "ny-demo-original", choice: "reply", text: "Keep 14 days." }]);

      failAnswer = true;
      const missingInput = page.getByTestId("boring-decision-input-ny-demo-missing");
      await missingInput.fill("Keep 30 days.");
      await page.getByTestId("boring-decision-send-btn").click();
      await page.getByTestId("boring-decision-send-now-btn").click();
      await page.getByTestId("boring-decision-banner").filter({ hasText: /Asker session is gone/ }).waitFor();

      failAnswer = false;
      await page.getByTestId("boring-decision-send-btn").click();
      await page.getByTestId("boring-decision-send-now-btn").click();
      await page.getByTestId("boring-decision-card-ny-demo-missing").waitFor({ state: "detached" });
      assert.deepEqual(answers.slice(1), Array(2).fill({ id: "ny-demo-missing", choice: "reply", text: "Keep 30 days." }));
    } finally {
      await context.close();
    }
  });
});

test("a chat question has one action and its pin clears after a composer reply", { skip }, async (t) => {
  const id = "rn-retention-lead";
  const timestamp = new Date().toISOString();
  const agent = {
    id, title: "Retention Lead", provider: "claude", status: "idle", cwd: "/projects/studio",
    labels: { team: "studio", lane: "retention", role: "lead" }, createdAt: timestamp, updatedAt: timestamp, pendingPermissions: [],
  };
  const team = {
    id: "studio", name: "Studio", color: "#32667a", paths: ["/projects/studio"], lanes: [{ id: "retention", name: "Retention" }],
    direction: { priority: "push", autonomy: "build", hold: { at: timestamp, by: "owner" } },
  };
  const entries = [{
    seqStart: 1, timestamp,
    item: { type: "assistant_message", text: `\`\`\`vs:decision\nkind: answer\nsummary: ${absent}\n\`\`\`` },
  }];
  let failInput = false;
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { context, page } = await openPage({
      label: "context-answer-chat",
      initScript: 'localStorage.setItem("vs.skin", "off");',
      url: baseUrl + `?agent=${id}`,
      defaultTimeout: 8_000,
      contextOptions: { viewport: { width: 3200, height: 1800 }, colorScheme: "light" },
      routes: async context => {
        await context.route("**/api/teams", route => route.fulfill({ json: { teams: [team], revision: "test" } }));
        await context.route("**/__vibesquad/**", route => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
          if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
          if (path.endsWith("/runner/events")) return route.fulfill({ contentType: "text/event-stream",
            body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents: [agent] })}\n\n` });
          if (path.endsWith(`/${id}/timeline`)) return route.fulfill({ json: { entries, hasOlder: false } });
          if (path.endsWith(`/${id}/input`)) {
            if (failInput) return route.fulfill({ status: 500, json: { error: "Send failed" } });
            entries.push({ seqStart: 2, timestamp, item: { type: "user_message", text: route.request().postDataJSON().text } });
            return route.fulfill({ json: { ok: true } });
          }
          if (path.endsWith("/versions")) return route.fulfill({ json: { versions: [{ versionId, label: "Nightly preview" }] } });
          return route.fulfill({ status: 404, json: {} });
        });
      },
    });
    try {
      const header = page.getByTestId("boring-agent-header");
      const pin = page.getByTestId("decision-card-pin");
      await pin.waitFor();
      const pane = header.locator("..");
      const chip = header.getByTestId("context-chip");
      await chip.getByText("Nightly preview", { exact: false }).waitFor();
      assert.match(await chip.innerText(), /Hold · push · build · Studio › Retention/);
      assert.equal(await chip.evaluate(node => node.scrollWidth > node.clientWidth), false);
      assert.equal(await pane.getByTestId("context-chip").count(), 1);
      const summary = pin.getByTestId("decision-summary");
      assert.equal(await summary.innerText(), absent);
      assert.equal(await summary.getAttribute("title"), absent);
      assert.equal(await summary.evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
      assert.equal(await pin.getByRole("button", { name: "Answer in context" }).count(), 0);
      assert.equal(await pin.getByRole("button", { name: "Dismiss" }).count(), 0);
      const askId = await pin.getAttribute("data-ask-id");
      const jumpBtn = pin.getByTestId(`decision-jump-${askId}`);
      assert.equal(await jumpBtn.count(), 1);

      const composer = pane.locator(".composer textarea");
      await composer.fill("Keep 14 days.");
      failInput = true;
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/${id}/input`) && response.status() === 500),
        composer.press("Enter"),
      ]);
      assert.equal(await page.getByTestId("decision-card-pin").isVisible(), true);
      failInput = false;
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/${id}/input`) && response.ok()),
        composer.press("Enter"),
      ]);
      await header.getByRole("button", { name: "More actions" }).click();
      await page.getByTestId("drawer-reload-agent-btn").click();
      await page.getByTestId("decision-card-pin").waitFor({ state: "hidden" });
      assert.equal(await jumpBtn.count(), 0);

      await page.setViewportSize({ width: 1600, height: 1080 });
      await page.getByTestId("boring-split-toggle").click();
      await page.locator(".boring-chat-split").waitFor();
      const splitChip = page.locator(".boring-chat-split").getByTestId("context-chip");
      await splitChip.getByText("Studio › Retention").waitFor();
      assert.equal(await splitChip.getByText("Nightly preview", { exact: false }).isVisible(), false);
      assert.match(await splitChip.innerText(), /Hold · Studio › Retention/);
      assert.match(await splitChip.getAttribute("title"), new RegExp(versionId));
      assert.equal(await splitChip.evaluate(node => getComputedStyle(node).whiteSpace), "nowrap");
      assert.equal(await header.getByTestId("boring-agent-name").evaluate(node => node.scrollWidth > node.clientWidth), false);
    } finally {
      await context.close();
    }
  });
});

test("a queued reply while the agent is running keeps its pinned question open", { skip, timeout: 120_000 }, async (t) => {
  const id = "rn-retention-lead-busy";
  const timestamp = new Date().toISOString();
  const agent = {
    id, title: "Retention Lead", provider: "claude", status: "running", cwd: "/projects/studio",
    labels: { team: "studio", lane: "retention", role: "lead" }, createdAt: timestamp, updatedAt: timestamp, pendingPermissions: [],
  };
  const team = {
    id: "studio", name: "Studio", color: "#32667a", paths: ["/projects/studio"], lanes: [{ id: "retention", name: "Retention" }],
    direction: { priority: "push", autonomy: "build" },
  };
  const entries = [{
    seqStart: 1, timestamp,
    item: { type: "assistant_message", text: `\`\`\`vs:decision\nkind: answer\nsummary: ${absent}\n\`\`\`` },
  }];
  let inputPosts = 0;
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const { context, page } = await openPage({
      label: "context-answer-queued",
      initScript: 'localStorage.setItem("vs.skin", "off");',
      url: baseUrl + `?agent=${id}`,
      defaultTimeout: 8_000,
      contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "light" },
      routes: async context => {
        await context.route("**/api/teams", route => route.fulfill({ json: { teams: [team], revision: "test" } }));
        await context.route("**/__vibesquad/**", route => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/health")) return route.fulfill({ json: { ok: true, localAccess: "owner" } });
          if (path.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
          if (path.endsWith("/runner/events")) return route.fulfill({ contentType: "text/event-stream",
            body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents: [agent] })}\n\n` });
          if (path.endsWith(`/${id}/timeline`)) return route.fulfill({ json: { entries, hasOlder: false } });
          if (path.endsWith(`/${id}/input`)) {
            inputPosts += 1;
            return route.fulfill({ json: { ok: true } });
          }
          if (path.endsWith("/versions")) return route.fulfill({ json: { versions: [{ versionId, label: "Nightly preview" }] } });
          return route.fulfill({ status: 404, json: {} });
        });
      },
    });
    try {
      const header = page.getByTestId("boring-agent-header");
      const pin = page.getByTestId("decision-card-pin");
      await pin.waitFor();
      const composer = header.locator("..").locator(".composer textarea");
      await composer.fill("Keep 14 days.");
      await composer.press("Enter");
      await page.getByTestId("composer-queued-banner").waitFor();
      assert.equal(inputPosts, 0);
      assert.equal(await pin.isVisible(), true);
      await header.getByRole("button", { name: "More actions" }).click();
      await page.getByTestId("drawer-reload-agent-btn").click();
      await pin.waitFor({ state: "visible" });
      assert.equal(await page.getByRole("button", { name: "Answer in context" }).count(), 0);
      const askId = await pin.getAttribute("data-ask-id");
      assert.equal(await pin.getByTestId(`decision-jump-${askId}`).count(), 1);
    } finally {
      await context.close();
    }
  });
});
