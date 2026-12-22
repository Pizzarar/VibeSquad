"""K2 checks on the shipped PNGs: P0 colours only, alpha 0/255, light = dark slots, @2x = 2x, sizes, seams."""
import sys
from pathlib import Path
from PIL import Image
from export import OUT, PAL

SIZES = {"chrome-titlebar": (4, 3), "chrome-bevel": (2, 1), "chrome-pole": (8, 3), "chrome-pole-anim": (32, 3),
         "chrome-pole-needs-you": (8, 3), "chrome-pole-needs-you-anim": (32, 3), "stamp-": (72, 20),
         "vignette-": (80, 60), "statbar-": (4, 4)}


def slots(path, mode):
    img = Image.open(path).convert("RGBA")
    out = []
    for r, g, b, a in (img.getpixel((x, y)) for y in range(img.height) for x in range(img.width)):
        assert a in (0, 255), f"{path.name}: soft alpha"
        assert a == 0 or (r, g, b) in PAL[mode], f"{path.name}: {(r, g, b)} is not a P0 colour"
        out.append(None if a == 0 else PAL[mode].index((r, g, b)))
    return img, out


n = 0
for dark in sorted(OUT.glob("*-dark.png")):
    stem = dark.name[:-9]
    if stem.startswith("mascot"):
        continue
    want = SIZES.get(stem) or next(v for k, v in SIZES.items() if k.endswith("-") and stem.startswith(k))
    img, d = slots(dark, "dark")
    limg, l = slots(OUT / f"{stem}-light.png", "light")
    assert img.size == limg.size == want, f"{stem}: {img.size}"
    assert d == l or stem == "chrome-bevel", f"{stem}: light slots differ from dark"
    for mode, one in (("dark", img), ("light", limg)):
        two = OUT / f"{stem}-{mode}@2x.png"
        assert two.exists() != stem.startswith("stamp-"), f"{two.name}: wrong scale set"
        if two.exists():
            big = Image.open(two).convert("RGBA")
            assert big.tobytes() == one.resize((one.width * 2, one.height * 2), Image.NEAREST).tobytes(), two.name
    n += 1
# Pole loop: frame f+1 (and 3 -> 0) is frame f moved 1px right on an endless 8px repeat.
for stem in ("chrome-pole-anim", "chrome-pole-needs-you-anim"):
    img, d = slots(OUT / f"{stem}-dark.png", "dark")
    fr = [[d[y * 32 + f * 8:y * 32 + f * 8 + 8] for y in range(3)] for f in range(4)]
    for f in range(4):
        assert [[r[(x - 1) % 8] for x in range(8)] for r in fr[f]] == fr[(f + 1) % 4], f"{stem}: loop breaks at {f}"
print(f"check: OK, {n} sprites, P0 slots only, light = dark slots (bevel lo exempt), @2x exact, pole loop closed")
sys.exit(0)
