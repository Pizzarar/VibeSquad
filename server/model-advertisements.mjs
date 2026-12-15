// Shared by the asynchronous CLI probe and synchronous spawn routing.
export const modelProbeCache = new Map();

/** Last good nonempty model list per provider. Reading it never starts a CLI. */
export function cachedModelLists() {
  const out = {};
  for (const [provider, probe] of modelProbeCache) {
    if (probe.value?.models?.length) out[provider] = probe.value;
  }
  return out;
}
