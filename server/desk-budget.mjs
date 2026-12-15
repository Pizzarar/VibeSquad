import { SPEND_DIMENSIONS } from "./credit-guard.mjs";
import { studioConfigWithEnv } from "./studio-allocator.mjs";

const amount = value => Number.isFinite(value) && value >= 0;
const capKeys = Object.values(SPEND_DIMENSIONS);
const spendKeys = ["usd", "units", "tokens", "minutes"];

function trackedAmounts(value, keys) {
  const amounts = Object.fromEntries(keys.filter(key => amount(value?.[key])).map(key => [key, value[key]]));
  return Object.keys(amounts).length ? amounts : null;
}

export function trackedCap(value) {
  return trackedAmounts(amount(value) ? { maxUsd: value } : value, capKeys);
}

export function capLabel(cap) {
  return spendKeys.filter(key => Object.hasOwn(cap, SPEND_DIMENSIONS[key]))
    .map(key => cap[SPEND_DIMENSIONS[key]] + " " + (key === "usd" ? "USD" : key)).join(" · ");
}

function money(value) {
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function formatAmount(key, value) {
  return key === "usd" ? money(value) : value.toLocaleString("en-US") + " " + key;
}

function liveCapLabel(cap) {
  return spendKeys.filter(key => Object.hasOwn(cap, SPEND_DIMENSIONS[key]))
    .map(key => formatAmount(key, cap[SPEND_DIMENSIONS[key]])).join(" · ");
}

function spentLabel(spend, cap) {
  // The allocator initializes all counters to zero on the first recorded spend.
  const recorded = spendKeys.filter(key => Object.hasOwn(spend, key));
  const shown = recorded.filter(key => spend[key] > 0 || Object.hasOwn(cap ?? {}, SPEND_DIMENSIONS[key]));
  return (shown.length ? shown : recorded.slice(0, 1)).map(key => formatAmount(key, spend[key])).join(" · ");
}

export function studioBudgetLabel(state, { env = process.env } = {}) {
  const config = studioConfigWithEnv(state.config, env);
  const cap = trackedCap(config.spendingLimit) ?? trackedCap(config.spendCapUsd);
  const spend = trackedAmounts(state.spend, spendKeys);
  return [
    spend && "Studio spent " + spentLabel(spend, cap),
    cap && "Studio cap " + liveCapLabel(cap),
  ].filter(Boolean).join(" · ") || null;
}

export function projectBudget(state, project, opts = {}) {
  const key = project.toLowerCase();
  const saved = Object.hasOwn(state.projects ?? {}, key) ? state.projects[key] : null;
  const config = studioConfigWithEnv(state.config, opts.env ?? process.env);
  const projectCap = trackedCap(saved?.spendingLimit) ?? trackedCap(config.projectSpendingLimit) ??
    trackedCap(config.projectSpendCapUsd);
  const studioCap = trackedCap(config.spendingLimit) ?? trackedCap(config.spendCapUsd);
  const legacyCap = trackedCap(saved?.spendCap);
  const cap = projectCap ?? studioCap ?? legacyCap;
  const shared = cap !== null && cap === studioCap;
  const spend = trackedAmounts(saved?.spend, spendKeys);
  const capText = cap && (shared ? "Studio cap " : "Cap ") + liveCapLabel(cap);
  const spendText = spend && spentLabel(spend, shared ? null : cap);
  const spendLabel = spendText ? (shared ? "Project spent " : "Spent ") + spendText : "";
  return {
    cap, spend, spendLabel,
    capLabel: cap === legacyCap && cap !== null ? capLabel(cap) : capText,
    label: [capText, spendLabel].filter(Boolean).join(" · "),
  };
}
