import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { transformSync } from "rolldown/utils";

const src = readFileSync(new URL("../src/requestFailureCopy.ts", import.meta.url), "utf8");
const { requestFailureText } = await import("data:text/javascript;base64," + Buffer.from(transformSync("r.ts", src, { lang: "ts" }).code).toString("base64"));

test("idea-3295: request failures read as plain English, never a raw HTTP code", () => {
  for (const s of [400, 401, 404, 408, 413, 429, 500, 503, 504, undefined, null]) {
    const t = requestFailureText(s);
    assert.ok(t.length > 10 && !/HTTP|\d{3}/.test(t), `${s}: ${t}`);
  }
  assert.notEqual(requestFailureText(500), requestFailureText(404));
});

test("idea-3295: no source still builds an 'HTTP N' fallback", () => {
  for (const f of ["vsFiles.ts", "userName.ts", "SettingsHome.tsx"]) {
    assert.ok(!/`HTTP \$\{/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")), f);
  }
});
