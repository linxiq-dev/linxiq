#!/usr/bin/env python3
"""linxiq's mark and icons, from one geometry (README.md). Writes the SVG masters, then (macOS, with rsvg-convert and
iconutil) the PNGs, AppIcon.icns and linxiq.ico next to this file:

    python3 make-icons.py            # all
    python3 make-icons.py --svg      # only the SVG files

The mark lives on a 16-unit grid so the 16 px tray picture lands on whole pixels: an L (stroke 4, rounded ends, a
small fillet inside) and a dot of radius 2.75 perched on its foot. The tray draws the same shapes itself
(tray/src/mark.rs).
"""
import os, struct, subprocess, sys, tempfile, zlib

HERE = os.path.dirname(os.path.abspath(__file__))
BLUE, TEAL = "#3D6BFF", "#15B8D4"
# The L: bar x 2–6 from y 1, foot y 11–15 to x 15; ends round (r 2), the outer corner round (r 2), a fillet inside (r 1.2).
L_PATH = "M2 3A2 2 0 0 1 6 3V9.8A1.2 1.2 0 0 0 7.2 11H13A2 2 0 0 1 13 15H4A2 2 0 0 1 2 13Z"
DOT = (11, 6.5, 2.75)
# The mark's own box: x 2–15, y 1–15, centred in a 14-unit square.
BOX = "1.5 1 14 14"
GRADIENT = f'<linearGradient id="brand" gradientUnits="userSpaceOnUse" x1="2" y1="1" x2="15" y2="15"><stop offset="0" stop-color="{BLUE}"/><stop offset="1" stop-color="{TEAL}"/></linearGradient>'

def shapes(fill):
    cx, cy, r = DOT
    return f'<path d="{L_PATH}" fill="{fill}"/><circle cx="{cx}" cy="{cy}" r="{r}" fill="{fill}"/>'

def mark_svg(fill="url(#brand)"):
    defs = f"<defs>{GRADIENT}</defs>" if fill.startswith("url") else ""
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{BOX}">{defs}{shapes(fill)}</svg>\n'

def app_svg(full_bleed):
    """macOS: an 824 body in 1024 with the system's margin and shadow. Full bleed (Windows, the web): the whole
    square, its corners at 22 %."""
    if full_bleed:
        body, radius, shadow = (0, 1024), 225, ""
    else:
        body, radius = (100, 824), 185
        shadow = '<filter id="s" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="12" stdDeviation="14" flood-color="#0B1B3F" flood-opacity="0.28"/></filter>'
    x, w = body
    # The mark: 14 units across 0.58 of the body, its box centred.
    g = w * 0.58
    gx = x + (w - g) / 2
    gy = gx
    plate = f'<rect x="{x}" y="{x}" width="{w}" height="{w}" rx="{radius}" fill="url(#bg)"{" filter=\"url(#s)\"" if shadow else ""}/>'
    sheen = f'<rect x="{x}" y="{x}" width="{w}" height="{w / 2}" rx="{radius}" fill="url(#sheen)"/>'
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>'
            f'<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{BLUE}"/><stop offset="1" stop-color="{TEAL}"/></linearGradient>'
            f'<linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFFFFF" stop-opacity="0.16"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/></linearGradient>'
            f'{shadow}</defs>{plate}{sheen}'
            f'<svg x="{gx}" y="{gy}" width="{g}" height="{g}" viewBox="{BOX}">{shapes("#FFFFFF")}</svg></svg>\n')

def write(name, text):
    with open(os.path.join(HERE, name), "w") as f: f.write(text)

def render(svg, size, out):
    subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size), svg, "-o", out], check=True)

def ico(pngs, out):
    """A .ico holding PNG images (Vista and later read them at every size)."""
    data = [open(p, "rb").read() for _, p in pngs]
    header = struct.pack("<HHH", 0, 1, len(pngs))
    offset = 6 + 16 * len(pngs)
    entries = b""
    for (size, _), blob in zip(pngs, data):
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(blob), offset)
        offset += len(blob)
    with open(out, "wb") as f: f.write(header + entries + b"".join(data))

def main():
    write("mark.svg", mark_svg())
    write("mark-mono.svg", mark_svg("#000000"))
    write("mark-white.svg", mark_svg("#FFFFFF"))
    write("app-icon-macos.svg", app_svg(False))
    write("app-icon.svg", app_svg(True))
    if "--svg" in sys.argv: return
    out = os.path.join(HERE, "generated")
    os.makedirs(out, exist_ok=True)
    # macOS: AppIcon.icns from the macOS master.
    with tempfile.TemporaryDirectory() as tmp:
        iconset = os.path.join(tmp, "AppIcon.iconset")
        os.makedirs(iconset)
        for size in (16, 32, 128, 256, 512):
            render(os.path.join(HERE, "app-icon-macos.svg"), size, os.path.join(iconset, f"icon_{size}x{size}.png"))
            render(os.path.join(HERE, "app-icon-macos.svg"), size * 2, os.path.join(iconset, f"icon_{size}x{size}@2x.png"))
        subprocess.run(["iconutil", "-c", "icns", iconset, "-o", os.path.join(out, "AppIcon.icns")], check=True)
    # Windows: linxiq.ico from the full-bleed master; small sizes from the same art.
    with tempfile.TemporaryDirectory() as tmp:
        pngs = []
        for size in (16, 20, 24, 32, 40, 48, 64, 256):
            path = os.path.join(tmp, f"app-{size}.png")
            render(os.path.join(HERE, "app-icon.svg"), size, path)
            pngs.append((size, path))
        ico(pngs, os.path.join(out, "linxiq.ico"))
    # A window's own icon (linxiq-view, Windows), and the web (favicon, home screen).
    for size in (64, 96, 180, 192, 512):
        render(os.path.join(HERE, "app-icon.svg"), size, os.path.join(out, f"app-{size}.png"))
    with open(os.path.join(out, "favicon.svg"), "w") as f: f.write(app_svg(True))
    print("written to", out)

if __name__ == "__main__":
    main()
