"""Step 5 — host the report PDFs on Cloudinary so citations open the exact page.

The site serves /reports/<report_id>.pdf by proxying reports.pdf_url (see
web/src/app/reports/[file]/route.ts). This script uploads each report that has
extracted data and records the URL in data/pdf_hosting.json, which build_db.py
writes into reports.pdf_url — so a finished upload reaches the live site with
the next incremental D1 push.

Cloudinary's free plan refuses files over 10 MB, and most annual reports are
bigger. Those are re-saved with their images downsampled (text, vectors and page
numbering untouched, so #page=N still lands on the cited page), stepping the
image resolution down until the file fits. A report that still doesn't fit keeps
falling back to the bank's own URL.

    python -I collect/upload_pdfs.py [report_id ...] [--force] [--max N]
Needs CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET (in ../.env).
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import subprocess
import tempfile
import time
from pathlib import Path

import pymupdf
import requests

ROOT = Path(__file__).resolve().parent.parent
HOSTED = ROOT / "data" / "pdf_hosting.json"
LIMIT = 10 * 1024 * 1024 - 64 * 1024  # free-plan cap, with a little headroom
# (dpi for other pages, dpi for cited pages); None = one resolution for the whole file
# explicit flags: MuPDF's defaults access-violate on some scanned reports (abay-2022)
IMG = dict(lossy=True, lossless=True, bitonal=True, color=True, gray=True)
TIERS = [(150, None), (110, 220), (90, 170), (72, 150), (60, 130), (50, 110)]


sys.path.insert(0, str(Path(__file__).resolve().parent))  # -I leaves the script's folder off sys.path
from envfile import load_env  # noqa: E402  (repo .env, then the folder above)


def key_pages(rid: str) -> set[int]:
    """0-based pages a reader lands on from a citation: every page a stored figure,
    statement line or note row cites, plus the statement and note pages."""
    out: set[int] = set()
    ex = ROOT / "data" / "extracted" / f"{rid}.json"
    if ex.exists():
        e = json.loads(ex.read_text(encoding="utf-8"))
        out |= {p for ps in (e.get("statement_pages") or {}).values() for p in ps}
        out |= {f["page"] for f in e.get("facts", []) if f.get("page")}
    de = ROOT / "data" / "detail" / f"{rid}.json"
    if de.exists():
        d = json.loads(de.read_text(encoding="utf-8"))
        out |= set(d.get("note_pages") or [])
        out |= {ln["page"] for ln in d.get("lines", []) if ln.get("page")}
        out |= {r["page"] for b in d.get("breakdowns", []) for r in b["rows"] if r.get("page")}
    return {p - 1 for p in out if isinstance(p, int) and p >= 1}


def _tmp() -> Path:
    fd, name = tempfile.mkstemp(suffix=".pdf")
    os.close(fd)  # Windows: PyMuPDF can't replace a file that is still open
    return Path(name)


def _rewrite(src: Path, dpi: int, quality: int, cache: dict) -> Path | None:
    """src with its images resampled to `dpi`, made in a child process: MuPDF's
    rewrite_images access-violates when called twice in one process (abay-2022),
    though each call works alone. None if the child crashed."""
    if (dpi, quality) not in cache:
        out = _tmp()
        # the crash depends on the (dpi, quality) pair, not just the file: 72 dpi at q55
        # dies on abay-2022 where q75 is fine, so retry once at another quality
        for q in dict.fromkeys((quality, 75, 60)):
            r = subprocess.run([sys.executable, "-I", __file__, "--rewrite", str(src), str(out), str(dpi), str(q)],
                               capture_output=True, text=True, timeout=1800)
            if r.returncode == 0 and out.stat().st_size:
                break
            print(f"    rewrite at {dpi} dpi q{q} crashed (exit {r.returncode})")
        else:
            out.unlink(missing_ok=True)
            out = None
        cache[(dpi, quality)] = out
    return cache[(dpi, quality)]


def shrink(src: Path, keys: set[int]) -> tuple[Path, str] | str | None:
    """A copy under LIMIT, or None. Pages a citation points at keep a readable
    resolution (scanned statements ARE images); the rest are squeezed harder.
    Pages are swapped in place, so page numbers never move."""
    ratio = src.stat().st_size / LIMIT
    start = 0 if ratio < 1.6 else 1 if ratio < 3 else 2 if ratio < 6 else 3
    cache: dict = {}
    crashed = False
    try:
        for other, key in TIERS[start:]:
            low = _rewrite(src, other, 55 if key else 75, cache)
            hi = _rewrite(src, key, 80, cache) if key and keys else None
            if not low or (key and keys and not hi):
                crashed = True
                continue
            out = _tmp()
            doc = pymupdf.open(low)
            if hi:
                h = pymupdf.open(hi)
                for i in sorted(k for k in keys if k < len(doc)):
                    doc.delete_page(i)
                    doc.insert_pdf(h, from_page=i, to_page=i, start_at=i)
                h.close()
            doc.save(out, garbage=4, deflate=True, deflate_images=True, deflate_fonts=True, use_objstms=1)
            doc.close()
            if out.stat().st_size <= LIMIT:
                return out, (f"{len(keys)} cited pages at {key} dpi, rest at {other} dpi" if hi else f"images at {other} dpi")
            out.unlink()
        # every tier ran and none fit -> genuinely too big; a tier that never ran
        # (MuPDF crash, or 0xC0000142 when the box is out of memory) proves nothing
        return "crashed" if crashed else None
    finally:
        for p in cache.values():
            if p:
                p.unlink(missing_ok=True)


def rewrite(src: str, out: str, dpi: int, quality: int) -> None:
    doc = pymupdf.open(src)
    doc.rewrite_images(**IMG, dpi_threshold=dpi + 10, dpi_target=dpi, quality=quality)
    doc.save(out, garbage=3, deflate=True)
    doc.close()


def upload(path: Path, public_id: str) -> dict:
    cloud, key, secret = (os.environ[k] for k in ("CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"))
    params = {"public_id": public_id, "overwrite": "true", "invalidate": "true", "timestamp": str(int(time.time()))}
    to_sign = "&".join(f"{k}={params[k]}" for k in sorted(params)) + secret
    params["signature"] = hashlib.sha1(to_sign.encode()).hexdigest()
    params["api_key"] = key
    with open(path, "rb") as f:
        r = requests.post(f"https://api.cloudinary.com/v1_1/{cloud}/raw/upload", data=params,
                          files={"file": (public_id.split("/")[-1], f, "application/pdf")}, timeout=600)
    if r.status_code != 200:
        # error bodies never contain the secret, but keep them short
        raise RuntimeError(f"HTTP {r.status_code}: {r.text[:200]}")
    return r.json()


def signed_download(public_id: str) -> str:
    cloud, key, secret = (os.environ[k] for k in ("CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"))
    p = {"public_id": public_id, "type": "upload", "timestamp": str(int(time.time()))}
    p["signature"] = hashlib.sha1(("&".join(f"{k}={p[k]}" for k in sorted(p)) + secret).encode()).hexdigest()
    p["api_key"] = key
    return requests.Request("GET", f"https://api.cloudinary.com/v1_1/{cloud}/raw/download", params=p).prepare().url


def main(argv: list[str]) -> None:
    load_env()
    only = [a for a in argv if not a.startswith("--")]
    force = "--force" in argv
    cap = int(argv[argv.index("--max") + 1]) if "--max" in argv else 10**9
    if "--max" in argv:
        only = [a for a in only if a != argv[argv.index("--max") + 1]]
    todo = 0
    hosted = json.loads(HOSTED.read_text(encoding="utf-8")) if HOSTED.exists() else {}
    have = {p.stem for p in (ROOT / "data" / "extracted").glob("*.json")}
    selection = json.loads((ROOT / "data" / "selection.json").read_text(encoding="utf-8"))
    for s in selection:
        rid = f"{s['bank_id']}-{s['fiscal_year']}"
        if rid not in have or (only and rid not in only and s["bank_id"] not in only):
            continue
        prev = hosted.get(rid) or {}
        if prev.get("source_sha256") == s["sha256"] and prev.get("url") and not force:
            continue
        if prev.get("source_sha256") == s["sha256"] and prev.get("too_big") and not force:
            continue
        todo += 1
        if todo > cap:
            continue  # counted, not attempted: the caller sees how many are left
        src = ROOT / s["path"]
        size = src.stat().st_size
        t0 = time.time()
        tmp, how = None, "original"
        try:
            if size > LIMIT:
                got = shrink(src, key_pages(rid))
                if got == "crashed":
                    print(f"  {rid}: shrinking crashed at some resolutions; not marked too big, retried next run")
                    continue
                if not got:
                    hosted[rid] = {"source_sha256": s["sha256"], "too_big": True, "bytes": size}
                    print(f"  {rid}: {size / 2**20:.0f} MB, still over 10 MB after downsampling — stays on the bank's URL")
                    continue
                tmp, how = got
            res = upload(tmp or src, f"etbanks/{rid}.pdf")
            # sanity: the signed download (what the site uses: free accounts deny public PDF
            # delivery) must hand back the PDF itself
            head = requests.get(signed_download(f"etbanks/{rid}.pdf"), headers={"range": "bytes=0-4"}, timeout=60)
            if not head.content.startswith(b"%PDF"):
                raise RuntimeError(f"delivery check failed: HTTP {head.status_code} {head.content[:40]!r}")
            hosted[rid] = {"url": res["secure_url"], "bytes": res["bytes"], "source_sha256": s["sha256"],
                           "source_bytes": size, "compressed": how}
            print(f"  {rid}: {size / 2**20:.1f} MB -> {res['bytes'] / 2**20:.1f} MB ({how}), {time.time() - t0:.0f}s")
        except Exception as e:
            print(f"  {rid}: FAILED {str(e)[:200]}")
        finally:
            if tmp:
                tmp.unlink(missing_ok=True)
            HOSTED.write_text(json.dumps(hosted, indent=1), encoding="utf-8")
    left = max(0, todo - cap)
    print("PDFS DONE" if not left else f"pdfs: {left} left")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--rewrite"]:
        _, _, src, out, dpi, quality = sys.argv
        rewrite(src, out, int(dpi), int(quality))
    else:
        main(sys.argv[1:])
