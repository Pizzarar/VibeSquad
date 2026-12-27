import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CODEX_LISTED_FALLBACK, codexListedModels, parseCodexModelsCache } from '../server/codex-models.mjs';
import { buildCatalog } from '../server/providers-catalog.mjs';
import { estimateCostUsd, MODEL_PRICES, normalizeModelId, priceFor } from '../runner/adapters/pricing.mjs';

const CACHE = JSON.stringify({ models: [
  { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
  { slug: 'gpt-5.6-sol', display_name: 'old', visibility: 'hide' },
  { slug: 'gpt-reserve', visibility: 'hide' },
  { slug: 'gpt-6-luna', visibility: 'list' },
  { slug: 'gpt-6-luna', visibility: 'list' },
  { slug: 'bad id', visibility: 'list' },
] });
const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'codex-models-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('parseCodexModelsCache keeps visibility=list only, deduped, labelled', () => {
  assert.deepEqual(parseCodexModelsCache(CACHE), [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-6-luna', label: 'gpt-6-luna' }]);
  assert.deepEqual(parseCodexModelsCache('not json'), []);
  assert.deepEqual(parseCodexModelsCache('{}'), []);
});

test('parseCodexModelsCache skips oversized ids and truncates labels at 128 characters', () => {
  const id = 'a'.repeat(128);
  const label = 'b'.repeat(128);
  const cache = JSON.stringify({ models: [
    { slug: id + 'x', visibility: 'list' },
    { slug: id, display_name: label + 'x', visibility: 'list' },
  ] });
  assert.deepEqual(parseCodexModelsCache(cache), [{ id, label }]);
});

test('codexListedModels accepts 2 MiB and falls back above it, even for valid JSON', () => {
  const path = join(dir, 'size.json');
  const limit = CACHE.padEnd(2 * 1024 * 1024);
  writeFileSync(path, limit);
  assert.equal(codexListedModels({ path }).source, 'codex cache');
  writeFileSync(path, limit + ' ');
  const fallback = { source: 'fallback', models: CODEX_LISTED_FALLBACK.map(id => ({ id, label: id })) };
  assert.deepEqual(codexListedModels({ path }), fallback);
  assert.deepEqual(codexListedModels({ path }), fallback);
  writeFileSync(path, CACHE);
  assert.equal(codexListedModels({ path }).source, 'codex cache');
});

test('codexListedModels reads the file, falls back when missing/unreadable/empty', () => {
  const f = join(dir, 'models_cache.json');
  writeFileSync(f, CACHE);
  const a = codexListedModels({ path: f });
  assert.equal(a.source, 'codex cache');
  assert.deepEqual(a.models.map((m) => m.id), ['gpt-6.2-sol', 'gpt-6-luna']);
  assert.equal(codexListedModels({ path: join(dir, 'nope.json') }).source, 'fallback');
  writeFileSync(f, '{broken');
  assert.deepEqual(codexListedModels({ path: f }).models.map((m) => m.id), [...CODEX_LISTED_FALLBACK]);
  writeFileSync(f, JSON.stringify({ models: [{ slug: 'x', visibility: 'hide' }] }) + ' ');
  assert.equal(codexListedModels({ path: f }).source, 'fallback');
});

test('catalog codex models come from the cache file; hidden gpt-5.6 not listed; no gpt-4o', () => {
  const f = join(dir, 'c2.json');
  writeFileSync(f, CACHE);
  const c = buildCatalog({ home: dir, probes: [{ provider: 'codex', available: true }], codexCachePath: f });
  const ids = c.codex.models.map((m) => m.id);
  assert.ok(ids.includes('gpt-6.2-sol') && ids.includes('gpt-6-luna'));
  assert.ok(!ids.includes('gpt-5.6-sol') && !ids.includes('gpt-4o'));
  const fb = buildCatalog({ home: dir, probes: [], codexCachePath: join(dir, 'missing.json') });
  assert.ok(fb.codex.models.some((m) => m.id === 'gpt-6.3-astra'));
});

test('pricing: sourced rows use list prices and unknown GPT-6 models stay unpriced', () => {
  assert.deepEqual([priceFor('gpt-6.2-sol').input, priceFor('gpt-6.2-sol').output], [2, 10]);
  assert.deepEqual(priceFor('gpt-6.2-astra'), { input: 8, output: 40, cachedRead: 0.40 });
  assert.deepEqual(priceFor('gpt-6.3-astra'), { input: 8, output: 40, cachedRead: 0.40 });
  assert.deepEqual(priceFor('gpt-6.1-terra'), { input: 1, output: 5, cachedRead: 0.05 });
  assert.deepEqual(priceFor('gpt-6-luna'), { input: 0.1, output: 0.5, cachedRead: 0.01 });
  assert.deepEqual(priceFor('gpt-5.6-luna'), { input: 0.2, output: 1.2, cachedRead: 0.02 });
  assert.deepEqual(priceFor('claude-fable-5-1'), { input: 10, output: 50, cachedRead: 0.25 });
  assert.deepEqual([priceFor('claude-fable-5-2').input, priceFor('claude-fable-5-2').output], [8, 40]);
  assert.equal(priceFor('gpt-6-sol'), null);
  assert.equal(priceFor('gpt-5.4').input, 1.25);
});

test('pricing resolves dash effort variants and keeps unknown models unpriced', () => {
  for (const [id, base] of [
    ['gpt-6.2-sol-medium', 'gpt-6.2-sol'],
    ['gemini-4-neon-high', 'gemini-4-neon'],
    ['gpt-6.3-astra-high', 'gpt-6.3-astra'],
  ]) {
    assert.deepEqual(priceFor(id), priceFor(base), id);
  }
  assert.equal(priceFor('unknown-model-high'), null);
});

test('pricing prefers an exact effort-suffixed row over the base model row', () => {
  MODEL_PRICES['test-effort-model'] = { input: 1, output: 2, cachedRead: 0.1 };
  MODEL_PRICES['test-effort-model-medium'] = { input: 3, output: 4, cachedRead: 0.3 };
  try {
    assert.deepEqual(priceFor('test-effort-model-medium'), { input: 3, output: 4, cachedRead: 0.3 });
    assert.deepEqual(priceFor('test-effort-model-high'), { input: 1, output: 2, cachedRead: 0.1 });
  } finally {
    delete MODEL_PRICES['test-effort-model'];
    delete MODEL_PRICES['test-effort-model-medium'];
  }
});

test('pricing resolves Codex effort variants and keeps unknown models unpriced', () => {
  assert.deepEqual(priceFor('gpt-6.2-sol[medium]'), priceFor('gpt-6.2-sol'));
  for (const effort of ['minimal', 'low', 'medium', 'high', 'max', 'xhigh']) {
    for (const suffix of [`[${effort}]`, `-${effort}`]) {
      const id = `gpt-6.3-astra${suffix}`;
      assert.equal(normalizeModelId(id), 'gpt-6.3-astra');
      assert.deepEqual(priceFor(id), priceFor('gpt-6.3-astra'));
    }
  }
  assert.equal(estimateCostUsd('gpt-6.3-astra[max]', { inputTokens: 1e6 }), 8);
  assert.equal(estimateCostUsd('gpt-6.3-astra[max]', { inputTokens: 1e6, cachedReadTokens: 1e6 }), 0.40);
  assert.equal(priceFor('gpt-6.2-terra[medium]'), null);
  assert.equal(estimateCostUsd('gpt-6.2-terra[medium]', { inputTokens: 1e6 }), null);
});

test('pricing resolves every effort the codex catalog advertises (usa-102)', () => {
  // codex `codex debug models` lists low..xhigh, max, ultra, persistent for the GPT-6.x family, in both id forms.
  for (const id of ['gpt-6.2-sol[medium]', 'gpt-6.2-sol[ultra]', 'gpt-6.2-sol-persistent', 'gpt-6.2-sol-max']) {
    assert.equal(normalizeModelId(id), 'gpt-6.2-sol', id);
    assert.deepEqual(priceFor(id), priceFor('gpt-6.2-sol'), id);
  }
  for (const effort of ['minimal', 'low', 'medium', 'high', 'max', 'xhigh', 'ultra', 'persistent']) {
    for (const suffix of [`[${effort}]`, `-${effort}`]) {
      const id = `gpt-6.3-astra${suffix}`;
      assert.equal(normalizeModelId(id), 'gpt-6.3-astra', id);
      assert.deepEqual(priceFor(id), priceFor('gpt-6.3-astra'), id);
    }
  }
  assert.equal(estimateCostUsd('gpt-6.2-sol[ultra]', { inputTokens: 1e6 }), 2);
  assert.equal(estimateCostUsd('gpt-6.2-sol-persistent', { inputTokens: 1e6, cachedReadTokens: 1e6 }), 0.1);
});

test('pricing resolves Gemini Hydrogen low and xhigh to the same rates', () => {
  const expected = { input: 1.5, output: 7.5, cachedRead: 0.075 };
  for (const id of ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-xhigh']) {
    assert.equal(normalizeModelId(id), 'gemini-4-hydrogen');
    assert.deepEqual(priceFor(id), expected);
  }
});

test('idea-3086: parseCodexModelsCache and buildCatalog preserve per-model supported_reasoning_levels as thinkingOptions', () => {
  const cacheWithEfforts = JSON.stringify({
    models: [
      {
        slug: 'gpt-6.3-astra',
        display_name: 'GPT-6.3-Astra',
        visibility: 'list',
        supported_reasoning_levels: [
          { effort: 'low', description: 'fast' },
          { effort: 'medium', description: 'balanced' },
          { effort: 'high', description: 'deep' },
          { effort: 'xhigh', description: 'max' },
          { effort: 'high', description: 'dup' },
        ],
      },
      { slug: 'gpt-6-luna', visibility: 'list' },
    ],
  });
  const parsed = parseCodexModelsCache(cacheWithEfforts);
  assert.deepEqual(parsed, [
    {
      id: 'gpt-6.3-astra',
      label: 'GPT-6.3-Astra',
      thinkingOptions: [
        { id: 'low', label: 'low' },
        { id: 'medium', label: 'medium' },
        { id: 'high', label: 'high' },
        { id: 'xhigh', label: 'xhigh' },
      ],
    },
    { id: 'gpt-6-luna', label: 'gpt-6-luna' },
  ]);
  const f = join(dir, 'efforts.json');
  writeFileSync(f, cacheWithEfforts);
  const c = buildCatalog({ home: dir, probes: [{ provider: 'codex', available: true }], codexCachePath: f });
  const astra = c.codex.models.find((m) => m.id === 'gpt-6.3-astra');
  assert.deepEqual(astra?.thinkingOptions?.map((o) => o.id), ['low', 'medium', 'high', 'xhigh']);
});
