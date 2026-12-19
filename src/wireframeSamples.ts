// Wireframe sample screens (@Dra U2): the stations mock's Settings, Cockpit and Phone 4 tabs, as WireframeGrid JSON.
// Mirrors test/fixtures/wireframe-grid/*.json (a test keeps them identical). Blank is built in code.
import type { WireframeGrid } from "./wireframeGrid";

export type WireframeSample = { id: string; label: string; grid: WireframeGrid };

const FIXED: WireframeSample[] = [
  { id: "settings", label: "Settings", grid: {"screen":"Settings","grid":[24,16],"boxes":[{"title":"Section rail","kind":"nav","x":0,"y":0,"w":4,"h":16,"intent":"Icon and label for each section. Never a hamburger.","steer":["No scroll"]},{"title":"Section tabs","kind":"tabs","x":4,"y":0,"w":20,"h":2,"intent":"Switch the pane below without a page load.","steer":[]},{"title":"Agents and daily cap","kind":"form","x":4,"y":2,"w":10,"h":7,"intent":"Cap stepper and effort pills side by side.","steer":["Hero focus"]},{"title":"Provider limits","kind":"metrics","x":14,"y":2,"w":10,"h":7,"intent":"Claude, Gemini and Codex bars with reset times.","steer":["Dense"]},{"title":"Guardrails","kind":"form","x":4,"y":9,"w":14,"h":4,"intent":"Max reviewers and agents per card, with safe bands.","steer":[]},{"title":"Alerts","kind":"cards","x":4,"y":13,"w":10,"h":3,"intent":"Two toggle cards. No extra text.","steer":["Compact"]},{"title":"Save bar","kind":"actions","x":14,"y":13,"w":10,"h":3,"intent":"Save and Cancel, then an Undo toast.","steer":["Sticks to bottom"]}]} },
  { id: "cockpit", label: "Cockpit", grid: {"screen":"Cockpit","grid":[24,16],"boxes":[{"title":"Top bar","kind":"topbar","x":0,"y":0,"w":24,"h":2,"intent":"Hold, Ship wave, spend pill, deadline.","steer":["Dense"]},{"title":"Promise track","kind":"list","x":0,"y":2,"w":6,"h":14,"intent":"Selected card opens; the rest stay slim.","steer":["No scroll"]},{"title":"Try preview","kind":"stage","x":6,"y":2,"w":12,"h":10,"intent":"Click anything to pin a hit to Bugs.","steer":["Hero focus"]},{"title":"Card inspector","kind":"cards","x":6,"y":12,"w":12,"h":4,"intent":"Segments, Promise numbers, lane activity.","steer":["Compact"]},{"title":"Needs you","kind":"form","x":18,"y":2,"w":6,"h":7,"intent":"One tap per decision, details on demand.","steer":[]},{"title":"Overlord chat","kind":"chat","x":18,"y":9,"w":6,"h":7,"intent":"Kept small. Steer chips under the input.","steer":["Compact"]}]} },
  { id: "mobile", label: "Phone · 4 tabs", grid: {"screen":"Phone · 4 tabs","grid":[12,20],"boxes":[{"title":"Project and spend","kind":"topbar","x":0,"y":0,"w":12,"h":2,"intent":"One-hand status header.","steer":[]},{"title":"Promise strip","kind":"metrics","x":0,"y":2,"w":12,"h":3,"intent":"A colour block per card.","steer":["No scroll"]},{"title":"Try preview","kind":"stage","x":0,"y":5,"w":12,"h":8,"intent":"Tap an element to tag a hit.","steer":["Hero focus"]},{"title":"Decisions","kind":"cards","x":0,"y":13,"w":12,"h":4,"intent":"Big buttons in thumb reach.","steer":[]},{"title":"Tabs and slide to ship","kind":"actions","x":0,"y":17,"w":12,"h":3,"intent":"Slide to confirm so pockets can’t ship.","steer":["Sticks to bottom"]}]} },
];

const BLANK: WireframeGrid = {
  screen: "Blank",
  grid: [24, 16],
  boxes: [{ title: "Rough idea", kind: "rough", x: 2, y: 2, w: 10, h: 6, intent: "Drag on empty space to add more boxes.", steer: ["Agent decides"] }],
};

/** Sample screens in the mock's select order. */
export const WIREFRAME_SAMPLES: readonly WireframeSample[] = [...FIXED, { id: "blank", label: "Blank", grid: BLANK }];

export const sampleById = (id: string): WireframeSample | undefined => WIREFRAME_SAMPLES.find((s) => s.id === id);
