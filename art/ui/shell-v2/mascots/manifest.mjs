// U7 K1: writes public/ui/shell-v2/mascots.json (shape: art/ui/shell-v2/SPEC.md sec 3). Run: node art/ui/shell-v2/mascots/manifest.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = at('../../../../public/ui/shell-v2/');
const lua = readFileSync(at('./mascots.lua'), 'utf8');
const forehead = Object.fromEntries([...lua.matchAll(/\["([\w-]+)"\] = \{ (-?\d+), (-?\d+) \}/g)].map((m) => [m[1], [Number(m[2]), Number(m[3])]]));
const leaf = (name, mode) => {
  const l = { file: `mascot-${name}-${mode}.png`, file2x: `mascot-${name}-${mode}@2x.png` };
  for (const f of Object.values(l)) if (!existsSync(out + f)) throw new Error(`missing ${f}`);
  return l;
};
const modes = (name) => ({ dark: leaf(name, 'dark'), light: leaf(name, 'light') });
const role = (id, label, bust) => {
  if (!forehead[id]) throw new Error(`no forehead offset for ${id}`);
  return { id, label, bust, forehead: forehead[id], ...modes(id) };
};
const json = {
  version: 1,
  native: 20,
  scales: [1, 2],
  palettes: { dark: 'art/palette/pc98-dark.gpl', light: 'art/palette/pc98-light.gpl' },
  build: 'art/ui/shell-v2/mascots/render.py export (or build.lua in Aseprite), then node art/ui/shell-v2/mascots/manifest.mjs',
  placement: 'Layer overlays over the role in the same 20x20 box. anchor "box": no shift. anchor "forehead": shift by the role\'s forehead [dx, dy] in native px (x2 at @2x).',
  roles: [
    role('coordinator', 'Coordinator', 'riffbot'),
    role('implementer', 'Implementer', 'worker'),
    role('ui-designer', 'UI Designer', 'buddy'),
    role('art-spatial', 'Art/Spatial', 'lead'),
    role('reviewer', 'Reviewer', 'bugs'),
    role('side-chores', 'Side Chores', 'mech'),
  ],
  overlays: [
    { id: 'blocked', motif: 'hourglass-melt', anchor: 'box', frames: 1, ...modes('overlay-blocked') },
    // dark/light = frame 0 (the prefers-reduced-motion still); anim = 2 frames side by side
    { id: 'stuck', motif: 'crt-static', anchor: 'box', frames: 2, fps: 1, ...modes('overlay-stuck'), anim: modes('overlay-stuck-anim') },
    { id: 'reviewing', motif: 'third-eye', anchor: 'forehead', frames: 1, ...modes('overlay-reviewing') },
    { id: 'idle', motif: 'zzz', anchor: 'box', frames: 1, ...modes('overlay-idle') },
  ],
};
writeFileSync(out + 'mascots.json', JSON.stringify(json, null, 2) + '\n');
console.log('wrote', out + 'mascots.json');
