"""U7 K2 chrome kit painter. Paints every sprite on P0 palette slots and writes pixels/<name>.txt.

A .txt holds one hex slot digit per pixel ('.' = transparent); a blank line separates frames.
The grids are the source: export.py turns them into public PNGs, build.lua into .aseprite files.
  python3 art/ui/shell-v2/chrome/paint.py && python3 art/ui/shell-v2/chrome/export.py
"""
import math
from pathlib import Path

HERE = Path(__file__).parent
BG, PANEL, PANEL_HI, LINE, MARBLE, TEXT, MUTED, TEAL, VIOLET, PINK, CORAL, AMBER, MINT, SKY, SKIN, INK = range(16)
BAYER = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]]


class Grid:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.px = [[None] * w for _ in range(h)]

    def set(self, x, y, c):
        if 0 <= x < self.w and 0 <= y < self.h:
            self.px[y][x] = c

    def get(self, x, y):
        return self.px[y][x] if 0 <= x < self.w and 0 <= y < self.h else None

    def rect(self, x0, y0, x1, y1, c):
        for y in range(y0, y1 + 1):
            for x in range(x0, x1 + 1):
                self.set(x, y, c)

    def art(self, x0, y0, rows, key):
        for y, row in enumerate(rows):
            for x, ch in enumerate(row):
                if ch in key:
                    self.set(x0 + x, y0 + y, key[ch])

    def text(self):
        return "\n".join("".join("." if c is None else f"{c:x}" for c in row) for row in self.px)


def save(name, *frames):
    (HERE / "pixels" / f"{name}.txt").write_text("\n\n".join(f.text() for f in frames) + "\n")


def dither(x, y, t):
    """True for a share t (0..1) of pixels, Bayer 4x4."""
    return t * 16 > BAYER[y % 4][x % 4] + 0.5


def ramp(x, y, t, stops):
    p = max(0.0, min(0.9999, t)) * (len(stops) - 1)
    i = int(p)
    return stops[i + 1] if dither(x, y, p - i) else stops[i]


def tile(rows):
    g = Grid(len(rows[0]), len(rows))
    g.art(0, 0, rows, {f"{i:x}": i for i in range(16)})
    return g


# ---- K2a strips -------------------------------------------------------------------------------
def strips():
    # Transparent base: K3 sets PANEL (neutral) or VIOLET (needs-you) behind the same tile.
    save("chrome-titlebar", tile(["3232", ".3.3", "2.2."]))
    save("chrome-bevel-dark", tile(["4f"]))
    save("chrome-bevel-light", tile(["43"]))
    # Stripe period is 4px, so four 1px shifts are one full loop and the 8px tile repeats cleanly.
    for name, on in (("chrome-pole", TEAL), ("chrome-pole-needs-you", PINK)):
        frames = []
        for f in range(4):
            g = Grid(8, 3)
            for y in range(3):
                for x in range(8):
                    g.set(x, y, on if (x + y - f) % 4 < 2 else PANEL)
            frames.append(g)
        save(name, *frames)


# ---- K2b stamps -------------------------------------------------------------------------------
FONT = {
    "P": "110 101 110 100 100", "R": "110 101 110 101 101", "O": "111 101 101 101 111",
    "M": "101 111 111 101 101", "I": "111 010 010 010 111", "S": "111 100 111 001 111",
    "E": "111 100 110 100 111", "D": "110 101 101 101 110", "H": "101 101 111 101 101",
    "L": "100 100 100 100 111", "C": "111 100 100 100 111", "K": "101 101 110 101 101",
    "A": "010 101 111 101 101", "-": "000 000 111 000 000",
}


def write(g, x, y, s, c):
    for ch in s:
        for dy, row in enumerate(FONT[ch].split()):
            for dx, bit in enumerate(row):
                if bit == "1":
                    g.set(x + dx, y + dy, c)
        x += 4


def stamp(word, accent, motif):
    g = Grid(72, 20)
    # LINE outer edge, accent inner edge, corners nicked like a worn rubber stamp.
    for x in range(2, 70):
        for y, c in ((0, LINE), (19, LINE), (2, accent), (17, accent)):
            g.set(x, y, c)
    for y in range(2, 18):
        for x, c in ((0, LINE), (71, LINE), (2, accent), (69, accent)):
            g.set(x, y, c)
    for x, y in ((1, 1), (70, 1), (1, 18), (70, 18)):
        g.set(x, y, LINE)
    for x, y in ((2, 2), (69, 2), (2, 17), (69, 17)):
        g.set(x, y, None)
    w = len(word) * 4 - 1
    tx = (72 - w) // 2
    write(g, tx, 7, word, TEXT)  # TEXT, not the accent: AMBER fails as glyphs on light
    if motif:
        mw = len(motif[0])
        mx, my = 4 + (tx - 5 - mw) // 2, 10 - len(motif) // 2
        key = {"#": accent, "o": TEXT}
        g.art(mx, my, motif, key)
        g.art(72 - mx - mw, my, [r[::-1] for r in motif], key)
    return g


