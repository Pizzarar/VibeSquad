import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { renderToStaticMarkup } from "react-dom/server";

const moduleUrl = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
function componentUrl(name, imports = {}) {
  const path = new URL(`../src/${name}.tsx`, import.meta.url);
  const { code } = transformSync(name + ".tsx", readFileSync(path, "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  return moduleUrl(code
    .replace(/^import "\.\/[^"]+\.css";$/gm, "")
    .replace(/from "([^"]+)"/g, (_, specifier) => `from ${JSON.stringify(imports[specifier] ?? import.meta.resolve(specifier))}`));
}

const stages = {
  empty: { hub: { stage: "captured" }, stale: { stage: "exploring", authorizationStates: ["stale", "revoked"] } },
  building: { hub: { stage: "captured" }, feature: { stage: "authorized" } },
};
const { ChatPromiseStatus } = await import(componentUrl("ChatPromiseStatus", {
  "./LaneStageBadges": moduleUrl(`export const useLaneStages = (active) => active ? ${JSON.stringify(stages)} : null;`),
  "./laneStage": new URL("../src/laneStage.ts", import.meta.url).href,
  "./pinActions": moduleUrl("export const openBriefEditor = (target) => target;"),
  "./ThinkingSpacePill": componentUrl("ThinkingSpacePill"),
}));
const status = (props) => ChatPromiseStatus({ active: true, teamId: "empty", laneId: "hub", thinkingSpace: false, ...props });

test("the thinking-space pill opens the current lane's Authorized view", () => {
  const element = status({ thinkingSpace: true });
  const html = renderToStaticMarkup(element);
  assert.match(html, /Thinking space · nothing runs until you Apply/);
  assert.match(html, /title="View this lane’s authorized promises"/);
  assert.deepEqual(element.props.children[0].props.onOpenPromises(),
    { squadId: "empty", laneId: "hub", initialView: "authorized" });
  assert.match(html, /No authorized work/);
});

test("the empty state uses the whole project and waits for known data", () => {
  const emptyHtml = renderToStaticMarkup(status({}));
  assert.match(emptyHtml, /No authorized work/);
  assert.doesNotMatch(emptyHtml, /Thinking space/);
  assert.equal(status({ teamId: "building" }), null);
  assert.equal(status({ teamId: "unknown" }), null);
  assert.equal(status({ active: false }), null);
});
