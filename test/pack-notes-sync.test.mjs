// docs/profiles/vibesquad-profiles-pack.json must follow server/profiles.mjs DEFAULT_PACK_PROFILES (idea-714 drift guard),
// and docs/profiles/DEFAULT_PACK.md shared guardrails must follow SHARED_NOTE_PREFIX (idea-2182 drift guard).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_PACK_PROFILES, SHARED_NOTE_PREFIX } from "../server/profiles.mjs";

export function renderSharedRulesMarkdown(prefix = SHARED_NOTE_PREFIX) {
  return prefix
    .split("\n")
    .slice(1)
    .map((line) => (line.startsWith("- ") ? line.replace(/^- ([^:]+:) /, "- **$1** ") : `- ${line}`))
    .join("\n");
}

test("profiles pack order, models and notes match DEFAULT_PACK_PROFILES", () => {
  const pack = JSON.parse(fs.readFileSync(new URL("../docs/profiles/vibesquad-profiles-pack.json", import.meta.url), "utf8"));
  assert.deepEqual(pack.profiles.map((p) => p.name), DEFAULT_PACK_PROFILES.map((p) => p.name));
  for (const [i, x] of pack.profiles.entries()) {
    const c = DEFAULT_PACK_PROFILES[i];
    assert.equal(x.model, c.model, `${x.name} pack model drifted from server/profiles.mjs`);
    assert.equal(x.notes, c.notes, `${x.name} pack notes drifted from server/profiles.mjs`);
  }
});

test("DEFAULT_PACK.md shared guardrails match SHARED_NOTE_PREFIX", () => {
  const md = fs.readFileSync(new URL("../docs/profiles/DEFAULT_PACK.md", import.meta.url), "utf8");
  const section = md.split("## Shared Note Prefix & Guardrails\n")[1]?.split("\n## ")[0]?.trim();
  assert.equal(section, renderSharedRulesMarkdown(SHARED_NOTE_PREFIX));
});
