"""Review sheets: each sprite on its real surface, dark + light. python3 sheet.py <out dir> <name...>

A tile is shown as a repeated run (1x and 2x); anything else is shown as is (stamps 1x, vignettes 1x).
"""
import sys
from pathlib import Path
from PIL import Image
from export import PAL, load, render

W = 168
RUN = 160


def run(tile, w):
    img = Image.new("RGBA", (w, tile.height))
    for x in range(0, w, tile.width):
        img.paste(tile, (x, 0))
    return img


def twice(img):
    return img.resize((img.width * 2, img.height * 2), Image.NEAREST)


def rows(name, mode):
    if name == "bevel":
        hi, lo = (PAL[mode][int(c, 16)] for c in load(f"chrome-bevel-{mode}")[0][0])
        box = Image.new("RGBA", (RUN, 20), PAL[mode][2] + (255,))
        for i in range(box.width):
            box.putpixel((i, 0), hi + (255,)); box.putpixel((i, 19), lo + (255,))
        for i in range(20):
            box.putpixel((0, i), hi + (255,)); box.putpixel((box.width - 1, i), lo + (255,))
        return [box, box.crop((0, 0, 20, 10)).resize((160, 80), Image.NEAREST),
                box.crop((RUN - 20, 10, RUN, 20)).resize((160, 80), Image.NEAREST)]
    if name == "titlebar":
        t = render(load("chrome-titlebar"), mode)
        out = []
        for slot in (1, 8):  # PANEL neutral, VIOLET needs-you
            for k in (1, 2):
                r = run(t, RUN // k)
                base = Image.new("RGBA", r.size, PAL[mode][slot] + (255,))
                base.alpha_composite(r)
                out.append(twice(base) if k == 2 else base)
            out.append(base.crop((0, 0, 16, 3)).resize((160, 30), Image.NEAREST))
        return out
    if name == "pole":
        out = []
        for n in ("chrome-pole", "chrome-pole-needs-you"):
            fr = [render([f], mode) for f in load(n)]
            out.append(run(fr[0], RUN))
            out += [twice(run(f, RUN // 2)) for f in fr]
            out.append(fr[0].resize((80, 30), Image.NEAREST))
        return out
    if name == "statbar":
        out = []
        track = render(load("statbar-track"), mode)
        for fill in ("statbar-fill", "statbar-fill-warm"):
            tile = render(load(fill), mode)
            for k in (1, 2):
                for share in (.25, .6, 1):
                    bar = run(track, RUN // k)
                    bar.paste(run(tile, int(bar.width * share)), (0, 0))
                    out.append(twice(bar) if k == 2 else bar)
            bar = run(track, 20)
            bar.paste(run(tile, 12), (0, 0))
            out.append(bar.resize((160, 32), Image.NEAREST))
        return out
    img = render(load(name), mode)
    return [img, twice(img)] if name.startswith("vignette-") else [img]


def sheet(name):
    panels = []
    for mode in ("dark", "light"):
        items = rows(name, mode)
        if name.startswith("stamp-"):  # true 1x on BG, then on PANEL
            on_bg = Image.new("RGBA", (W, 32), PAL[mode][0] + (255,))
            on_bg.alpha_composite(items[0], ((W - 72) // 2, 6))
            items = [on_bg, items[0]]
        p = Image.new("RGBA", (W, sum(i.height + 6 for i in items) + 10), PAL[mode][0 if name.startswith("vignette-") else 1] + (255,))
        y = 8
        for i in items:
            p.alpha_composite(i, ((W - i.width) // 2, y))
            y += i.height + 6
        panels.append(p)
    out = Image.new("RGBA", (W, sum(p.height for p in panels)))
    y = 0
    for p in panels:
        out.paste(p, (0, y)); y += p.height
    return out


def big(names, k):
    """All names enlarged k times on PANEL, dark left, light right."""
    cells = [[render(load(n), m) for m in ("dark", "light")] for n in names]
    w, h = cells[0][0].width * k + 12, cells[0][0].height * k + 12
    out = Image.new("RGBA", (w * 2, h * len(names)))
    for r, row in enumerate(cells):
        for c, (img, m) in enumerate(zip(row, ("dark", "light"))):
            cell = Image.new("RGBA", (w, h), PAL[m][1] + (255,))
            cell.alpha_composite(img.resize((img.width * k, img.height * k), Image.NEAREST), (6, 6))
            out.paste(cell, (c * w, r * h))
    return out


if __name__ == "__main__":
    if sys.argv[1] == "--big":
        big(sys.argv[4:], int(sys.argv[3])).save(sys.argv[2])
        sys.exit(0)
    out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
    for n in sys.argv[2:]:
        sheet(n).save(out / f"{n.replace('chrome-', '')}.png")
