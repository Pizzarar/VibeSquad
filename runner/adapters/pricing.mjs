// Keep list prices independent of the provider registry so it can rank ties at startup.
import { localRouteOf } from '../../server/provider-registry.mjs';
import { listPriceFor } from './list-prices.mjs';
export { MODEL_PRICES, validateModelPrices, normalizeModelId, pickTier } from './list-prices.mjs';

/** B6: model ids on a local route (registry LOCAL_MODEL_ROUTES: "ollama/<tag>") run on the owner's machine: price 0. */
const LOCAL_PRICE = Object.freeze({ input: 0, output: 0, cachedRead: 0 });

export function priceFor(model, atMs = Date.now()) {
  // B6: before the provider prefix is stripped (normalizeModelId), so "ollama/qwen3-coder:30b" is local, not "qwen3-coder".
  if (localRouteOf(model)) return { ...LOCAL_PRICE };
  return listPriceFor(model, atMs);
}

/** USD for one turn, or null when the model has no price. `inputTokens` is the whole prompt (fresh + cache read + cache write); cache writes bill at the input rate. */
export function estimateCostUsd(model, { inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, cachedWriteTokens = 0 } = {}, atMs) {
  const p = priceFor(model, atMs);
  if (!p) return null;
  const read = Math.min(cachedReadTokens, inputTokens);
  const fresh = Math.max(0, inputTokens - read);
  // ACP sums input across calls in a turn. Applying a per-request threshold
  // to that sum can overstate the 2x charge, conservative for budget enforcement.
  const multiplier = inputTokens >= p.doubleFrom ? 2 : 1;
  return multiplier * (fresh * p.input + read * (p.cachedRead ?? p.input) + outputTokens * p.output) / 1e6;
}
