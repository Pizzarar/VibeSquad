// U4b: quiet tools (sidebar, chat pane, team top bar) on flat P0 with a calm spray-gradient wash, both themes.
// Guards: tokens + rules exist in both themes, one UI font, selector scope + specificity (the shared tool-surface rules must not
// beat the quiet sidebar buttons, and the scope must reach the hub), U3 world art untouched, static P0 contrast at every stop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const U4_START = css.indexOf('U4b: quiet tools, loud world');
assert.ok(U4_START > 0, 'U4b block missing');
const U2_START = css.indexOf('Desk Psycho U2: cross-squad'); // Psycho Needs-you spine chrome is appended after U4b and owns its own fonts
const u4 = css.slice(U4_START, U2_START > U4_START ? U2_START : undefined);
const u3 = css.slice(0, U4_START);

// ---- tiny CSS helpers ----
const rules = (src) => {
  const clean = src.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length)); // keep offsets
  const out = []; const re = /([^{}]+)\{([^{}]*)\}/g; let m;
  // The idea-255 cut scopes Psycho-only rules off Normal with zero-specificity `:where(... [data-vibe="boring"])` prefixes; strip them so
  // the selectors read (and compare) as the pre-cut text. They add no specificity, so the guards below are unchanged by them.
  const unscope = (s) => s.replace(/:where\(html:not\(\[data-vibe="boring"\]\)\) ?/g, '').replace(/:where\(:not\(\[data-vibe="boring"\]\)\)/g, '');
  while ((m = re.exec(clean))) out.push({ sel: unscope(m[1].trim()), body: m[2], at: m.index });
  return out;
};
const u4rules = rules(u4);

// selector specificity [ids, classes/attrs/pseudo-classes, types]; :is/:not/:has take the max argument, :where is 0
function splitTop(s, sep = ',') {
  const out = []; let d = 0, cur = '';
  for (const ch of s) { if (ch === '(' || ch === '[') d++; if (ch === ')' || ch === ']') d--; if (ch === sep && d === 0) { out.push(cur); cur = ''; } else cur += ch; }
  out.push(cur); return out.map((x) => x.trim()).filter(Boolean);
}
function spec(sel) {
  let a = 0, b = 0, c = 0, i = 0;
  const add = (s) => { a += s[0]; b += s[1]; c += s[2]; };
  const max = (list) => list.map(spec).reduce((m, s) => (s[0] - m[0] || s[1] - m[1] || s[2] - m[2] > 0 ? s : m), [0, 0, 0]);
  const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  while (i < sel.length) {
    const ch = sel[i];
    if (ch === '#') { a++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
    else if (ch === '.') { b++; i++; while (/[\w-]/.test(sel[i] || '')) i++; }
    else if (ch === '[') { b++; i = sel.indexOf(']', i) + 1; }
    else if (ch === ':') {
      const pe = sel[i + 1] === ':'; i += pe ? 2 : 1; let name = ''; while (/[\w-]/.test(sel[i] || '')) name += sel[i++];
      if (sel[i] === '(') {
        let d = 0, j = i; do { if (sel[j] === '(') d++; if (sel[j] === ')') d--; j++; } while (d && j < sel.length);
        const inner = sel.slice(i + 1, j - 1); i = j;
        if (name === 'where') continue;
        if (['is', 'not', 'has', 'matches'].includes(name)) { let best = [0, 0, 0]; for (const s of splitTop(inner)) { const x = spec(s); if (cmp(x, best) > 0) best = x; } add(best); }
        else b++;
      } else if (pe) c++; else b++;
    }
    else if (/[\w*]/.test(ch)) { let name = ''; while (/[\w*-]/.test(sel[i] || '')) name += sel[i++]; if (name !== '*') c++; }
    else i++;
  }
  return [a, b, c];
}
const cmpSpec = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
const specOfList = (sel) => splitTop(sel).map(spec).reduce((m, s) => (cmpSpec(s, m) > 0 ? s : m), [0, 0, 0]);

// ---- tokens ----
test('U4b tokens exist and the light theme only swaps the edge and on-fill ink', () => {
  assert.match(css, /:root\s*\{\s*\n\s*--u4-edge: var\(--violet\);/);
  assert.match(css, /--u4-ramp: linear-gradient\(180deg, var\(--bg\) 0%, var\(--panel\) 52%, var\(--panel-hi\) 100%\);/);
  assert.match(css, /--u4-wash:[\s\S]*?violet\) 14%[\s\S]*?hot-pink\) 9%[\s\S]*?linear-gradient\(180deg, var\(--bg\) 0%, var\(--panel\) 100%\);/);
  assert.match(css, /:root\[data-theme="light"\]\s*\{\s*--u4-edge: var\(--muted\); --u4-on-fill: var\(--marble\); \}/);
});

