"""Step 3 — bank logos with transparent backgrounds, plus short names / brand colours.

    python -I collect/logos.py

For each bank in seeds.json: download the logo; SVG is rasterised with PyMuPDF
(keeps transparency); a raster without alpha gets its flat background removed
by flood-filling from the borders. The result is trimmed to its content, scaled
to 128 px high and saved as web/public/logos/<id>.png. The brand colour is the
dominant saturated colour of the logo. Writes collect/banks.json.
"""
from __future__ import annotations

import colorsys
import io
import json
import re
from collections import Counter
from pathlib import Path

import fitz
import requests
import urllib3

urllib3.disable_warnings()
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SEEDS = ROOT / "collect" / "seeds.json"
OUT_DIR = ROOT / "web" / "public" / "logos"
RAW_DIR = ROOT / "data" / "logos-raw"
BANKS = ROOT / "collect" / "banks.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

STATE_OWNED = {"cbe", "dbe"}
SHORT = {
    "cbe": "CBE", "dbe": "DBE", "awash": "Awash", "dashen": "Dashen", "boa": "Abyssinia", "abyssinia": "Abyssinia",
    "wegagen": "Wegagen", "hibret": "Hibret", "nib": "Nib", "coop": "Coopbank", "cbo": "Coopbank", "lion": "Lion", "anbesa": "Lion", "siket": "Siket",
    "oromia": "Oromia", "zemen": "Zemen", "bunna": "Bunna", "berhan": "Berhan", "abay": "Abay", "addis": "Addis",
    "global": "Global", "enat": "Enat", "tsehay": "Tsehay", "amhara": "Amhara", "siinqee": "Siinqee",
    "goh": "Goh Betoch", "gohbetoch": "Goh Betoch", "ahadu": "Ahadu", "hijra": "Hijra", "zamzam": "ZamZam",
    "gadaa": "Gadaa", "shabelle": "Shabelle", "tsedey": "Tsedey", "sidama": "Sidama", "rammis": "Rammis", "omo": "Omo",
}


def short_name(bid: str, name: str) -> str:
    if bid in SHORT:
        return SHORT[bid]
    s = re.sub(r"\b(S\.?C\.?|Share Company|International|Bank|of Ethiopia|Ethiopia)\b", "", name, flags=re.I)
    return " ".join(s.split()) or name


def fetch(url: str, referer: str | None = None) -> bytes:
    h = {"User-Agent": UA}
    if referer:
        h["Referer"] = referer  # some sites (Tsehay) 403 hotlinked images
    try:
        r = requests.get(url, headers=h, timeout=60)
    except requests.exceptions.SSLError:  # incomplete chain on several bank sites
        r = requests.get(url, headers=h, timeout=60, verify=False)
    r.raise_for_status()
    return r.content


_browser = None


def rasterise_svg(data: bytes) -> Image.Image:
    """Render SVG in headless Chromium (full CSS: class-based fills, embedded fonts),
    transparent background. PyMuPDF's renderer drops <style> rules."""
    global _browser
    import base64
    from playwright.sync_api import sync_playwright
    if _browser is None:
        _browser = sync_playwright().start().chromium.launch()
    page = _browser.new_page(viewport={"width": 1600, "height": 1600}, device_scale_factor=1)
    src = "data:image/svg+xml;base64," + base64.b64encode(data).decode()
    page.set_content(f'<html><body style="margin:0;background:transparent"><img id=i src="{src}" style="height:512px;width:auto;display:block"></body></html>')
    page.wait_for_function("document.getElementById('i').complete")
    png = page.locator("#i").screenshot(omit_background=True)
    page.close()
    return Image.open(io.BytesIO(png)).convert("RGBA")


def theme_variant(img: Image.Image, mode: str) -> Image.Image:
    """Make the neutral (grey/black/white) parts of a logo legible on a light or
    dark surface: dark neutrals become light on dark mode, light neutrals become
    dark on light mode. Coloured parts are untouched."""
    out = img.copy()
    px = out.load()
    for y in range(out.height):
        for x in range(out.width):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            h, l, s_ = colorsys.rgb_to_hls(r / 255, g / 255, b / 255)
            neutral = s_ <= 0.22 or l <= 0.12 or l >= 0.9
            if mode == "dark" and l < 0.34:
                # dark ink (black text, navy/maroon wordmarks) -> light, hue kept for coloured ink
                l2, s2 = (0.93 - l * 0.5, s_ * 0.3) if neutral else (0.80 - l * 0.4, min(1.0, s_ * 0.9))
            elif mode == "light" and l > 0.82 and neutral:
                l2, s2 = 0.12 + (1 - l) * 0.5, s_ * 0.3
            else:
                continue
            r2, g2, b2 = colorsys.hls_to_rgb(h, l2, s2)
            px[x, y] = (round(r2 * 255), round(g2 * 255), round(b2 * 255), a)
    return out


