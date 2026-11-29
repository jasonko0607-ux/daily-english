"""Draws the app icons (icons/*.png and icons/icon.svg) with no extra packages.

The icon is a page of newspaper with a bold "E" on a blue background. Run
`python3 tools/make_icons.py` after changing the shapes below.
"""

import pathlib
import struct
import zlib

ROOT = pathlib.Path(__file__).resolve().parent.parent / "icons"

TOP, BOTTOM = (0x2F, 0x63, 0xE8), (0x17, 0x3F, 0xAE)  # background gradient
PAPER, INK, GOLD, RULE = (0xFA, 0xF8, 0xF4), (0x1D, 0x4E, 0xD8), (0xE0, 0xA8, 0x00), (0xC9, 0xC3, 0xB6)

# (x, y, width, height, corner radius, color) in a 512 x 512 box, back to front.
SHAPES = [
    (116, 104, 280, 304, 28, PAPER),
    (160, 140, 120, 12, 6, RULE),
    (182, 182, 50, 150, 4, INK),   # E: stem
    (182, 182, 148, 40, 4, INK),   # top arm
    (182, 237, 124, 36, 4, INK),   # middle arm
    (182, 292, 148, 40, 4, INK),   # bottom arm
    (160, 352, 192, 14, 7, GOLD),
]


def inside(px, py, x, y, w, h, r):
    if not (x <= px < x + w and y <= py < y + h):
        return False
    cx = min(max(px, x + r), x + w - r)
    cy = min(max(py, y + r), y + h - r)
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r


def color_at(px, py):
    t = (px + py) / 1024
    c = tuple(a + (b - a) * t for a, b in zip(TOP, BOTTOM))
    for x, y, w, h, r, col in SHAPES:
        if inside(px, py, x, y, w, h, r):
            c = col
    return c


def png(size, samples=3):
    scale = 512 / size
    rows = []
    for j in range(size):
        row = bytearray([0])
        for i in range(size):
            acc = [0.0, 0.0, 0.0]
            for sj in range(samples):
                for si in range(samples):
                    c = color_at((i + (si + 0.5) / samples) * scale, (j + (sj + 0.5) / samples) * scale)
                    for k in range(3):
                        acc[k] += c[k]
            row += bytes(round(v / samples ** 2) for v in acc)
        rows.append(bytes(row))

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b""))


def svg():
    hexc = lambda c: "#%02x%02x%02x" % c
    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">',
        '  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
        f'<stop offset="0" stop-color="{hexc(TOP)}"/><stop offset="1" stop-color="{hexc(BOTTOM)}"/>'
        '</linearGradient></defs>',
        '  <rect width="512" height="512" fill="url(#g)"/>',
    ]
    for x, y, w, h, r, col in SHAPES:
        parts.append(f'  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{hexc(col)}"/>')
    parts.append("</svg>\n")
    return "\n".join(parts)


if __name__ == "__main__":
    ROOT.mkdir(exist_ok=True)
    (ROOT / "icon.svg").write_text(svg(), encoding="utf-8")
    for name, size in [("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)]:
        (ROOT / name).write_bytes(png(size))
        print("wrote", name)
