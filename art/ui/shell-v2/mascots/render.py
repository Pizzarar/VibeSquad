#!/usr/bin/env python3
"""U7 K1: render the ASCII grids in mascots.lua to PNG (dark/light, 1x/2x), check them, write review sheets.
  python3 art/ui/shell-v2/mascots/render.py export
  python3 art/ui/shell-v2/mascots/render.py check
  python3 art/ui/shell-v2/mascots/render.py sheet|silrow <out.png> <role...>   (oversheet <out.png> <overlay...>, contact <out.png>)
Same rules as build.lua (Aseprite): fills, then 1px 4-neighbour INK outline, '_' cells cleared."""
import re, sys
from pathlib import Path
from PIL import Image
ROOT = Path(__file__).resolve().parents[4]
OUT = ROOT / 'public/ui/shell-v2'
SRC = (Path(__file__).parent / 'mascots.lua').read_text()
N, INK = 20, 15
KEY = {k: int(v) for k, v in re.findall(r'(\w)=(\d+)', re.search(r'M\.KEY = \{(.*?)\}', SRC)[1])}
THIN = set(re.findall(r'(\w)=true', SRC))
GRIDS = {n: g.strip('\n').split('\n') for n, g in re.findall(r'M\["([\w-]+)"\] = \[\[\n(.*?)\]\]', SRC, re.S)}
OFFSETS = {r: (int(a), int(b)) for r, a, b in re.findall(r'\["([\w-]+)"\] = \{ (-?\d+), (-?\d+) \}', SRC)}
ROLES = list(OFFSETS)
BUST = {'coordinator': 'riffbot', 'implementer': 'worker', 'ui-designer': 'buddy', 'art-spatial': 'lead', 'reviewer': 'bugs', 'side-chores': 'mech'}
MODES = ('dark', 'light')

def pal(mode):
    rows = (ROOT / f'art/palette/pc98-{mode}.gpl').read_text().split('#\n', 1)[1].splitlines()
    return [tuple(int(v) for v in r.split()[:3]) for r in rows if r.strip()]
PAL = {m: pal(m) for m in MODES}

def index(name):
    g = GRIDS[name]
    assert len(g) == N and all(len(r) == N for r in g), (name, [len(r) for r in g])
    a = [[KEY.get(c, 0) for c in r] for r in g]
    near = lambda x, y: any(0 <= x+i < N and 0 <= y+j < N and a[y+j][x+i] and g[y+j][x+i] not in THIN for i, j in ((1,0),(-1,0),(0,1),(0,-1)))
    b = [[a[y][x] or (INK if g[y][x] == '.' and near(x, y) else 0) for x in range(N)] for y in range(N)]
    return b

def image(name, mode, scale=1, sil=False):
    im = Image.new('RGBA', (N, N))
    for y, r in enumerate(index(name)):
        for x, i in enumerate(r):
            if i: im.putpixel((x, y), (PAL[mode][INK if sil else i]) + (255,))
    return im.resize((N*scale, N*scale), 0)

def fname(name, mode, scale): return f'mascot-{name}-{mode}{"@2x" if scale == 2 else ""}.png'

def export():
    OUT.mkdir(parents=True, exist_ok=True)
    c = 0
    for n in GRIDS:
        if n.endswith('-f1'): continue
        for m in MODES:
            for s in (1, 2):
                image(n, m, s).save(OUT / fname(n, m, s)); c += 1
                if n + '-f1' in GRIDS:  # 2-frame strip; the plain file is frame 0 = the reduced-motion still
                    st = Image.new('RGBA', (2 * N * s, N * s)); st.paste(image(n, m, s), (0, 0)); st.paste(image(n + '-f1', m, s), (N * s, 0))
                    st.save(OUT / fname(n + '-anim', m, s)); c += 1
    print('exported', c)

def check():
    bad = 0
    for n in sorted(p.name[7:-9] for p in OUT.glob('mascot-*-dark.png')):
        ims = {(m, s): Image.open(OUT / fname(n, m, s)).convert('RGBA') for m in MODES for s in (1, 2)}
        off = sum(1 for (m, s), im in ims.items() for p in im.get_flattened_data() if p[3] and (p[3] != 255 or p[:3] not in PAL[m]))
        idx = {m: [PAL[m].index(p[:3]) if p[3] else -1 for p in ims[m, 1].get_flattened_data()] for m in MODES}
        same = idx['dark'] == idx['light']
        two = all(ims[m, 2].tobytes() == ims[m, 1].resize((ims[m, 1].width * 2, 40), 0).tobytes() for m in MODES)
        ok = off == 0 and same and two and ims['dark', 1].size == (40 if n.endswith('-anim') else 20, 20)
        bad += not ok
        print(f'{n}: off-palette={off} dark/light-same-index={same} 2x-exact={two} {"OK" if ok else "FAIL"}')
    names = [n for n in GRIDS if not n.startswith('overlay-')]
    mask = {n: {(x, y) for y, r in enumerate(index(n)) for x, i in enumerate(r) if i} for n in names}
    for i, a in enumerate(names):
        for b in names[i+1:]: print(f'silhouette diff {a} / {b}: {len(mask[a] ^ mask[b])} px of 400')
    sys.exit(bool(bad))

