// Per-model price table (USD per 1M tokens) so ACP adapters can put a costUsd on turn_done like the claude adapter does.
// Dated 2026-11-07, LIST-PRICE ESTIMATES (not read from any provider API): verify against the provider's pricing page
// when a number matters. Keys match by longest prefix after stripping an effort suffix and any provider/vendor prefix.
// Entries may be a flat { input, output, cachedRead } or a list of { from?: ISO date, input, output, cachedRead } tiers.
// Unknown model -> no price -> callers omit costUsd (never write 0).

export const MODEL_PRICES = {
  // MODEL_RESEARCH_1213B §4: list price equivalents for Go, whose registry rows use the flat plan.
  'deepseek-v4.1-flash': { input: 0.15, output: 0.60, cachedRead: 0.003 },
  'kimi-k3.1-pro': { input: 2, output: 10, cachedRead: 0.20 },
  'glm-5.3': { input: 1.40, output: 4.40, cachedRead: 0.26 },
  'glm-5.3-flash': { input: 0.15, output: 0.50, cachedRead: 0.03 },
  'minimax-m3': { input: 0.30, output: 1.20, cachedRead: 0.06 },
  // MODEL_RESEARCH_1213B §2: this plan's rates differ from direct API rates.
  'opencode-go/deepseek-v4-pro': { input: 0.66, output: 1.98, cachedRead: 0.022 },
  'deepseek-v4-pro': { input: 0.55, output: 2.2, cachedRead: 0.055 },
  'deepseek-v4-flash': { input: 0.14, output: 0.28, cachedRead: 0.014 },
  'deepseek-flash': { input: 0.14, output: 0.28, cachedRead: 0.014 },
  'gemini-4-argon': { input: 2, output: 12, cachedRead: 0.2 }, // retired by N1; kept so old runs still price
  'gemini-4-neon': { input: 3, output: 15, cachedRead: 0.15 }, // N1 2026-11-21: launch list price (secondary sources, 11-18)
  'gemini-helium': { input: 1.5, output: 7.5, cachedRead: 0.075 }, // MODEL_RESEARCH_1218B, secondary list-price evidence
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cachedRead: 0.075 },
  // usa-71 2026-11-27: intro -> GA list prices (secondary sources: apidog.com, braindetox.kr, aipricing.guru; Google page unconfirmed); thinking bills as output (already folded into outputTokens by parseAcpUsage)
  'gemini-4-carbon': [
    { input: 2, output: 10, cachedRead: 0.1 },
    { from: '2026-12-01T00:00:00Z', input: 4, output: 20, cachedRead: 0.2 },
  ],
  // B5 idea-2233 2026-12-11: GPT-5 family LIST-PRICE ESTIMATE, one prefix row (matches gpt-5, gpt-5-*, gpt-5.x) for every gpt-5.x id (5.4/5.5/...): GPT-5 launch rates
  // $1.25 in / $10 out / $0.125 cached per 1M. Source: https://openai.com/api/pricing/ (not re-read for 5.4+; refine per id when it matters).
  // gpt-5-mini / gpt-5-nano launch rates (longest prefix wins over 'gpt-5'): https://openai.com/api/pricing/ (GPT-5 launch, 2025-08-07)
  // MODEL_RESEARCH_1213: OpenAI API pricing, standard context tier.
  'gpt-6.2-sol': { input: 2, output: 10, cachedRead: 0.1 },
  'gpt-6.1-sol': { input: 2, output: 10, cachedRead: 0.1 },
  'gpt-6.1-terra': { input: 1, output: 5, cachedRead: 0.05 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cachedRead: 0.01 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cachedRead: 0.02 },
  'gpt-6.2-astra': { input: 8, output: 40, cachedRead: 0.40 },
  'gpt-6.3-astra': { input: 8, output: 40, cachedRead: 0.40 },
  // Claude turns report their own cost. These list prices also cover comparisons and ACP estimates.
  'claude-fable-5-1': { input: 10, output: 50, cachedRead: 0.25 }, // MODEL_RESEARCH_1213: Anthropic API pricing
  'claude-fable-5-2': { input: 8, output: 40, cachedRead: 0.2 },
  'gpt-5-mini': { input: 0.25, output: 2, cachedRead: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cachedRead: 0.005 },
  'gpt-5': { input: 1.25, output: 10, cachedRead: 0.125 },
  'gemini-3.8-flash': { input: 0.5, output: 3, cachedRead: 0.05 },
  // Global API, USD/M tokens. Keep the account prefix so Go pricing stays separate.
  // https://docs.grok.com/developers/pricing and /developers/models/<id> for the hidden 4.20 variants.
  'xai/grok-4.20-0309-non-reasoning': { input: 1.25, cachedRead: 0.20, output: 2.50, doubleFrom: 200000 },
  'xai/grok-4.20-0309-reasoning': { input: 1.25, cachedRead: 0.20, output: 2.50, doubleFrom: 200000 },
  'xai/grok-4.20-multi-agent-0309': { input: 1.25, cachedRead: 0.20, output: 2.50, doubleFrom: 200000 },
  'xai/grok-4.3': { input: 1.25, cachedRead: 0.20, output: 2.50, doubleFrom: 200000 },
  'xai/grok-4.5': { input: 2, cachedRead: 0.30, output: 6, doubleFrom: 200000 },
  'xai/grok-4.6': { input: 2, cachedRead: 0.50, output: 6, doubleFrom: 200000 },
  'xai/grok-4.7': { input: 2, cachedRead: 0.50, output: 6, doubleFrom: 200000 },
  // B6 2026-12-11: Qwen / Llama hosted on opencode, LIST-PRICE ESTIMATES (not re-read live; no spend until the plan's Open item
  // is answered). qwen3-coder-plus: first input tier (<=32K): https://openrouter.ai/qwen/qwen3-coder-plus
  'qwen3-coder-plus': { input: 1, output: 5, cachedRead: 0.1 },
  // llama-4-maverick: https://openrouter.ai/meta-llama/llama-4-maverick (lowest listed host; no cache discount listed)
  'llama-4-maverick': { input: 0.15, output: 0.6 },
};

