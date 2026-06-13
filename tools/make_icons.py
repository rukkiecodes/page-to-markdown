#!/usr/bin/env python3
"""Generate DocGrab extension icons (16/32/48/128) as PNGs using only the stdlib.

Draws a rounded indigo square with a white "download" arrow + tray, which reads
as "save this page to disk". No external image libraries required.
"""

import os
import zlib
import struct

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       "extension", "icons")

BG_TOP = (0x6D, 0x5B, 0xF5)      # indigo (top of gradient)
BG_BOTTOM = (0x4B, 0x3F, 0xD6)   # deeper indigo (bottom)
FG = (0xFF, 0xFF, 0xFF, 0xFF)    # white arrow


def _lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def write_png(path, width, height, pixels):
    def chunk(typ, data):
        body = typ + data
        return (struct.pack(">I", len(data)) + body +
                struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF))

    raw = bytearray()
    i = 0
    for _y in range(height):
        raw.append(0)  # filter type 0 (none) for this scanline
        for _x in range(width):
            r, g, b, a = pixels[i]
            raw += bytes((r, g, b, a))
            i += 1

    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)  # 8-bit RGBA
    png = (sig + chunk(b"IHDR", ihdr) +
           chunk(b"IDAT", zlib.compress(bytes(raw), 9)) +
           chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


def in_rounded_rect(x, y, w, h, radius):
    """Whether (x,y) is inside a rounded rectangle filling the canvas."""
    if x < radius and y < radius:
        return (x - radius) ** 2 + (y - radius) ** 2 <= radius ** 2
    if x >= w - radius and y < radius:
        return (x - (w - radius - 1)) ** 2 + (y - radius) ** 2 <= radius ** 2
    if x < radius and y >= h - radius:
        return (x - radius) ** 2 + (y - (h - radius - 1)) ** 2 <= radius ** 2
    if x >= w - radius and y >= h - radius:
        return (x - (w - radius - 1)) ** 2 + (y - (h - radius - 1)) ** 2 <= radius ** 2
    return True


def make_icon(size):
    w = h = size
    radius = max(2, round(size * 0.22))

    # Arrow geometry (proportional to size).
    cx = w / 2.0
    shaft_w = size * 0.16
    shaft_top = size * 0.20
    shaft_bottom = size * 0.50
    head_top = size * 0.44
    head_bottom = size * 0.72
    head_half = size * 0.22          # half-width of arrowhead at its top
    tray_top = size * 0.78
    tray_bottom = size * 0.86
    tray_left = size * 0.24
    tray_right = size * 0.76

    pixels = []
    for y in range(h):
        for x in range(w):
            if not in_rounded_rect(x, y, w, h, radius):
                pixels.append((0, 0, 0, 0))  # transparent outside the rounded square
                continue

            r, g, b = _lerp(BG_TOP, BG_BOTTOM, y / max(1, h - 1))
            px, py = x + 0.5, y + 0.5

            on_fg = False
            # Vertical shaft
            if shaft_top <= py <= shaft_bottom and abs(px - cx) <= shaft_w / 2:
                on_fg = True
            # Triangular arrowhead pointing down
            if head_top <= py <= head_bottom:
                frac = (py - head_top) / (head_bottom - head_top)
                half = head_half * (1 - frac)
                if abs(px - cx) <= half:
                    on_fg = True
            # Tray / baseline under the arrow
            if tray_top <= py <= tray_bottom and tray_left <= px <= tray_right:
                on_fg = True

            if on_fg:
                pixels.append(FG)
            else:
                pixels.append((r, g, b, 255))

    return w, h, pixels


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    for size in (16, 32, 48, 128):
        w, h, px = make_icon(size)
        path = os.path.join(OUT_DIR, f"icon{size}.png")
        write_png(path, w, h, px)
        print(f"wrote {path} ({size}x{size})")


if __name__ == "__main__":
    main()
