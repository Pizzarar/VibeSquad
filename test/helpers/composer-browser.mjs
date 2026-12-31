import { ensureDist, serveDist, withBrowserSession, withStepTimeout } from "../../scripts/ui-overlap/env.mjs";

export async function withComposerAppSession(options, run) {
  await ensureDist();
  options.signal?.throwIfAborted();
  // Own the server outside the browser deadline race so a late listen still has a cleanup owner.
  const { baseUrl, close } = await serveDist();
  try {
    return await withBrowserSession({ ...options, ensure: false, serve: false }, (session) => run(session, baseUrl));
  } finally {
    await close();
  }
}

export async function withComposerPage({ openPage }, options, run) {
  const { context, page } = await openPage(options);
  let runSucceeded = false;
  try {
    const result = await run(page);
    runSucceeded = true;
    return result;
  } finally {
    // Closing the context also closes its page. Cleanup can run after the test signal aborts.
    try {
      await withStepTimeout(`${options.label}: context.close`, () => context.close(), options.defaultTimeout);
    } catch (error) {
      // Preserve the callback's rejection if cleanup also fails.
      if (runSucceeded) throw error;
    }
  }
}

export async function waitForComposerLayout(page, selector) {
  // Poll geometry directly so a throttled renderer does not strand a requestAnimationFrame promise.
  const ready = await page.waitForFunction(({ selector, state }) => {
    const rects = Array.from(document.querySelectorAll(selector), (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    });
    const snapshot = rects.length && document.fonts.status === "loaded" ? JSON.stringify(rects) : null;
    state.same = snapshot !== null && snapshot === state.previous ? state.same + 1 : 0;
    state.previous = snapshot;
    return state.same >= 2;
  }, { selector, state: { previous: null, same: 0 } }, { polling: 16 });
  await ready.dispose();
}
