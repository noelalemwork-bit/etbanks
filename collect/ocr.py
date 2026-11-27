"""Step 1b — OCR for pages that are pictures (scanned reports, or statements pasted
in as images inside an otherwise digital report).

Two engines, because they trade off differently:
  * Windows.Media.Ocr (built into Windows 11): ~0.3 s/page but splits or drops
    some figures. Used only to FIND the statement and note pages.
  * RapidOCR (PP-OCR models, DirectML on the GPU): every figure right on the
    test pages, but slow on CPU. Used for the pages extraction will read.

Writes data/ocr/<sha256>.json: {"pages": {"<1-based page>": {"engine": ..., "rows": [...]}}}
in the same " | " row format as extract.page_rows, which extract.py substitutes
for the empty text layer. Values extracted from those rows are still checked
against them, and the statement identities (TA = TL + TE, ...) still apply.

Runs in its own venv (onnxruntime-directml must not replace the global onnxruntime):
    collect/.venv-ocr/Scripts/python -I collect/ocr.py [bank_or_report_id ...] [--force]
"""
from __future__ import annotations

import io
import json
import re
import sys
import time
from pathlib import Path

import fitz

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "data" / "manifest.json"
OCR_DIR = ROOT / "data" / "ocr"
THIN = 300  # a page with fewer text-layer characters than this is treated as a picture

# Title patterns, scored on the OCR'd page (lower-case).
FIND = [
    (r"statement of financial position|balance sheet", 6),
    (r"statement of (profit or loss|comprehensive income)|income statement|profit (or|and) loss", 6),
    (r"statement of cash ?flows?|cash flow statement", 5),
    (r"total assets", 3), (r"total liabilities", 3), (r"interest income", 2), (r"profit before tax", 3),
    (r"deposits? from customers|customers'? deposits", 2), (r"loans? and advances", 2),
    (r"saving|demand deposits?|fixed time", 2), (r"agricultur|manufactur|domestic trade|import|export", 2),
    (r"stage ?[123]|expected credit loss", 2), (r"fees? and commission", 2), (r"personnel|salar", 1),
    (r"capital adequacy|branches|employees", 1),
]
NUM = re.compile(r"\d{1,3}(?:,\d{3})+")


def rows_from_boxes(boxes: list[tuple[float, float, float, float, str]]) -> list[str]:
    """Same grouping as extract.page_rows: boxes are (x0, y0, x1, y1, text) in PDF points."""
    boxes = sorted(boxes, key=lambda w: ((w[1] + w[3]) / 2, w[0]))
    rows: list[list] = []
    for w in boxes:
        yc = (w[1] + w[3]) / 2
        h = max(4.0, (w[3] - w[1]) * 0.5)
        if rows and abs(rows[-1][0] - yc) <= h:
            rows[-1][1].append(w)
            rows[-1][0] = (rows[-1][0] * (len(rows[-1][1]) - 1) + yc) / len(rows[-1][1])
        else:
            rows.append([yc, [w]])
    out = []
    for _, ws in rows:
        ws.sort(key=lambda w: w[0])
        line, px = "", None
        for w in ws:
            sep = "" if px is None else (" | " if w[0] - px > 14 else " ")
            line += sep + w[4]
            px = w[2]
        out.append(line)
    return out


def render(page: fitz.Page, dpi: int):
    z = dpi / 72
    return page.get_pixmap(matrix=fitz.Matrix(z, z)), z


def win_ocr(page: fitz.Page) -> list[str]:
    import winocr
    from PIL import Image
    pix, z = render(page, 150)
    r = winocr.recognize_pil_sync(Image.open(io.BytesIO(pix.tobytes("png"))), "en")
    boxes = []
    for line in r["lines"]:
        for w in line["words"]:
            b = w["bounding_rect"]
            boxes.append((b["x"] / z, b["y"] / z, (b["x"] + b["width"]) / z, (b["y"] + b["height"]) / z, w["text"]))
    return rows_from_boxes(boxes)


_rapid = None


def rapid_ocr(page: fitz.Page) -> list[str]:
    global _rapid
    if _rapid is None:
        from rapidocr_onnxruntime import RapidOCR
        try:
            _rapid = RapidOCR(det_use_dml=True, cls_use_dml=True, rec_use_dml=True)
        except Exception as e:  # no DirectML: CPU, slower but identical output
            print(f"   (RapidOCR on CPU: {e})")
            _rapid = RapidOCR()
    pix, z = render(page, 200)
    res, _ = _rapid(pix.tobytes("png"), use_cls=False)
    boxes = []
    for box, text, _score in res or []:
        xs = [p[0] / z for p in box]
        ys = [p[1] / z for p in box]
        boxes.append((min(xs), min(ys), max(xs), max(ys), text))
    return rows_from_boxes(boxes)


def score(rows: list[str]) -> float:
    t = "\n".join(rows).lower()
    nums = len(NUM.findall(t))
    if nums < 10:
        return 0
    return sum(w for p, w in FIND if re.search(p, t)) + min(nums, 80) / 20


def process(entry: dict, force: bool, budget: int) -> None:
    dest = OCR_DIR / f"{entry['sha256']}.json"
    cache = json.loads(dest.read_text(encoding="utf-8")) if dest.exists() and not force else {"pages": {}}
    doc = fitz.open(ROOT / entry["path"])
    thin = [i for i in range(len(doc)) if len(doc[i].get_text("text").strip()) < THIN and doc[i].get_images()]
    if not thin:
        doc.close()
        return
    t0 = time.time()
    # stage 1: fast engine on every picture page, to rank them
    scores = {}
    for i in thin:
        k = str(i + 1)
        if k not in cache["pages"]:
            try:
                cache["pages"][k] = {"engine": "winocr", "rows": win_ocr(doc[i])}
            except Exception as e:
                cache["pages"][k] = {"engine": "error", "rows": [], "error": str(e)[:200]}
        scores[i] = score(cache["pages"][k]["rows"])
    # stage 2: accurate engine on the pages that matter, plus the page after each
    # top statement page (statements often run over two pages)
    ranked = [i for i in sorted(scores, key=lambda i: -scores[i]) if scores[i] >= 6][:budget]
    pick = sorted({j for i in ranked for j in (i, i + 1) if j in scores})[: budget + 4]
    for i in pick:
        k = str(i + 1)
        if cache["pages"][k]["engine"] == "rapidocr":
            continue
        cache["pages"][k] = {"engine": "rapidocr", "rows": rapid_ocr(doc[i])}
    doc.close()
    cache.update({"path": entry["path"], "thin_pages": len(thin), "accurate_pages": [i + 1 for i in pick]})
    OCR_DIR.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    print(f"   {len(thin)} picture pages, {len(pick)} read accurately, {time.time() - t0:.0f}s")


def main(argv: list[str]) -> None:
    only = [a for a in argv if not a.startswith("--")]
    force = "--force" in argv
    budget = 18
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    seen = set()
    for e in manifest:
        if not e.get("fiscal_year") or e["sha256"] in seen:
            continue
        seen.add(e["sha256"])
        rid = f"{e['bank_id']}-{e['fiscal_year']}"
        if only and e["bank_id"] not in only and rid not in only:
            continue
        print(f"== {rid}  {e['path']} ({e['pages']} pages)")
        try:
            process(e, force, budget)
        except Exception as ex:
            print(f"   ! {ex}")


if __name__ == "__main__":
    main(sys.argv[1:])
