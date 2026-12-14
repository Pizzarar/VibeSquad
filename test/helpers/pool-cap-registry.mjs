import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// These pools have retired rows in production. Give the pins used by the
// cap tests a trial window before the registry builds its frozen indexes.
export async function loadPoolCapRegistry() {
  const keys = ["DEEPSEEK_TOP_MODEL", "QWEN_MID_MODEL", "LLAMA_MID_MODEL", "LLAMA_LOCAL_MODEL"];
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== new URL("../../server/provider-registry.mjs", import.meta.url).href) return result;
      let source = String(result.source);
      for (const key of keys) {
        source = source.replace(
          new RegExp(`(key: "${key}",[^\n]*?status: )"off"`),
          '$1"trial"',
        );
      }
      return { ...result, source };
    },
  });
  try {
    const registry = await import("../../server/provider-registry.mjs");
    for (const key of keys) assert.equal(registry.modelRowByKey(key)?.status, "trial", key);
    return registry;
  } finally {
    hook.deregister();
  }
}
