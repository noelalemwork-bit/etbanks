"""Step 1 — collect annual-report PDFs.

Reads seeds.json (bank list, report pages, known PDF links), crawls each bank's
report pages one level deep for more PDF links that look like annual reports,
works out which fiscal year each PDF covers (from the link text, then from the
PDF's own first pages), and downloads them to data/pdfs/<bank>/.

    python -I collect/fetch_reports.py              # all banks
    python -I collect/fetch_reports.py awash cbe    # some banks
    python -I collect/fetch_reports.py --discover   # crawl only, print candidates

Writes data/manifest.json: one entry per downloaded PDF with url, sha256, page
count, fiscal year and how that year was determined.
"""
from __future__ import annotations

import datetime
import hashlib
import json
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urljoin, urlparse

import fitz  # PyMuPDF
import requests
import urllib3

urllib3.disable_warnings()
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent.parent
SEEDS = ROOT / "collect" / "seeds.json"
PDF_DIR = ROOT / "data" / "pdfs"
MANIFEST = ROOT / "data" / "manifest.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
WANT_YEARS = {2022, 2023, 2024, 2025, 2026}  # FY 2021/22 .. 2025/26

LOCK = threading.Lock()
S = requests.Session()
S.headers.update({"User-Agent": UA, "Accept-Language": "en"})

REPORT_WORDS = re.compile(r"annual[\s_-]*report|financial[\s_-]*statement|audited|annual[\s_-]*financial", re.I)
SKIP_WORDS = re.compile(r"quarter|q[1-4]\b|interim|half[\s_-]*year|semi|brochure|tariff|vacancy|bid|tender|policy|procedure|amharic", re.I)


def fy_from_text(s: str) -> tuple[int | None, str]:
    """Fiscal-year end (Gregorian) from a link/file name. Returns (year, how)."""
    s = s.replace("%20", " ")
    m = re.search(r"(20\d\d)\s*[-/_–]\s*(20)?(\d\d)\b", s)
    if m:
        a, b = int(m.group(1)), int(m.group(3))
        if (a + 1) % 100 == b:
            return a + 1, "range"
    m = re.search(r"\b(20[01]\d)\s*(?:E\.?\s*C\.?|EC)\b", s, re.I)  # Ethiopian calendar: FY ends Sene 30 of EC year = GC year + 8
    if m:
        return int(m.group(1)) + 8, "ethiopian-calendar"
    m = re.search(r"\b(20[12]\d)\b", s)
    if m and int(m.group(1)) >= 2015:
        return int(m.group(1)), "single-year"
    return None, ""


MONTHS = "june|jun|july|jul"


def fy_from_pdf(path: Path) -> tuple[int | None, str]:
    """Look for the balance-sheet date ('30 June 2024' / 'June 30, 2024') on the first pages."""
    doc = fitz.open(path)
    counts: dict[int, int] = {}
    for i in range(min(len(doc), 40)):
        t = doc[i].get_text("text")
        for m in re.finditer(rf"(?:30(?:th)?\s+(?:{MONTHS})[a-z]*,?\s+(20\d\d))|(?:(?:{MONTHS})[a-z]*\s+30(?:th)?,?\s+(20\d\d))", t, re.I):
            y = int(m.group(1) or m.group(2))
            counts[y] = counts.get(y, 0) + 1
    doc.close()
    how = f"pdf-dates {dict(sorted(counts.items()))}"
    # strategy pages ("by 30 June 2030") are not balance-sheet dates
    counts = {y: n for y, n in counts.items() if y <= datetime.date.today().year}
    if not counts or max(counts.values()) < 3:
        return None, how  # too thin to overrule the file name
    # The current year is the LATEST date that appears repeatedly (comparatives show the prior year too).
    top = max(counts.values())
    frequent = [y for y, n in counts.items() if n >= max(2, top / 4)]
    return max(frequent), how


INSECURE_HOSTS: set[str] = set()


def get(url: str, **kw):
    """GET with retries. Several bank sites serve an incomplete certificate chain;
    for those hosts we fall back to verify=False (public documents; integrity is
    checked by the %PDF magic and recorded sha256)."""
    timeout = kw.pop("timeout", 60)
    host = urlparse(url).netloc
    for attempt in range(3):
        try:
            return S.get(url, timeout=timeout, verify=host not in INSECURE_HOSTS, **kw)
        except requests.exceptions.SSLError:
            if host in INSECURE_HOSTS:
                raise
            print(f"  ~ incomplete TLS chain at {host}; retrying without verification")
            INSECURE_HOSTS.add(host)
        except requests.RequestException as e:
            if attempt == 2:
                raise
            time.sleep(2 + attempt * 3)