STAMPS = {
    # promise ring / two hands with a shut eye in the palm / word only (7px a side is too little for an eye)
    "promised": ("PROMISED", MINT, ["..#o#..", "..###..", "..###..", ".#...#.", "#.....#", "#.....#", "#.....#", ".#...#.", "..###.."]),
    "held": ("HELD", PINK, [".#.#.#...", ".#.#.#.#.", ".#.#.#.#.", ".#######.", "########.", "###ooo##.", ".#######.", "..#####.."]),
    "cross-checked": ("CROSS-CHECKED", AMBER, None),
}


def stamps():
    for name, (word, accent, motif) in STAMPS.items():
        save(f"stamp-{name}", stamp(word, accent, motif))
    font = Grid(len(FONT) * 4 - 1, 5)
    write(font, 0, 0, "".join(FONT), INK)
    save("font-3x5", font)


# ---- K2c stat bars ------------------------------------------------------------------------------
def statbars():
    save("statbar-track", tile(["3333", "2222", "2222", "2222"]))
    save("statbar-fill", tile(["4444", "7777", "7777", "7777"]))
    save("statbar-fill-warm", tile(["4444", "9999", "9999", "9999"]))


# ---- K2c/K2d vignettes ----------------------------------------------------------------------------
W, H, FADE = 80, 60, 7
SIDE = [0, 4, 2, 6, 1, 5, 3, 7]
SHIFT = [0, 3, 6, 1, 4, 2, 7, 5]  # uneven column offsets, so the steps never line up as diagonals


def fade(g):
    """Bayer fade to transparent over the outer FADE px of a rounded box; same width on both vignettes."""
    r = 16
    for y in range(H):
        for x in range(W):
            dx, dy = max(r - x, x - (W - 1 - r), 0), max(r - y, y - (H - 1 - r), 0)
            inside = r - math.hypot(dx, dy)  # px in from the rounded edge
            if dx > dy:  # sides: every column holds all 8 steps, so density falls evenly (Bayer columns only hold 4)
                keep = (inside + 1) / (FADE + 1) * 8 > SIDE[(y + SHIFT[min(x, W - 1 - x) % 8]) % 8] + 0.5
            else:
                keep = dither(x, y, inside / FADE)
            if not keep:
                g.set(x, y, None)


SUNSET = [SKY, VIOLET, PINK, CORAL, AMBER]


def door():
    g, hz = Grid(W, H), 41
    # sky
    for y in range(hz):
        for x in range(W):
            g.set(x, y, ramp(x, y, (y / (hz - 1)) ** 1.25, SUNSET))
    # floor: tiles running to a vanishing point behind the door
    for y in range(hz, H):
        d = y - hz + 1
        for x in range(W):
            u = math.floor((x - 39.5) / (d + 1) / 1.5)
            v = math.floor(30 / (d + 2))
            g.set(x, y, PANEL_HI if d < 3 or (u + v) % 2 else PANEL)
    for x in range(W):
        g.set(x, hz, LINE)
    # light from the gap: solid at the threshold, widening 1px a side every 2 rows, then thinning out
    for y in range(47, 57):
        half = 1 + (y - 47) // 2
        for x in range(38 - half, 39 + half):
            if y < 51 or dither(x, y, 0.5 if y < 54 else 0.25):
                g.set(x, y, AMBER)
    # door: INK frame, lit gap on the left, leaf swung ajar on the right
    g.rect(35, 25, 47, 46, INK)
    g.rect(37, 27, 45, 46, AMBER)
    for x in range(40, 46):  # leaf, its free edge a little taller and lower than the hinge edge
        k = (45 - x) // 3
        g.rect(x, 27, x, 46 + k, VIOLET)
    g.rect(40, 27, 40, 47, INK)
    g.rect(42, 30, 44, 35, LINE)
    g.rect(42, 38, 44, 43, LINE)
    g.set(41, 37, MARBLE)
    # oddity: a drowsy eye where the moon would be
    eye(g, 33, 8)
    fade(g)
    return g