def sheet(out, names):
    W, H = 1024, 176  # 1024 wide = vs art gallery keeps it 1:1
    o = Image.new('RGB', (W, H * len(names)), (90, 90, 100))
    for r, n in enumerate(names):
        y = r * H + 8
        x = 8
        if n in BUST:
            b = Image.open(ROOT / f'public/ui/busts/{BUST[n]}.png').convert('RGBA').resize((128, 128), 0)
            o.paste(b, (x, y + 16), b)
        for i, m in enumerate(MODES):
            X = 144 + i * 168
            o.paste(PAL[m][1], (X, y, X + 160, y + 160)); im = image(n, m, 8); o.paste(im, (X, y), im)
            X = 488 + i * 100
            o.paste(PAL[m][1], (X, y, X + 92, y + 160))
            for s, dx, dy in ((2, 8, 24), (1, 60, 34)):
                im = image(n, m, s); o.paste(im, (X + dx, y + dy), im)
            X2 = 696
        o.paste((255, 255, 255), (X2, y, X2 + 200, y + 160))
        for s, dx in ((6, 4), (2, 128), (1, 174)):
            im = image(n, 'dark', s, True); o.paste(im, (X2 + dx, y + 20), im)
    o.save(out); print(out, o.size)

def combo(role, ov, mode, scale=1, sil=False):
    im = image(role, mode, 1, sil)
    im.alpha_composite(shift(image('overlay-' + ov, mode, 1, sil), OFFSETS[role] if ov == 'reviewing' else (0, 0)))
    return im.resize((N*scale, N*scale), 0)

def shift(im, d):
    o = Image.new('RGBA', im.size); o.paste(im, d); return o

def oversheet(out, ovs):
    # per overlay: 6 roles x (dark 4x, dark 40/20, light 4x, light 40/20) + silhouettes
    H = 340
    o = Image.new('RGB', (1024, H * len(ovs)), (90, 90, 100))
    for r, ov in enumerate(ovs):
        for i, n in enumerate(ROLES):
            x, y = 8 + i * 169, r * H + 8
            for j, m in enumerate(MODES):
                Y = y + j * 104
                o.paste(PAL[m][1], (x, Y, x + 161, Y + 96))
                for s, dx, dy in ((4, 4, 8), (2, 90, 8), (1, 136, 18)):
                    im = combo(n, ov, m, s); o.paste(im, (x + dx, Y + dy), im)
            Y = y + 208
            o.paste((255, 255, 255), (x, Y, x + 161, Y + 116))
            for s, dx, dy in ((4, 4, 8), (2, 90, 8), (1, 136, 18)):
                im = combo(n, ov, 'dark', s, True); o.paste(im, (x + dx, Y + dy), im)
    o.save(out); print(out, o.size)

def silrow(out, names):
    o = Image.new('RGB', (1024, 150), (255, 255, 255))
    for i, n in enumerate(names):
        for s, dx, dy in ((5, 4, 6), (2, 108, 6), (1, 118, 60)):
            im = image(n, 'dark', s, True); o.paste(im, (i * 170 + dx, dy), im)
    o.save(out); print(out, o.size)

def contact(out):
    # every shipped grid (overlays on the coordinator + bare), dark row then light row, 4x + 2x + 1x
    names = list(GRIDS)
    o = Image.new('RGB', (1024, 4 * 160 + 8), (90, 90, 100))
    for i, n in enumerate(names):
        x, r = 8 + (i % 6) * 169, i // 6
        for j, m in enumerate(MODES):
            y = 8 + (r * 2 + j) * 160
            o.paste(PAL[m][1], (x, y, x + 161, y + 152))
            for s, dx, dy in ((5, 4, 4), (2, 110, 4), (1, 120, 54)):
                im = image(n, m, s); o.paste(im, (x + dx, y + dy), im)
            if n.startswith('overlay-'):
                im = combo('coordinator', n[8:], m, 2); o.paste(im, (x + 110, y + 100), im)
    o.save(out); print(out, o.size)

if __name__ == '__main__':
    c = sys.argv[1]
    if c == 'export': export()
    elif c == 'check': check()
    elif c == 'oversheet': oversheet(sys.argv[2], sys.argv[3:])
    elif c == 'contact': contact(sys.argv[2])
    elif c == 'silrow': silrow(sys.argv[2], sys.argv[3:])
    else: sheet(sys.argv[2], sys.argv[3:])
