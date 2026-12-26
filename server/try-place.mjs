// What a build served by branch-preview-serve.mjs gets when (and only when) it is opened inside a frame, as the Try page does.
// The frame is sandboxed with no origin of its own, so storage and service workers are stood in for. The script tells the Try page where
// the owner is (address and scroll), goes back there on request, and holds the picture still while the owner draws on it.
function bridge(basePath) {
  if (window.parent === window) return;
  const base = typeof basePath === "string" && basePath.endsWith("/") ? basePath.slice(0, -1) : (basePath || "");
  for (const name of ["localStorage", "sessionStorage"]) {
    try { void window[name]; } catch {
      const kept = new Map();
      Object.defineProperty(window, name, { configurable: true, value: {
        getItem: k => kept.get(String(k)) ?? null, setItem: (k, v) => { kept.set(String(k), String(v)); },
        removeItem: k => { kept.delete(String(k)); }, clear: () => kept.clear(), key: i => [...kept.keys()][i] ?? null,
        get length() { return kept.size; },
      } });
    }
  }
  try { void navigator.serviceWorker; } catch {
    const none = { controller: null, ready: new Promise(() => {}), register: () => Promise.reject(new Error("Not available while trying a build")),
      getRegistration: async () => undefined, getRegistrations: async () => [], addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: none });
  }
  const real = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  const frames = new Map();
  let next = 0, frozen = false, paused = [];
  const ask = (id, run) => frames.set(id, { run, real: frozen ? null : real(at => { frames.delete(id); run(at); }) });
  window.requestAnimationFrame = run => { ask(++next, run); return next; };
  window.cancelAnimationFrame = id => { const frame = frames.get(id); frames.delete(id); if (frame?.real != null) cancel(frame.real); };
  function freeze(on) {
    if (on === frozen) return;
    frozen = on;
    if (on) {
      for (const frame of frames.values()) { if (frame.real !== null) cancel(frame.real); frame.real = null; }
      const media = [...document.querySelectorAll("audio, video")].filter(item => !item.paused);
      const moving = document.getAnimations().filter(item => item.playState === "running");
      paused = [...media, ...moving];
      for (const item of paused) item.pause();
    } else {
      for (const [id, frame] of [...frames]) ask(id, frame.run);
      for (const item of paused) { try { item.play()?.catch?.(() => {}); } catch { /* It ended meanwhile. */ } }
      paused = [];
    }
  }
  let last = "";
  const tell = () => {
    let p = location.pathname;
    if (base && (p === base || p.startsWith(base + "/"))) p = p.slice(base.length) || "/";
    const place = p + location.search + location.hash;
    const at = { vsTry: 1, place, scroll: [Math.round(scrollX), Math.round(scrollY)] };
    if (JSON.stringify(at) === last) return;
    last = JSON.stringify(at);
    window.parent.postMessage(at, "*");
  };
  addEventListener("message", event => {
    if (event.source !== window.parent || event.data?.vsTry !== 1) return;
    if (typeof event.data.freeze === "boolean") freeze(event.data.freeze);
    if (Array.isArray(event.data.scroll)) {
      const [x, y] = event.data.scroll.map(Number);
      const until = Date.now() + 3000;
      // The page may still be growing, so keep trying until it is tall enough.
      const go = () => { scrollTo(x, y); if (Math.abs(scrollY - y) > 2 && Date.now() < until) setTimeout(go, 100); else tell(); };
      go();
    }
  });
  addEventListener("load", tell);
  setInterval(tell, 250);
}

/** Put the script ahead of everything else the page runs. */
export function withTryPlace(html, { basePath = "" } = {}) {
  const script = `<script>(${bridge})(${JSON.stringify(basePath)})</script>`;
  const head = /<head[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  return head ? html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length) : script + html;
}