def eye(g, x, y):
    g.art(x, y, [
        ".....kkkkkk.....",
        "...kkvvvvvvkk...",
        "..kvvvvvvvvvvk..",
        ".kvvvvvvvvvvvvk.",
        "kkkkkkkkkkkkkkkk",
        ".kmmmtiiiitmmmk.",
        "..kmmttiittmmk..",
        "...kkmttttmkk...",
        ".....kkkkkk.....",
    ], {"k": INK, "v": VIOLET, "m": MARBLE, "t": TEAL, "i": INK})


def mall():
    g, vx, vy = Grid(W, H), 39.5, 27
    bx0, bx1, by0, by1 = 32, 47, 20, 34  # end wall
    shutters = {-1: [(1.25, 1.7)], 1: [(1.25, 1.7)]}  # depth spans per side wall

    def bay(x, y):
        dx, dy = (x - vx) / 8, (y - vy) / 7.5
        depth = abs(dx)
        return abs(dy) < depth and dy / depth > -0.45 and any(a <= depth <= b for a, b in shutters[1 if dx > 0 else -1])

    for y in range(H):
        for x in range(W):
            dx, dy = (x - vx) / 8, (y - vy) / 7.5
            if bx0 <= x <= bx1 and by0 <= y <= by1:
                g.set(x, y, LINE)
                continue
            depth = max(abs(dx), abs(dy))  # 1 at the end wall, larger towards us
            z = 1 / depth
            if abs(dy) >= abs(dx):
                if dy < 0:  # ceiling with a run of light panels
                    lit = abs(x - vx) / depth < 2 and int(z * 12) % 3 == 0 and y > 8  # none inside the fade
                    g.set(x, y, MARBLE if lit else PANEL)
                else:
                    u = math.floor((x - vx) / depth / 4)
                    g.set(x, y, PANEL if (u + int(z * 14)) % 2 else PANEL_HI)
            else:  # side walls, brighter near the window
                g.set(x, y, LINE if dither(x, y, (z - 0.3) * 2.6) else PANEL_HI)
                if abs(dx) - abs(dy) < 0.13:
                    g.set(x, y, LINE)  # corner line where wall meets floor or ceiling
                if bay(x, y):  # closed shutter: INK jamb and lintel, slats running to the vanishing point
                    rim = not (bay(x, y - 1) and bay(x - 1, y) and bay(x + 1, y))
                    slat = int((dy / depth + 0.45) * 7) % 2
                    g.set(x, y, INK if rim else PANEL_HI if slat else PANEL)
    # end window: small, low sun colours only, one mullion
    for y in range(22, 32):
        for x in range(35, 45):
            edge = x in (35, 44) or y in (22, 31)
            g.set(x, y, INK if edge else ramp(x, y, (y - 23) / 7, [PINK, CORAL, AMBER]))
    # its glow on the floor: solid at the wall base, widening, then thinning out
    for y in range(by1 + 1, by1 + 12):
        d = y - by1 - 1
        for x in range(35 - d // 3, 45 + d // 3):
            if d < 3 or dither(x, y, 0.5 if d < 7 else 0.25):
                g.set(x, y, CORAL)
    # potted palm, plain silhouette
    g.art(58, 33, [
        "...kkk...kkk...",
        ".kkkkkk.kkkkkk.",
        "kk...kkkkk...kk",
        "k..kkkkkkkkk..k",
        "..kk..kkk..kk..",
        "..k...kk....k..",
        "......kk.......",
        ".......k.......",
        ".......kk......",
        ".......kk......",
        "......kk.......",
        "......kk.......",
        "......kk.......",
        "....kkkkkk.....",
        "....kkkkkk.....",
        "....kkkkkk.....",
        ".....kkkk......",
        ".....kkkk......",
    ], {"k": INK})
    # oddity: the wall clock, sagging down its own wall
    g.art(12, 17, [
        "....kkkkk....",
        "..kkmmkmmkk..",
        ".kmmmmmmmmmk.",
        ".kmmmmkmmmmk.",
        "kmmmmmkmmmmmk",
        "kmmmmmkmmmmmk",
        "kkmmmmkkkmmkk",
        "kmmmmmmmmkmmk",
        "kmmmmmmmmmmmk",
        ".kmmmmmmmmmk.",
        ".kmmmmkmmmmk.",
        "..kmmmmmmmk..",
        "..kmkkmmmk...",
        "...k..kmmk...",
        "......kmmk...",
        "......kmmk...",
        "......kmk....",
        ".......k.....",
    ], {"k": INK, "m": MARBLE})
    fade(g)
    return g


def vignettes():
    save("vignette-door", door())
    save("vignette-mall", mall())


if __name__ == "__main__":
    (HERE / "pixels").mkdir(exist_ok=True)
    strips()
    stamps()
    statbars()
    vignettes()
