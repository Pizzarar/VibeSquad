import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const source = readFileSync(new URL("../src/ShellV2PhoneTabs.tsx", import.meta.url), "utf8");
const { code } = transformSync("ShellV2PhoneTabs.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
const moduleCode = code.replace('import "./shellV2Cockpit.css";', "").replace(/from "([^"]+)"/g, (_, specifier) => {
  // ./WorkingSignal is stubbed: the liveness hooks are not under test here (desk99 added it to ShellV2PhoneTabs).
  // LOAD-ONLY: the link is pinned 'up'. Never reuse this stub for unknown/liveness checks (see desk-unknown-gate-browser.test.mjs).
  if (specifier === "./WorkingSignal") return `from ${JSON.stringify("data:text/javascript," + encodeURIComponent("export const UnknownNote = ({ text }) => text; export const useRunnerLink = () => 'up';"))}`;
  const path = specifier === "./returnDigest" ? new URL("../src/returnDigest.ts", import.meta.url).href : import.meta.resolve(specifier);
  return `from ${JSON.stringify(path)}`;
});
const { ShellV2PhoneTabs } = await import(`data:text/javascript,${encodeURIComponent(moduleCode)}`);

test("phone tabs: Chat, Try, one Needs you entry with its count, Projects; no Decide or Direction", () => {
  const props = { active: "Needs", onPick: () => {}, needsCount: 3 };
  const html = renderToStaticMarkup(ShellV2PhoneTabs(props));
  const tabs = [...html.matchAll(/id="shell-v2-phone-tab-(\w+)"[^>]+aria-selected="(true|false)"/g)];
  assert.deepEqual(tabs.map(([, id, selected]) => [id, selected]), [["chat", "false"], ["try", "false"], ["needs", "true"], ["projects", "false"]]);
  assert.match(html, /Needs you<span class="shell-v2-decide-count">3<\/span>/);
  assert.doesNotMatch(html, /Decide|Direction/);
  assert.doesNotMatch(renderToStaticMarkup(ShellV2PhoneTabs({ ...props, needsCount: 0 })), /shell-v2-decide-count|Decide|Direction/);
});

test("phone tab navigation wraps and focuses the same tab it activates", () => {
  const actions = [];
  const { props } = ShellV2PhoneTabs({ active: "Chat", onPick: tab => actions.push(tab), needsCount: 0 });
  const currentTarget = { querySelectorAll: () => Array.from({ length: 4 }, (_, index) => ({ focus: () => actions.push(index) })) };
  const preventDefault = () => actions.push("handled");
  props.onKeyDown({ key: "Tab", currentTarget, preventDefault });
  assert.deepEqual(actions, []);
  props.onKeyDown({ key: "ArrowLeft", currentTarget, preventDefault });
  assert.deepEqual(actions, ["handled", "Projects", 3]);
});
