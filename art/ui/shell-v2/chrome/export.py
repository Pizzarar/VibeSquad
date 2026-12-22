"""Export pixels/*.txt to public/ui/shell-v2 PNGs: dark + light by palette swap, @2x nearest neighbour.

Fails on any slot outside P0. Stamps ship 1x only; a multi-frame sprite ships frame 0 plus an -anim strip.
"""
import sys
from pathlib import Path
from PIL import Image

HERE = Path(__file__).parent
ROOT = HERE.parents[3]
OUT = ROOT / "public/ui/shell-v2"


def palette(mode):
    rows = (ROOT / f"art/palette/pc98-{mode}.gpl").read_text().splitlines()[4:]
    colours = [tuple(int(v) for v in r.split()[:3]) for r in rows if r.strip()]
    assert len(colours) == 16
    return colours


PAL = {m: palette(m) for m in ("dark", "light")}


def load(name):
    frames = [b.split("\n") for b in (HERE / "pixels" / f"{name}.txt").read_text().strip("\n").split("\n\n")]
    assert len({(len(f), len(r)) for f in frames for r in f}) == 1, f"{name}: ragged grid"
    assert not any("0" in r for f in frames for r in f), f"{name}: slot 0 is the transparent index in Aseprite"
    return frames


def render(frames, mode):
    w, h = len(frames[0][0]), len(frames[0])
    img = Image.new("RGBA", (w * len(frames), h), (0, 0, 0, 0))
    for i, f in enumerate(frames):
        for y, row in enumerate(f):
            for x, ch in enumerate(row):
                if ch != ".":
                    img.putpixel((i * w + x, y), PAL[mode][int(ch, 16)] + (255,))
    return img


def ship(img, stem, twice=True):
    img.save(OUT / f"{stem}.png")
    if twice:
        img.resize((img.width * 2, img.height * 2), Image.NEAREST).save(OUT / f"{stem}@2x.png")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for src in sorted((HERE / "pixels").glob("*.txt")):
        name = src.stem
        frames = load(name)
        if name == "font-3x5":
            render(frames, "dark").save(HERE / "font-3x5.png")
            continue
        for mode in PAL:
            base = name
            if name.startswith("chrome-bevel-"):  # the one sprite whose slots differ per mode (SPEC sec 2)
                if not name.endswith(mode):
                    continue
                base = "chrome-bevel"
            twice = not name.startswith("stamp-")
            ship(render(frames[:1], mode), f"{base}-{mode}", twice)
            if len(frames) > 1:
                ship(render(frames, mode), f"{base}-anim-{mode}", twice)


if __name__ == "__main__":
    sys.exit(main())
