import assert from "node:assert/strict";
import test from "node:test";
import { runnerSpawnRequest } from "../src/spawn-env.ts";

test("team spawn forwards thinkingOptionId across providers", () => {
  for (const [provider, model, effort] of [
    ["antigravity-cli", "gemini-4-carbon", "low"],
    ["codex", "gpt-6.2-sol", "xhigh"],
    ["claude", "claude-opus-5-5", "high"],
    ["opencode", "opencode-go/qwen4-max", "medium"],
  ]) {
    const { config } = runnerSpawnRequest({ provider, model, thinkingOptionId: effort });
    assert.equal(config.provider, provider);
    assert.equal(config.model, model);
    assert.equal(config.thinkingOptionId, effort, provider);
  }
});

test("team spawn leaves the provider default when no thinking option is selected", () => {
  for (const thinkingOptionId of [undefined, null, ""]) {
    const { config } = runnerSpawnRequest({ provider: "codex", thinkingOptionId });
    assert.equal(Object.hasOwn(config, "thinkingOptionId"), false);
  }
});