export function validateModelPrices(prices = MODEL_PRICES) {
  const badKeys = [];
  for (const [key, entry] of Object.entries(prices)) {
    const tiers = Array.isArray(entry) ? entry : [entry];
    for (const tier of tiers) {
      if (tier && tier.from != null) {
        if (Number.isNaN(Date.parse(tier.from))) {
          console.error(`Invalid 'from' date for ${key}: ${tier.from}`);
          badKeys.push(key);
          delete prices[key];
          break;
        }
      }
    }
  }
  return badKeys;
}

validateModelPrices(MODEL_PRICES);

function withoutEffort(model) {
  // Strip effort first so "openai/gpt-6.2-sol/medium" keeps the model when the vendor path is removed.
  return String(model ?? '').toLowerCase()
    .replace(/(?:[-/](?:minimal|low|medium|high|max|xhigh|ultra|persistent|thinking)|\[(?:minimal|low|medium|high|max|xhigh|ultra|persistent|thinking)\])$/, '');
}

export function normalizeModelId(model) {
  return withoutEffort(model).replace(/^.*\//, '');
}

export function pickTier(entry, atMs) {
  if (!entry) return null;
  let tier = entry;
  if (Array.isArray(entry)) {
    const ts = atMs == null ? Date.now() : typeof atMs === 'string' ? Date.parse(atMs) : Number(atMs);
    let best = null;
    let bestFrom = -Infinity;
    for (const t of entry) {
      const from = t.from == null ? -Infinity : Date.parse(t.from);
      if (from <= ts && (best === null || from >= bestFrom)) { best = t; bestFrom = from; }
    }
    tier = best;
  }
  if (!tier) return null;
  const { from: _from, ...rest } = tier;
  if ('cachedRead' in rest && rest.cachedRead === undefined) {
    delete rest.cachedRead;
  }
  return rest;
}

export function listPriceFor(model, atMs = Date.now(), { exact = false } = {}) {
  const full = String(model ?? "").toLowerCase();
  // An explicit suffixed row wins before effort normalization falls back to the base model.
  if (Object.hasOwn(MODEL_PRICES, full)) return pickTier(MODEL_PRICES[full], atMs);
  const base = withoutEffort(full);
  if (Object.hasOwn(MODEL_PRICES, base)) return pickTier(MODEL_PRICES[base], atMs);
  if (exact) return null; // Metered accounts cannot borrow another provider’s bare model price.
  const id = normalizeModelId(model);
  if (!id) return null;
  const key = Object.keys(MODEL_PRICES).filter((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}.`)).sort((a, b) => b.length - a.length)[0];
  return key ? pickTier(MODEL_PRICES[key], atMs) : null;
}
