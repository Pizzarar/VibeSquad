import assert from "node:assert/strict";
import { test } from "node:test";
import { nameList, nameScreens, nodeName, readableLabel, screenLinks } from "../src/blueprintScreens.ts";

const node = (id, kind, parentId) => ({ id, label: id, kind, parentId, status: "ok", adapter: "react", file: `src/${id}.tsx`, line: 1 });
const edge = (from, to) => ({ id: `${from}>${to}`, from, to, kind: "nav", file: `src/${from}.tsx`, line: 7 });

test("screen links skip code files, start at the owning screen, and survive loops", () => {
  const nodes = [node("Home", "screen"), node("Go", "control", "Home"), node("nav", "system"), node("nav2", "system"), node("Try", "screen"), node("Lost", "screen")];
  const { screens, links } = screenLinks({ nodes, edges: [edge("Go", "nav"), edge("nav", "nav2"), edge("nav2", "nav"), edge("nav2", "Try"), edge("Try", "Home"), edge("Try", "gone")] });
  assert.deepEqual(screens.map(({ id }) => id), ["Home", "Try", "Lost"]);
  assert.deepEqual(links.map(({ from, to, via, file }) => [from, to, via, file]), [
    ["Home", "Try", ["nav", "nav2"], "src/Go.tsx"],
    ["Try", "Home", undefined, "src/Try.tsx"],
  ]);
  assert.deepEqual(screenLinks({ nodes: [], edges: [] }), { screens: [], links: [] });
});

test("labels and lists read as words", () => {
  assert.equal(readableLabel("DarkroomStationView"), "Darkroom Station View");
  assert.equal(readableLabel("Dial Room"), "Dial Room");
  assert.equal(readableLabel("main_menu"), "Main menu");
  assert.equal(nameList([]), "");
  assert.equal(nameList(["A", "A", "B"]), "A and B");
  assert.equal(nameList(["A", "B", "C", "D", "E"]), "A, B, C and 2 more");
});

test("VibeSquad's screens carry the names its owner sees, and other projects keep their own", () => {
  const own = nameScreens({ nodes: [node("BoringHome", "screen"), node("BoringDecisionDesk", "screen"), node("Timeline", "screen"),
    { ...node("ShellV2Timeline", "screen"), meta: { title: "Timeline" } }, node("ShellV2TryMonitor", "screen"), node("toString", "screen")] }).nodes;
  assert.deepEqual(own.map((item) => [nodeName(item), item.kind]), [["Home", "screen"], ["Decide", "screen"], ["Chat", "screen"],
    ["Timeline", "screen"], ["Shell V2 Try Monitor", "system"], ["To String", "screen"]]);
  const other = { nodes: [node("Timeline", "screen"), node("raids_view", "screen"), node("View", "screen")] };
  assert.equal(nameScreens(other), other);
  assert.deepEqual(other.nodes.map(nodeName), ["Timeline", "Raids", "View"]);
});
