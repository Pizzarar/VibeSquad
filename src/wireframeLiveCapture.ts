// "A real screen": opens a page of this app, copies it as it looks right now, and comes back to Wireframe.
import { getStations } from "./stations/index";
import { openDecideAt } from "./decideLink";
import { createMock } from "./mockApi";
import { snapshotScreen } from "./wireframeSnapshot";
import { linkScreenMock, saveLastOpen, saveLiveCapture } from "./wireframeStationLogic";

/** The one project whose screens are this app's own pages. */
export const APP_PROJECT = "vibesquad";
export const WIREFRAME_OPEN_EVENT = "vs:wireframe-open";
export type LiveScreen = { id: string; name: string };
const panelOf = (id: string) => (id === "decide"
  ? [...document.querySelectorAll('[data-testid="boring-decision-desk"]')]
  : [...document.querySelectorAll(`[data-testid="shell-v2-station-panel"][aria-labelledby="station-tab-${CSS.escape(id)}"]`)]).find((el) => el.checkVisibility() && el.getBoundingClientRect().height > 100) ?? null;

/** Pages this app can take a picture of: the ones that are really built, plus Decide. */
export const liveScreens = (): LiveScreen[] => [
  { id: "decide", name: "Decide" },
  ...getStations().filter((s) => s.Body && s.id !== "wireframe").map((s) => ({ id: s.id, name: s.label })),
];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Wait until the page has shown up and stopped changing (at most a few seconds: a live page may never be fully still). */
async function settled(id: string): Promise<Element> {
  const until = Date.now() + 8000;
  let el = panelOf(id);
  while (!el && Date.now() < until) { await pause(60); el = panelOf(id); }
  if (!el) throw new Error("That page did not open, so no picture was taken.");
  let last = Date.now();
  const mo = new MutationObserver(() => { last = Date.now(); });
  mo.observe(el, { childList: true, subtree: true });
  const from = Date.now();
  while (Date.now() - from < 3500 && (Date.now() - from < 700 || Date.now() - last < 450)) await pause(60);
  mo.disconnect();
  return panelOf(id) ?? el;
}

/** The same request the station tabs answer to (SHELL_OPEN_STATION_EVENT in ShellV2StationStrip). It also closes Decide. */
const showStation = (stationId: string) => window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId } }));
const shown = () => [...document.querySelectorAll('[data-testid="wireframe-unified"]')].some((el) => el.checkVisibility());
async function backToWireframe(): Promise<void> {
  showStation("wireframe");
  for (let i = 0; i < 40 && !shown(); i++) await pause(50);
}

let running = false;
/** `start` true: the picture becomes a new mock of that screen. False: only today's picture is refreshed (the before/after and Diff use it). */
export async function captureLiveScreen(project: string, screen: LiveScreen, start: boolean): Promise<void> {
  if (running) throw new Error("A picture is already being taken.");
  running = true;
  const cover = document.createElement("div");
  cover.className = "wfl-capturing";
  cover.setAttribute("role", "status");
  cover.textContent = `Taking a picture of ${screen.name}. Coming right back.`;
  document.body.append(cover);
  try {
    if (screen.id === "decide") openDecideAt(); else showStation(screen.id);
    const shot = await snapshotScreen(await settled(screen.id));
    const made = await createMock(project, shot.html, `${screen.name} as it looks today`);
    saveLiveCapture(project, screen.id, { artifactId: made.artifactId, name: screen.name, at: new Date().toISOString(), regions: shot.regions, viewport: shot.viewport, ...(!start ? { afterBuild: true } : null) });
    if (start) {
      linkScreenMock(project, screen.id, made.artifactId);
      saveLastOpen(project, { screenId: screen.id, view: "mock", step: "riff" });
    }
  } finally {
    await backToWireframe();
    cover.remove();
    running = false;
    window.dispatchEvent(new CustomEvent(WIREFRAME_OPEN_EVENT, { detail: { project } }));
  }
}
