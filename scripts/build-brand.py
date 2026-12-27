#!/usr/bin/env python3
"""Builds every Q-Kuber logo and icon the web and iOS apps use from the supplied artwork in
kuber-assets/q-kuber/source. Maroon and gold is the light theme; blue is the dark theme. Needs Pillow.
Run from anywhere: python3 scripts/build-brand.py"""
import json
from pathlib import Path
from PIL import Image, ImageChops, ImageDraw, ImageFilter

root = Path(__file__).resolve().parent.parent
source = root / "kuber-assets/q-kuber/source"
static = root / "apps/web/static"
appiconset = root / "ios/Kuber/Kuber/Assets.xcassets/AppIcon.appiconset"
NIGHT = (4, 6, 12)  # the dark theme's page colour


def load(name: str) -> Image.Image:
    return Image.open(source / name).convert("RGB")


def cut_out(image: Image.Image, is_background) -> Image.Image:
    """Makes the background transparent: only what is connected to the corners, so white inside the art stays."""
    candidates = Image.new("L", image.size)
    candidates.putdata([255 if is_background(p) else 0 for p in image.getdata()])
    w, h = image.size
    for corner in ((0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)):
        if candidates.getpixel(corner) == 255:
            ImageDraw.floodfill(candidates, corner, 128)
    alpha = candidates.point(lambda v: 0 if v == 128 else 255).filter(ImageFilter.MinFilter(3)).filter(ImageFilter.GaussianBlur(1))
    out = image.convert("RGBA")
    out.putalpha(alpha)
    return out


def square(image: Image.Image, margin: float = 0.01) -> Image.Image:
    """Crops to the art and centres it on a transparent square."""
    art = image.crop(image.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox())
    side = round(max(art.size) * (1 + 2 * margin))
    out = Image.new("RGBA", (side, side))
    out.alpha_composite(art, ((side - art.width) // 2, (side - art.height) // 2))
    return out


def near(colour, tolerance):
    return lambda p: sum(abs(a - b) for a, b in zip(p, colour)) <= tolerance


def pale(p) -> bool:  # white and the soft grey shadow around it
    return min(p) > 120 and max(p) - min(p) < 38


def save(image: Image.Image, path: Path, size: int) -> None:
    image.resize((size, size), Image.LANCZOS).save(path, optimize=True)


maroon_tile = load("mark-maroon.jpg")
cut = cut_out(maroon_tile, near(maroon_tile.getpixel((3, 3)), 45))
shape = Image.new("L", cut.size)                      # the ring and its tail; trims the glow that spills past them
draw = ImageDraw.Draw(shape)
draw.ellipse((82, 73, 1118, 1109), fill=255)
draw.rectangle((700, 860, 1253, 1253), fill=255)
cut.putalpha(ImageChops.multiply(cut.getchannel("A"), shape.filter(ImageFilter.GaussianBlur(1))))
maroon = square(cut)
blue = square(cut_out(load("mark-blue.jpg"), pale))

# The mark beside the name in the web app, one per theme.
save(maroon, static / "mark-light.png", 256)
save(blue, static / "mark-dark.png", 256)

# Browser tab icons, one per theme.
for size in (16, 32):
    save(maroon, static / f"favicon-{size}x{size}.png", size)
save(blue, static / "favicon-dark-32x32.png", 32)
maroon.resize((48, 48), Image.LANCZOS).save(static / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])

# Home screen icons are square and opaque.
for name, size in (("icon-512.png", 512), ("icon-192.png", 192), ("apple-touch-icon.png", 180)):
    save(maroon_tile, static / name, size)
save(maroon_tile, appiconset / "icon-1024.png", 1024)
night = Image.new("RGBA", (1254, 1254), NIGHT + (255,))
night.alpha_composite(blue.resize((1130, 1130), Image.LANCZOS), (62, 62))
save(night.convert("RGB"), appiconset / "icon-1024-dark.png", 1024)
(appiconset / "Contents.json").write_text(json.dumps({"images": [
    {"filename": "icon-1024.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"},
    {"appearances": [{"appearance": "luminosity", "value": "dark"}],
     "filename": "icon-1024-dark.png", "idiom": "universal", "platform": "ios", "size": "1024x1024"},
], "info": {"author": "xcode", "version": 1}}, indent=2) + "\n")


def wordmark(name: str, lighten_text: bool) -> Image.Image:
    art = load(name)
    out = cut_out(art, lambda p: min(p) > 232)
    px = out.load()
    w, h = out.size
    for y in range(h):
        for x in range(740, w):  # right of the emblem there is only lettering: clear the white inside B and R too
            r, g, b, a = px[x, y]
            if min(r, g, b) > 232:
                px[x, y] = (r, g, b, 0)
    if lighten_text:  # the navy lettering would vanish on a dark page, so it is redrawn pale, same shapes
        for y in range(150, 570):
            t = min(max((y - 190) / 290, 0), 1)
            colour = (232, 244, 255) if y > 490 else tuple(round(a + (b - a) * t) for a, b in zip((255, 255, 255), (108, 196, 255)))
            for x in range(662, w):
                r, g, b = art.getpixel((x, y))
                cover = min(max((250 - r) / 190, 0), 1)
                px[x, y] = colour + (round(cover * 255),)
    out = out.crop(out.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox())
    return out.resize((960, round(out.height * 960 / out.width)), Image.LANCZOS)


wordmark("wordmark-maroon.jpg", False).save(static / "wordmark-light.png", optimize=True)
wordmark("wordmark-blue.jpg", True).save(static / "wordmark-dark.png", optimize=True)

# Link preview card, 1200 x 627: the wordmark on its own maroon.
banner = load("wordmark-on-maroon.jpg")
card = Image.new("RGB", (1200, 627), banner.getpixel((3, 640)))
banner = banner.resize((1200, 400), Image.LANCZOS)
fade = Image.new("L", banner.size, 255)
for y in range(30):
    ImageDraw.Draw(fade).line([(0, y), (1200, y)], fill=round(255 * y / 30))
    ImageDraw.Draw(fade).line([(0, 399 - y), (1200, 399 - y)], fill=round(255 * y / 30))
card.paste(banner, (0, 113), fade)
card.save(static / "og-q-kuber.png", optimize=True)
print("brand assets written")