def has_alpha(img: Image.Image) -> bool:
    if img.mode not in ("RGBA", "LA", "P"):
        return False
    a = img.convert("RGBA").getchannel("A")
    return a.getextrema()[0] < 250


def remove_background(img: Image.Image, tol: int = 28) -> Image.Image:
    """Flood-fill the border-connected background colour to transparent."""
    img = img.convert("RGBA")
    w, h = img.size
    corners = [img.getpixel((0, 0)), img.getpixel((w - 1, 0)), img.getpixel((0, h - 1)), img.getpixel((w - 1, h - 1))]
    bg = Counter(c[:3] for c in corners).most_common(1)[0][0]
    marker = (1, 2, 3, 0)
    for x, y in [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]:
        if max(abs(a - b) for a, b in zip(img.getpixel((x, y))[:3], bg)) <= tol:
            ImageDraw.floodfill(img, (x, y), marker, thresh=tol)
    px = img.load()
    for y in range(h):
        for x in range(w):
            if px[x, y] == marker:
                px[x, y] = (0, 0, 0, 0)
    return img


def trim(img: Image.Image) -> Image.Image:
    box = img.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
    return img.crop(box) if box else img


def brand_color(img: Image.Image) -> str | None:
    small = img.copy()
    small.thumbnail((96, 96))
    counts: Counter = Counter()
    for r, g, b, a in small.getdata():
        if a < 200:
            continue
        h, l, s = colorsys.rgb_to_hls(r / 255, g / 255, b / 255)
        if s < 0.35 or l < 0.12 or l > 0.85:
            continue  # skip greys, black, white
        counts[(r // 16 * 16 + 8, g // 16 * 16 + 8, b // 16 * 16 + 8)] += 1
    if not counts:
        return None
    r, g, b = counts.most_common(1)[0][0]
    return f"#{r:02x}{g:02x}{b:02x}"


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    seeds = json.loads(SEEDS.read_text(encoding="utf-8"))["banks"]
    out = json.loads(BANKS.read_text(encoding="utf-8")) if BANKS.exists() else {}
    for b in seeds:
        bid = b["id"]
        entry = out.get(bid, {})
        entry.update({"name": b["name"], "short_name": entry.get("short_name") or short_name(bid, b["name"]),
                      "ownership": "state" if bid in STATE_OWNED else "private"})
        url = b.get("logo")
        if not url:
            print(f"{bid}: no logo url")
            out[bid] = entry
            continue
        try:
            data = fetch(url, b.get("homepage"))
            ext = "svg" if (b.get("logo_format") == "svg" or url.lower().split("?")[0].endswith(".svg") or data[:200].lstrip().startswith((b"<svg", b"<?xml"))) else "img"
            (RAW_DIR / f"{bid}.{ 'svg' if ext == 'svg' else 'bin'}").write_bytes(data)
            img = rasterise_svg(data) if ext == "svg" else Image.open(io.BytesIO(data))
            how = "svg" if ext == "svg" else ("alpha" if has_alpha(img) else "bg-removed")
            img = img.convert("RGBA") if how != "bg-removed" else remove_background(img)
            img = trim(img)
            img = img.resize((max(1, round(img.width * 128 / img.height)), 128), Image.LANCZOS)
            theme_variant(img, "light").save(OUT_DIR / f"{bid}.png", optimize=True)
            theme_variant(img, "dark").save(OUT_DIR / f"{bid}-dark.png", optimize=True)
            entry.update({"logo": f"/logos/{bid}.png", "logo_dark": f"/logos/{bid}-dark.png", "logo_aspect": round(img.width / img.height, 3), "logo_how": how,
                          "brand_color": b.get("brand_color") or brand_color(img)})
            print(f"{bid}: {how} {img.size} {entry['brand_color']}")
        except Exception as e:
            print(f"{bid}: ! {e}")
        out[bid] = entry
    BANKS.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
