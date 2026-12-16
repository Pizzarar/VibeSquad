// idea-1707: engine callers spawn by ROLE, not by legacy profile name. (1) the converted role spawn prefers Go Flash and preserves
// the old fallback routes; (2) a ratchet: legacy names do not appear in engine source outside the allow-list.
import "./setup/hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRoute } from "../server/role-route.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { digestAlternateConfig, digestSpawnConfig, DIGEST_ROLE } from "../server/hooks/agent-duties.ts";

const pick = (r) => ({ provider: r.provider, model: r.model, effort: r.effort, modeId: r.modeId, role: r.role });

const CAP_SETS = [[], ["antigravity-cli"], ["claude"], ["antigravity-cli", "claude"]];
const CODEX_FALLBACK = { provider: "codex", model: "gpt-6.2-sol", effort: "low", modeId: "default" };

// Go leads the role walk. Stored names keep their original provider preference.
test("pre-check prefers Go Flash, then Hydrogen, Codex and Haiku", () => {
  for (const stakes of ["normal", "mechanical"]) {
    for (const caps of CAP_SETS) {
      const route = (extra) => resolveRoute({ role: "pre-check", stakes, caps: [...caps, ...extra] });
      assert.deepEqual(pick(route([])), {
        provider: "opencode-go", model: "opencode-go/deepseek-v4.1-flash", modeId: "plan", effort: "low", role: "pre-check",
      });
      const old = resolveRoute({ role: "Pre-check - Flash", stakes, caps });
      const fallback = route(["opencode-go"]);
      assert.equal(fallback.capped, false, `${stakes} ${caps}`);
      if (old.provider === "antigravity-cli" && !old.capped) {
        assert.deepEqual(pick(fallback), pick(old), `${stakes} ${caps}`);
      } else {
        assert.deepEqual(pick(fallback), { ...CODEX_FALLBACK, role: "pre-check" });
        const last = route(["opencode-go", "codex"]);
        assert.equal(last.capped, old.capped);
        if (!old.capped) assert.deepEqual(pick(last), pick(old));
      }
    }
  }
});

test("pre-check Haiku override falls back to Go or Codex before refusing when every pool is capped", () => {
  for (const stakes of ["normal", "mechanical"]) {
    for (const base of CAP_SETS) {
      for (const caps of [base, [...base, "opencode-go"]]) {
        const old = resolveRoute({ role: "Check - Haiku", stakes, caps });
        const spawn = (caps) => roleSpawnProfile("pre-check", {
          stakes, caps, override: { provider: "claude", model: "claude-haiku-5-5" },
        });
        const { profile, refusal } = spawn(caps);
        assert.equal(refusal, undefined, `${stakes} ${caps}`);
        let expected = { provider: old.provider, model: old.model, effort: old.effort, modeId: old.modeId };
        if (caps.includes("claude") && !caps.includes("opencode-go")) {
          expected = { provider: "opencode", model: "opencode-go/deepseek-v4.1-flash", effort: "low", modeId: "plan" };
        } else if (old.capped) {
          expected = CODEX_FALLBACK;
          const blocked = spawn([...caps, "codex"]);
          assert.equal(blocked.profile, null);
          assert.equal(blocked.refusal?.code, "NO_ELIGIBLE_POOL");
        }
        assert.deepEqual(
          { provider: profile.provider, model: profile.model, effort: profile.thinkingOptionId, modeId: profile.modeId },
          expected, `${stakes} ${caps}`,
        );
      }
    }
  }
});

test("digest alternate on claude/haiku spawns by role with an override; other alternates keep the old name", () => {
  const haiku = { name: "Check - Haiku", provider: "claude", model: "claude-haiku-5-5", modeId: "auto", thinkingOptionId: "low" };
  const cfg = digestAlternateConfig(haiku);
  assert.equal(cfg.profile, DIGEST_ROLE);
  assert.equal(cfg.routeOverride, "provider=claude model=claude-haiku-5-5");
  assert.equal(cfg.provider, digestSpawnConfig(haiku, "x").provider);
  const dsf = { name: "Mechanical - DSF", provider: "opencode", model: "deepseek/deepseek-flash", modeId: "build", thinkingOptionId: "default" };
  assert.equal(digestAlternateConfig(dsf).profile, "Mechanical - DSF");
});

// Ratchet: per-file occurrence cap for files that legitimately hold the legacy names today (stored profile definitions,
// alias/failover tables, digest backward-compat constants/CLI help, and doc comments). Files with 0 hits are omitted so any
// new occurrence — or any increase inside an allow-listed file — fails.
const ALLOW_MAX = {
  "cli/vs.mjs": 3,
  "runner/runner.mjs": 2,
  "server/hooks/agent-duties.ts": 7,
  "server/identity.mjs": 1,
  "server/interruptible-work.mjs": 3,
  "server/legacy-profile-roles.mjs": 3,
  "server/profile-aliases.mjs": 1,
  "server/profiles.mjs": 3,
  "server/provider-failover.mjs": 17,
  "server/provider-registry.mjs": 9,
  "server/route-override.mjs": 1,
  "server/watch-sets.mjs": 2,
};
const NAMES = /(Check - Haiku|Pre-check - Flash|Review - Sonnet)/g;
test("ratchet: legacy names stay within per-file occurrence caps", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const over = [];
  const counts = new Map();
  for (const dir of ["server", "runner", "cli", "scripts"]) {
    const walk = (d) => {
      for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
        const rel = `${d}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== "node_modules") walk(rel); continue; }
        if (!/\.(mjs|js|ts|sh)$/.test(e.name) || /\.test\./.test(e.name)) continue;
        const hits = [...fs.readFileSync(path.join(root, rel), "utf8").matchAll(NAMES)].length;
        counts.set(rel, hits);
        const cap = ALLOW_MAX[rel] ?? 0;
        if (hits > cap) over.push(`${rel}: ${hits} > ${cap}`);
      }
    };
    walk(dir);
  }
  assert.deepEqual(over, []);
  const zeroOrMissing = Object.entries(ALLOW_MAX)
    .filter(([rel, cap]) => cap <= 0 || !(counts.get(rel) > 0))
    .map(([rel]) => rel);
  assert.deepEqual(zeroOrMissing, [], "ALLOW_MAX must not carry 0-hit or non-walked entries");
});