def discover(bank: dict) -> list[dict]:
    """PDF links on the bank's report pages (and one level of same-site subpages that look report-related)."""
    found: dict[str, dict] = {}
    pages = list(dict.fromkeys(bank.get("report_pages") or []))
    seen_pages = set()
    while pages:
        page = pages.pop(0)
        if page in seen_pages or len(seen_pages) > 12:
            continue
        seen_pages.add(page)
        try:
            r = get(page, timeout=40)
        except Exception as e:
            print(f"  ! {page}: {e}")
            continue
        if r.status_code != 200 or "html" not in r.headers.get("content-type", ""):
            continue
        soup = BeautifulSoup(r.text, "html.parser")
        host = urlparse(page).netloc
        for a in soup.find_all("a", href=True):
            href = urljoin(page, a["href"].strip())
            text = " ".join(a.get_text(" ").split()) or a.get("title", "")
            blob = f"{text} {href}"
            if href.lower().split("?")[0].endswith(".pdf"):
                if REPORT_WORDS.search(blob) and not SKIP_WORDS.search(blob):
                    found.setdefault(href, {"url": href, "anchor": text[:200]})
            elif urlparse(href).netloc == host and re.search(r"annual|report|investor|financial", href, re.I) and len(seen_pages) < 8:
                pages.append(href)
        time.sleep(0.5)
    return list(found.values())


def download(url: str, dest: Path) -> bool:
    r = get(url, timeout=180, stream=True)
    if r.status_code != 200:
        print(f"  ! HTTP {r.status_code} {url}")
        return False
    tmp = dest.with_suffix(".part")
    with open(tmp, "wb") as f:
        for chunk in r.iter_content(1 << 16):
            f.write(chunk)
    with open(tmp, "rb") as f:
        if f.read(5) != b"%PDF-":
            print(f"  ! not a PDF: {url}")
            tmp.unlink()
            return False
    tmp.replace(dest)
    return True


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def main(argv: list[str]):
    seeds = json.loads(SEEDS.read_text(encoding="utf-8"))["banks"]
    only = [a for a in argv if not a.startswith("--")]
    discover_only = "--discover" in argv
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8")) if MANIFEST.exists() else []
    by_url = {m["url"]: m for m in manifest}

    def do_bank(bank):
        if only and bank["id"] not in only:
            return
        print(f"\n== {bank['id']}: {bank['name']}")
        # seeds.json links were verified (%PDF magic) by the discovery pass (collect/discovery/);
        # --crawl additionally re-crawls the report pages for links added since.
        candidates = {r["url"]: {"url": r["url"], "anchor": r.get("fiscal_year", ""), "kind": r.get("kind")}
                      for r in bank.get("reports", []) if r.get("verified") and re.fullmatch(r"20\d\d/\d\d", r.get("fiscal_year", ""))}
        if "--crawl" in argv:
            for c in discover(bank):
                candidates.setdefault(c["url"], c)
        for c in candidates.values():
            fy, how = fy_from_text(f"{c.get('anchor', '')} {Path(urlparse(c['url']).path).name}")
            c["fy_hint"], c["fy_hint_how"] = fy, how
            print(f"  {fy or '????'} {how:<18} {c['url']}")
        if discover_only:
            return

        for c in candidates.values():
            if c["url"] in by_url:
                continue
            if c["fy_hint"] and c["fy_hint"] not in WANT_YEARS:
                continue
            d = PDF_DIR / bank["id"]
            d.mkdir(parents=True, exist_ok=True)
            u = urlparse(c["url"])
            # download-manager links (?wpdmdl=8055) have no path stem: name them from the query
            stem = Path(u.path).stem or u.query
            name = re.sub(r"[^a-z0-9]+", "-", stem.lower()).strip("-")[:60] or hashlib.sha1(c["url"].encode()).hexdigest()[:12]
            if any(e["path"].endswith(f"/{name}.pdf") and e["url"] != c["url"] for e in manifest):
                name += "-" + hashlib.sha1(c["url"].encode()).hexdigest()[:6]  # same file name, different document
            dest = d / f"{name}.pdf"
            print(f"  ↓ {c['url']}")
            try:
                if not dest.exists() and not download(c["url"], dest):
                    continue
            except Exception as e:
                print(f"  ! {e}")
                continue
            fy_pdf, how_pdf = fy_from_pdf(dest)
            doc = fitz.open(dest)
            pages, text_chars = len(doc), sum(len(doc[i].get_text("text")) for i in range(min(len(doc), 10)))
            doc.close()
            entry = {
                "bank_id": bank["id"], "url": c["url"], "path": str(dest.relative_to(ROOT)).replace("\\", "/"),
                "sha256": sha256(dest), "bytes": dest.stat().st_size, "pages": pages,
                "text_layer": text_chars > 2000, "kind": c.get("kind"),
                "fy_hint": c["fy_hint"], "fy_hint_how": c["fy_hint_how"],
                "fy_pdf": fy_pdf, "fy_pdf_how": how_pdf,
                "fiscal_year": fy_pdf or c["fy_hint"],
            }
            with LOCK:
                manifest.append(entry)
                by_url[c["url"]] = entry
                MANIFEST.write_text(json.dumps(manifest, indent=1), encoding="utf-8")
            print(f"    -> FY{entry['fiscal_year']} ({how_pdf or c['fy_hint_how']}), {pages} pages, text={entry['text_layer']}")
            time.sleep(1)


    with ThreadPoolExecutor(6) as ex:
        list(ex.map(do_bank, seeds))

    MANIFEST.write_text(json.dumps(manifest, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main(sys.argv[1:])
