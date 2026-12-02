#!/usr/bin/env python3
"""Crop and tidy README screenshots after capture-readme-screenshots.mjs."""
from __future__ import annotations

import json
from pathlib import Path

from PIL import Image

SCALE = 2


def last_content_y(im: Image.Image, bg: tuple[int, int, int], x0=560, footer=80, thresh=18, min_hits=12) -> int:
    w, h = im.size
    px = im.load()
    y_end = h - footer
    for y in range(y_end - 1, 0, -2):
        hits = 0
        for x in range(x0, w - 20, 6):
            p = px[x, y]
            if sum(abs(p[i] - bg[i]) for i in range(3)) > thresh:
                hits += 1
                if hits >= min_hits:
                    return y
    return h


def save(im: Image.Image, path: Path) -> None:
    rgb = im.convert("RGB")
    q = rgb.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    q.save(path, format="PNG", optimize=True)
    print(f"  {path.name} {im.size[0]}x{im.size[1]} {path.stat().st_size // 1024}KB")


def crop_send(d: Path, theme: str) -> None:
    box = json.loads((d / f"send-{theme}-box.json").read_text())
    im = Image.open(d / f"send-{theme}-full.png").convert("RGB")
    pad = 16
    x = max(0, int((box["x"] - pad) * SCALE))
    y = max(0, int((box["y"] - pad) * SCALE))
    x2 = min(im.width, x + int((box["width"] + pad * 2) * SCALE))
    # Trim the sliver of the next card under the topic shell.
    y2 = min(im.height, y + int((box["height"] + pad * 2) * SCALE) - 40)
    save(im.crop((x, y, x2, y2)), d / f"send-{theme}.png")


def crop_home(d: Path, theme: str) -> None:
    # Cut just before the second topic card on this fixture (table + one complete card).
    im = Image.open(d / f"home-{theme}.png").convert("RGB")
    cut = 2450 if im.height > 2450 else im.height
    save(im.crop((0, 0, im.width, cut)), d / f"home-{theme}.png")


def crop_prs(d: Path, name: str) -> None:
    im = Image.open(d / f"{name}.png").convert("RGB")
    bg = im.getpixel((900, min(2200, im.height - 200)))
    y = last_content_y(im, bg)
    save(im.crop((0, 0, im.width, min(im.height, y + 64))), d / f"{name}.png")


def main() -> None:
    d = Path(__file__).resolve().parents[1] / "docs" / "screenshots"
    print("finishing", d)
    for theme in ("light", "dark"):
        if (d / f"send-{theme}-full.png").exists() and (d / f"send-{theme}-box.json").exists():
            crop_send(d, theme)
        crop_home(d, theme)
    for name in ("prs-mine-light", "prs-mine-dark", "prs-others-light", "prs-others-dark"):
        if (d / f"{name}.png").exists():
            crop_prs(d, name)
    for theme in ("light", "dark"):
        p = d / f"planner-{theme}.png"
        if p.exists():
            save(Image.open(p).convert("RGB"), p)
    for extra in list(d.glob("send-*-full.png")) + list(d.glob("send-*-box.json")):
        extra.unlink()
        print("  removed", extra.name)
    for stale in ("home.png", "my-prs.png", "send.png"):
        p = d / stale
        if p.exists():
            p.unlink()
            print("  removed", stale)


if __name__ == "__main__":
    main()
