"""Build the data package: every report PDF plus everything extracted from them,
with a script that moves it all onto the recipient's own Cloudinary (and,
optionally, loads the database into their own Cloudflare D1).

    python -I collect/make_package.py              # -> dist/etbanks-data-YYYYMMDD.zip
    python -I collect/make_package.py --no-pdfs    # small test package, no PDFs
    python -I collect/make_package.py --no-zip     # leave the folder, skip zipping

Layout of the package (the zip holds one top-level folder):

    publish.py, requirements.txt, README.txt   the uploader (collect/package/)
    reports.json      one entry per report: bank, year, file, source URL, sha256, cited pages
    pdfs/<id>.pdf     the report as downloaded from the bank, unmodified
    db/               schema.sql + etbanks.sql (complete D1 load) + parts/ (per report)
    data/             extraction JSON (pass A / B+C), page text, OCR cache, QA report,
                      download manifest

Only reports that made it into the database are packaged (data/extracted/<id>.json).
Run collect/build_db.py first so db/ matches data/.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import sys
import zipfile
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DB = ROOT / "web" / "db"
TEMPLATE = Path(__file__).resolve().parent / "package"


def key_pages(rid: str) -> list[int]:
    """1-based pages a citation can land on (statements, notes, every cited figure):
    the uploader keeps these sharp if it has to shrink a PDF. Same rule as upload_pdfs.py."""
    out: set[int] = set()
    ex = DATA / "extracted" / f"{rid}.json"
    if ex.exists():
        e = json.loads(ex.read_text(encoding="utf-8"))
        out |= {p for ps in (e.get("statement_pages") or {}).values() for p in ps}
        out |= {f["page"] for f in e.get("facts", []) if f.get("page")}
    de = DATA / "detail" / f"{rid}.json"
    if de.exists():
        d = json.loads(de.read_text(encoding="utf-8"))
        out |= set(d.get("note_pages") or [])
        out |= {ln["page"] for ln in d.get("lines", []) if ln.get("page")}
        out |= {r["page"] for b in d.get("breakdowns", []) for r in b["rows"] if r.get("page")}
    return sorted(p for p in out if isinstance(p, int) and p >= 1)


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main(argv: list[str]) -> int:
    with_pdfs = "--no-pdfs" not in argv
    name = f"etbanks-data-{date.today():%Y%m%d}" + ("" if with_pdfs else "-nopdfs")
    out = ROOT / "dist" / name
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    selection = json.loads((DATA / "selection.json").read_text(encoding="utf-8"))
    have = {p.stem for p in (DATA / "extracted").glob("*.json")}
    reports, missing = [], []
    for s in selection:
        rid = f"{s['bank_id']}-{s['fiscal_year']}"
        if rid not in have:
            continue
        src = ROOT / s["path"]
        if not src.exists():
            missing.append(rid)
            continue
        reports.append({
            "id": rid, "bank_id": s["bank_id"], "fiscal_year": s["fiscal_year"],
            "file": f"pdfs/{rid}.pdf", "bytes": src.stat().st_size, "sha256": s["sha256"],
            "source_url": s["url"], "pages": s.get("pages"), "key_pages": key_pages(rid),
        })
        if with_pdfs:
            (out / "pdfs").mkdir(exist_ok=True)
            shutil.copy2(src, out / "pdfs" / f"{rid}.pdf")
    if missing:
        print(f"!! {len(missing)} report PDF(s) missing on disk, not packaged: {', '.join(missing)}")
    if with_pdfs:
        bad = [r["id"] for r in reports if sha256(out / r["file"]) != r["sha256"]]
        if bad:
            print(f"!! sha256 mismatch (PDF changed since selection.json): {', '.join(bad)}")
            return 1
    (out / "reports.json").write_text(json.dumps(reports, indent=1), encoding="utf-8")

    # database: what push_d1.py / `npm run db:*` load
    (out / "db").mkdir()
    for f in ("schema.sql", "etbanks.sql"):
        shutil.copy2(DB / f, out / "db" / f)
    shutil.copytree(DB / "parts", out / "db" / "parts")

    # extraction outputs and the intermediate text, so the pipeline can rebuild without re-OCR
    (out / "data").mkdir()
    for d in ("extracted", "detail", "pages", "ocr"):
        if (DATA / d).exists():
            shutil.copytree(DATA / d, out / "data" / d)
    for f in ("qa.json", "manifest.json", "selection.json"):
        if (DATA / f).exists():
            shutil.copy2(DATA / f, out / "data" / f)

    for f in TEMPLATE.iterdir():
        if f.is_file():
            shutil.copy2(f, out / f.name)

    size = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    print(f"{len(reports)} reports, {size / 2**30:.2f} GB in {out}")
    if "--no-zip" in argv:
        return 0
    zpath = out.with_suffix(".zip")
    with zipfile.ZipFile(zpath, "w", allowZip64=True) as z:
        for p in sorted(out.rglob("*")):
            if p.is_file():
                # PDFs are already compressed; deflating them only costs time
                z.write(p, Path(name) / p.relative_to(out),
                        compress_type=zipfile.ZIP_STORED if p.suffix == ".pdf" else zipfile.ZIP_DEFLATED)
    shutil.rmtree(out)
    print(f"-> {zpath} ({zpath.stat().st_size / 2**30:.2f} GB)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
