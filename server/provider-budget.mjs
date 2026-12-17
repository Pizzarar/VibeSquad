import { listPriceFor } from "../runner/adapters/list-prices.mjs";
import { join } from "node:path";
import { ROUTE_POOLS, normalizeProviderFamily, poolOfRun } from "./provider-registry.mjs";
import { readJsonFileWithBom, vibesquadHome } from "./user-settings.mjs";

export const MAX_MONTHLY_USD = 10_000;
const metered = Object.entries(ROUTE_POOLS).filter(([, route]) => route.budgetRequired);

// The owner config endpoint knows only the requested model. Match it against
// each metered runner there. The runner itself always checks the actual pair.
export function budgetPool(provider, model) {
  const family = normalizeProviderFamily(provider);
  return metered.find(([pool, route]) => family === pool ||
    ((!family || family === route.runner) && poolOfRun(route.runner, model) === pool))?.[0];
}

// Meter the actual launch and every subsequent prompt. Only metered routes
// load the usage fold in the runner, and no admission caches a budget decision.
export async function checkPoolBudget(pool, home = vibesquadHome(), model) {
  if (!ROUTE_POOLS[pool]?.budgetRequired) return "";
  const refuse = (reason, advice = "Check usage and the monthly limit (vs provider budget set " + pool + " <usd>).") => {
    throw Object.assign(new Error(reason + " for " + pool + ". " + advice),
      { status: 403, code: "PROVIDER_BUDGET_REFUSED", reason, spawnRefused: true });
  };
  if (model !== undefined && !listPriceFor(model, Date.now(), { exact: true }))
    return refuse("xai-model-unpriced", "Choose a model with a listed price.");
  const file = process.env.VIBESQUAD_PROFILES_PATH || join(home, "profiles.json");
  const { value } = readJsonFileWithBom(file, { fallback: null, rewriteBom: false });
  const limit = value?.providers?.budgets?.[pool]?.usdMonth;
  if (!Number.isFinite(limit) || limit <= 0 || limit > MAX_MONTHLY_USD) return refuse("xai-no-budget");
  let spent;
  try {
    const { monthlyPoolSpend } = await import("./providers-catalog.mjs");
    spent = await monthlyPoolSpend(home, pool);
  } catch (err) {
    return refuse(err?.code === "UNPRICED_TURN" ? "xai-spend-unknown" : "xai-usage-unavailable");
  }
  // Allow for floating point error when adding fractional-dollar turns.
  const ratio = spent / limit + 1e-12;
  if (ratio >= 1) return refuse("xai-budget-exhausted");
  return ratio >= 0.8 ? "budget-warning=" + Math.floor(ratio * 100) + "% spentUsd=" + spent + " usdMonth=" + limit : "";
}