test('body, sidebar and chat pane use the wash/ramp (no U3 stars, grain or url() art) in both themes', () => {
  const body = u4rules.find((r) => r.sel === 'body, :root[data-theme="light"] body');
  assert.ok(body && /var\(--u4-wash\)/.test(body.body), 'body wash');
  assert.ok(!/stars|url\(/.test(body.body), 'no stars/url on body');
  // M2: the light-theme selector ties (and by source order beats) the U3 stars rule `:root[data-theme="light"] body`
  assert.ok(cmpSpec(specOfList('body, :root[data-theme="light"] body'), specOfList(':root[data-theme="light"] body')) >= 0, 'body wash outranks the U3 stars rule in light');
  const side = u4rules.find((r) => r.sel === '.sidebar');
  assert.ok(side && /var\(--u4-ramp\)/.test(side.body));
  const pane = u4rules.find((r) => r.sel === '.agent-panes:not(:has(.sky-zones))');
  assert.ok(pane && /var\(--u4-wash\)/.test(pane.body) && /border-image: none/.test(pane.body));
  // theme-independent: the wash is built from theme tokens only, no per-theme override needed
  assert.ok(!/data-theme/.test(body.body + side.body + pane.body));
});

test('one UI font: everything in the tool surfaces is --mono (brand block, terminals, diagrams exempt)', () => {
  const stripped = u4.replace(/\/\*[\s\S]*?\*\//g, '');
  const fam = u4rules.filter((r) => /font-family\s*:/.test(r.body));
  assert.equal(fam.length, 1, 'exactly one font-family rule in U4b');
  const r = fam[0];
  assert.match(r.sel, /^:is\(\.sidebar, \.agent-panes:not\(:has\(\.sky-zones\)\), \.sky-crt-body, \.pin-focus-bar\) :not\(/);
  assert.match(r.body, /font-family:\s*var\(--mono\)\s*!important/);
  for (const ex of ['.brand-text', '.brand-text *', '.xterm', 'svg', '.sky-static-text']) assert.ok(r.sel.includes(ex), `exempts ${ex}`);
  assert.doesNotMatch(stripped, /var\(--(arcade|display)\)/);
  // --arcade / --display stay defined for the floor, sky and brand (not aliased globally)
  assert.match(css, /--arcade: "Silkscreen"/);
  assert.match(css, /--display: "Pixelify Sans"/);
  assert.ok(!/--(arcade|display)\s*:\s*var\(--mono\)/.test(css));
  // every arcade/display rule outside U4b that targets a tool surface is overridden by the !important scope above
  assert.ok(cmpSpec(specOfList(r.sel), [0, 1, 0]) >= 0);
});

test('U4b surfaces carry no U3 painted layers (only the --u3-px kit pixel is referenced)', () => {
  const used = new Set([...u4.matchAll(/var\((--u3-[\w-]+)\)/g)].map((m) => m[1]));
  const allowed = new Set(['--u3-px', '--u3-ink-text', '--u3-lt-text']); // kit pixel + flat ink text colours (V1b-2 contrast rows); painted layers stay banned
  assert.deepEqual([...used].filter((v) => !allowed.has(v)), []);
  assert.doesNotMatch(u4.replace(/\/\*[\s\S]*?\*\//g, ''), /border-image(?:-source)?:\s*(?!none)\S/);
  assert.doesNotMatch(u4.replace(/\/\*[\s\S]*?\*\//g, ''), /url\(/);
});

// ---- scope + specificity ----
test('scope reaches every chat pane and top bar (hub, .app.focus, .app.with-panes) and never needs .app.pin-focus', () => {
  assert.doesNotMatch(u4, /\.app\.pin-focus/);
  assert.match(u4, /:is\(\.sidebar, \.agent-panes:not\(:has\(\.sky-zones\)\), \.sky-crt-body, \.pin-focus-bar\)/);
  assert.ok(u4rules.some((r) => /^\.pin-focus-bar\b/.test(r.sel)), 'direct .pin-focus-bar rules');
  // U3 pane painting only survives on the sky-zone (world) pane; the old strip/bar/select overrides for the chat bar are gone
  assert.match(u3, /\.app\.pin-focus > \.agent-panes:has\(\.sky-zones\)\s*\{/);
  assert.doesNotMatch(u3, /\.app\.pin-focus > \.agent-panes\s*\{/);
  assert.doesNotMatch(u3, /\.pin-focus-bar :is\(select, input\)\s*\{[^}]*u3-lt-text/);
  assert.doesNotMatch(u3, /u3-tb-ramp\), var\(--u3-tb-peach\);\n\s*background-size[^\n]*\n\s*background-position: 0 calc\(var\(--u3-px\) \* -2\)/);
});

test('quiet sidebar buttons beat the shared tool-surface rules (specificity guard)', () => {
  const quiet = u4rules.filter((r) => /^:root:root \.sidebar :is\(\.tchip/.test(r.sel));
  assert.equal(quiet.length, 2, 'quiet + quiet:hover');
  const shared = u4rules.filter((r) => r.at < quiet[0].at && /\.tchip\b/.test(r.sel) && !/\.on\b/.test(r.sel) && /^:is\(\.sidebar/.test(r.sel)); // selected (.on) states intentionally win
  assert.ok(shared.length >= 3, 'found shared rules touching .tchip');
  for (const s of shared) {
    const q = quiet.find((r) => /:hover/.test(r.sel) === /:hover/.test(s.sel) && /:active/.test(r.sel) === /:active/.test(s.sel)) || quiet[0];
    if (/:active/.test(s.sel) || /:disabled\s*\{?$/.test(s.sel.replace(/\s/g, ''))) continue;
    assert.ok(cmpSpec(specOfList(q.sel), specOfList(s.sel)) >= 0, `quiet ${JSON.stringify(specOfList(q.sel))} must be >= shared ${JSON.stringify(specOfList(s.sel))}: ${s.sel.slice(0, 90)}`);
  }
  // the dead restatement of the quiet rule is gone (one definition each)
  assert.equal([...u4.matchAll(/\.sidebar :is\(\.tchip, \.sidebar-collapse-all-btn/g)].length, 2);
});

test('the shared scope outranks the U3 button/chip rules it replaces', () => {
  const u3btn = specOfList('.btn.ghost');
  const shared = u4rules.find((r) => r.sel.startsWith(':is(.sidebar, .agent-panes') && r.sel.includes(':is(.btn, .tchip') && /background: var\(--panel-hi\)/.test(r.body));
  assert.ok(shared, 'shared button rule');
  assert.ok(cmpSpec(specOfList(shared.sel), u3btn) > 0);
});

test('rows that dimmed with opacity use the muted token; unselected Inbox and assistant hover are P0', () => {
  const get = (sel) => u4rules.find((r) => r.sel === sel);
  assert.match(get('.sidebar .pin-row.no-session .pin-row-name').body, /opacity: 1;[^}]*color: var\(--muted\)/);
  assert.match(get('.sidebar .pin-row.done').body, /opacity: 1;[^}]*color: var\(--muted\)/);
  assert.match(get(':root .sidebar .sidebar-inbox-badge:not(.on)').body, /background: var\(--panel-hi\);[^}]*color: var\(--text\) !important/);
  assert.match(get('.timeline .tl-assistant:hover').body, /background-color: transparent/);
  assert.match(get('.sidebar-signals-toggle').body, /background: var\(--panel-hi\);[^}]*color: var\(--text\)/);
  const gen = css.indexOf(':root[data-theme="light"] :is(.sidebar-signals-dots, .legend-row) > [data-provider] {');
  assert.ok(gen > 0 && gen < css.indexOf('> [data-provider="claude"] { color: var(--coral-t)'), 'generic light signal colour precedes the specific ones');
});

test('sky CRT chat drawer rides the U4b tool-surface scope; light provider pills drop neon for P0', () => {
  // .sky-crt-body sits alongside .agent-panes:not(:has(.sky-zones)) in every shared tool-surface scope
  const scoped = u4rules.filter((r) => /^:is\(\.sidebar, \.agent-panes:not\(:has\(\.sky-zones\)\), \.sky-crt-body, \.pin-focus-bar\)/.test(r.sel));
  assert.equal(scoped.length, 19, '19 shared tool-surface scope rules now include .sky-crt-body (18 + the .btn.warn rule split off .btn.confirm.warn by the Normal scoping, idea-255)');
  // the composer is scoped to the sky drawer too
  const composer = u4rules.find((r) => r.sel === ':is(.agent-panes:not(:has(.sky-zones)), .sky-crt-body) .composer');
  assert.ok(composer && /background: var\(--panel\)/.test(composer.body), 'composer rule scoped to the sky drawer');
  // M1: the timeline background reset also reaches the sky drawer
  const timeline = u4rules.find((r) => r.sel === ':is(.agent-panes:not(:has(.sky-zones)), .sky-crt-body) .timeline');
  assert.ok(timeline && /background: transparent/.test(timeline.body), 'timeline reset scoped to the sky drawer');
  // light-mode provider pills/badges swap the inline neon colours for a P0 surface
  const pill = u4rules.find((r) => r.sel === ':root[data-theme="light"] :is(.prov-pill, .prov-badge)');
  assert.ok(pill, 'light provider pill override exists');
  assert.match(pill.body, /background: var\(--panel-hi\)/);
  assert.match(pill.body, /color: var\(--text\) !important/);
  assert.match(pill.body, /border-color: var\(--u4-edge\) !important/);
});

test('danger (confirm.danger) buttons outrank the primary cyan fill', () => {
  // the primary cyan rule must exclude .confirm.danger so the danger rule wins
  const cyan = u4rules.filter((r) => r.sel.includes('.btn:not(.ghost)'));
  assert.ok(cyan.length >= 1, 'cyan rules found');
  for (const r of cyan) assert.ok(r.sel.includes(':not(.confirm.danger)'), 'cyan rule excludes .confirm.danger');
  const dangerBase = u4rules.find((r) => r.sel.includes('.btn.confirm.danger:not(.armed)') && /background: var\(--pink-fill\)/.test(r.body));
  assert.ok(dangerBase, 'danger base rule');
  const dangerHover = u4rules.filter((r) => r.sel.includes('.btn.confirm.danger:not(.armed)') && /:hover/.test(r.sel) && /var\(--pink-fill\)/.test(r.body));
  assert.ok(dangerHover.length >= 2, `danger hover rules (dark + light), got ${dangerHover.length}`);
});

// ---- U3 world art untouched ----
test('U3 world art stays: sky zones, floor, brand mark/text are neither touched nor restyled by U4b', () => {
  const u4NoFont = u4rules.filter((r) => !/font-family/.test(r.body)).map((r) => r.sel + '{' + r.body + '}').join('\n'); // the font rule only EXEMPTS .brand-text
  assert.doesNotMatch(u4NoFont, /\.sky-zone(?!s\)\)|\))|\.sq-floor|\.brand-mark|\.brand-text|\.chrome-glyph|--u3-brand|--u3-sprites|--u3-stars/);
  assert.match(css, /\.brand-text > span:first-child\s*\{[^}]*--u3-brand-vibesquad/);
  assert.match(css, /\.hub-body \.sq-floor\s*\{/);
  assert.match(css, /:root\[data-theme="light"\] \.sky-zones\s*\{/);
  assert.match(css, /\.brand-mark-light\s*\{/);
  assert.match(u3, /\.app\.pin-focus > \.agent-panes:has\(\.sky-zones\)[\s\S]*?--u3-cloud-corner/);
});

// ---- static P0 contrast at every ramp/wash stop ----
function themeTokens(block) {
  const t = {}; for (const m of block.matchAll(/(--[\w-]+):\s*([^;]+);/g)) t[m[1]] = m[2].replace(/\/\*.*?\*\//g, '').trim(); return t;
}
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf(':root[data-theme="light"] {'));
const lightBlock = css.slice(css.indexOf(':root[data-theme="light"] {'), css.indexOf('* {\n  box-sizing'));
const dark = themeTokens(rootBlock);
const light = { ...dark, ...themeTokens(lightBlock) };
function color(tokens, v, depth = 0) {
  v = v.trim(); if (depth > 8) throw new Error('loop ' + v);
  let m;
  if ((m = /^var\((--[\w-]+)\)$/.exec(v))) return color(tokens, tokens[m[1]], depth + 1);
  if ((m = /^#([0-9a-f]{6})$/i.exec(v))) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
  if ((m = /^color-mix\(in srgb,\s*(.+?)\s+(\d+(?:\.\d+)?)%,\s*(.+)\)$/.exec(v))) { const a = color(tokens, m[1], depth + 1), b = color(tokens, m[3], depth + 1), p = +m[2] / 100; return a.map((x, i) => x * p + b[i] * (1 - p)); }
  throw new Error('cannot resolve ' + v);
}
const lum = (c) => { const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const mixc = (a, b, p) => a.map((x, i) => x * p + b[i] * (1 - p));

// provider pill override: --text ink on --panel-hi must clear 4.5:1 in light (the inline neon was ~1.4:1)
test('light: provider pill ink (--text on --panel-hi) passes 4.5:1', () => {
  assert.ok(ratio(color(light, 'var(--text)'), color(light, 'var(--panel-hi)')) >= 4.5,
    `--text on --panel-hi (light): ${ratio(color(light, 'var(--text)'), color(light, 'var(--panel-hi)')).toFixed(2)}`);
});

test('light: filled-control hover keeps >= 4.5:1 (darken toward ink, not marble)', () => {
  const lightHovers = u4rules.filter((r) => /^:root\[data-theme="light"\]/.test(r.sel) && /:hover/.test(r.sel) && /--on-pastel/.test(r.body));
  assert.equal(lightHovers.length, 2, 'light-only hover overrides (cyan + pink)');
  const cyanHover = color(light, 'color-mix(in srgb, var(--cyan-fill) 86%, var(--on-pastel))');
  assert.ok(ratio(color(light, 'var(--on-cyan-fill)'), cyanHover) >= 4.5, `cyan hover: ${ratio(color(light, 'var(--on-cyan-fill)'), cyanHover).toFixed(2)}`);
  const pinkHover = color(light, 'color-mix(in srgb, var(--pink-fill) 86%, var(--on-pastel))');
  assert.ok(ratio(color(light, 'var(--marble)'), pinkHover) >= 4.5, `pink hover: ${ratio(color(light, 'var(--marble)'), pinkHover).toFixed(2)}`);
});

for (const [name, tokens] of [['dark', dark], ['light', light]]) {
  const c = (n) => color(tokens, `var(${n})`);
  const bg = c('--bg'), panel = c('--panel'), hi = c('--panel-hi');
  const sidebarStops = { 'bg': bg, 'panel': panel, 'panel-hi': hi };
  const pageStops = { 'bg': bg, 'panel': panel, 'violet pool (14%)': mixc(c('--violet'), bg, 0.14), 'pink pool (9%)': mixc(c('--hot-pink'), panel, 0.09) };
  const allStops = { ...sidebarStops, ...pageStops };
  const edge = name === 'light' ? c('--muted') : c('--violet');
  const onFill = name === 'light' ? c('--marble') : c('--bg');

  test(`${name}: text and muted text pass 4.5:1 at every ramp/wash stop`, () => {
    for (const [fgName, fg] of [['--text', c('--text')], ['--muted', c('--muted')]])
      for (const [sn, s] of Object.entries(allStops)) assert.ok(ratio(fg, s) >= 4.5, `${fgName} on ${sn}: ${ratio(fg, s).toFixed(2)}`);
  });

  test(`${name}: accent text tokens pass 4.5:1 on panel and panel-hi (tool rows, chips, glyphs)`, () => {
    for (const n of ['--cyan-t', '--violet-t', '--coral-t', '--pink-t', '--amber-t', '--mint-t'])
      for (const [sn, s] of Object.entries({ panel, 'panel-hi': hi })) assert.ok(ratio(c(n), s) >= 4.5, `${n} on ${sn}: ${ratio(c(n), s).toFixed(2)}`);
  });

  test(`${name}: filled controls (primary, hot, selected, warn, needs-you) keep >= 4.5:1 label ink`, () => {
    const pairs = [['primary', c('--on-cyan-fill'), c('--cyan-fill')], ['hot/needs-you', onFill, c('--pink-fill')], ['selected', c('--on-pastel'), c('--violet')], ['warn', c('--on-amber'), c('--amber')]];
    for (const [n, fg, bgc] of pairs) assert.ok(ratio(fg, bgc) >= 4.5, `${n}: ${ratio(fg, bgc).toFixed(2)}`);
  });

  test(`${name}: non-text edges, accent bar, pips and disabled labels pass 3:1 at every stop`, () => {
    for (const [sn, s] of Object.entries(allStops)) assert.ok(ratio(edge, s) >= 3, `edge on ${sn}: ${ratio(edge, s).toFixed(2)}`);
    for (const [sn, s] of Object.entries({ panel, 'panel-hi': hi })) assert.ok(ratio(c('--cyan-fill'), s) >= 3, `accent bar on ${sn}: ${ratio(c('--cyan-fill'), s).toFixed(2)}`);
    for (const [sn, s] of Object.entries(sidebarStops)) assert.ok(ratio(c('--muted'), s) >= 3, `idle pip outline on ${sn}`);
    assert.ok(ratio(c('--muted'), panel) >= 3, 'disabled label on panel');
    // status pip fill (dark) / INK rim (light, sprite rim #35204c) at every sidebar stop
    const pip = name === 'light' ? [0x35, 0x20, 0x4c] : null;
    for (const [sn, s] of Object.entries(sidebarStops)) {
      if (pip) assert.ok(ratio(pip, s) >= 3, `pip rim on ${sn}`);
      else for (const n of ['--emerald', '--hot-pink', '--amber']) assert.ok(ratio(c(n), s) >= 3, `${n} pip on ${sn}`);
    }
  });
}
