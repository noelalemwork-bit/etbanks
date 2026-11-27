"""Step 2b — full statement line items + note breakdowns (runs after extract.py,
reusing its page text and statement-page picks).

  pass B: every row of the financial position / profit or loss / cash flow
          statements, in printed order, with section, level, total flag, note
          ref and (where it is one) the canonical metric key;
  pass C: note tables for the topics in topics.py, each printed row mapped to a
          fixed member vocabulary.

Same rule as pass A: values are copied as printed and kept only if that string
is on the cited page. Breakdown rows are also summed and compared with the
printed note total when there is one.

    python -I collect/extract_detail.py [report_id ...] [--force]
Output: data/detail/<report_id>.json
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract import amount, found_on_page, llm_json, load_env, loose, parse_number  # noqa: E402
from metrics import BY_KEY as METRIC, METRICS  # noqa: E402
from topics import TOPICS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
EXTRACTED = ROOT / "data" / "extracted"
PAGES = ROOT / "data" / "pages"
OUT = ROOT / "data" / "detail"

STATEMENTS = ["financial_position", "profit_or_loss", "cash_flows"]

PROMPT_B = """Below are pages of an Ethiopian bank's annual report holding its {stmt_label}, as text rows rebuilt
from the PDF (" | " separates columns; usually: label | note | current year | prior year; if bank and group columns both
appear, use the BANK columns).

Transcribe EVERY line of the {stmt_label} ONLY, in printed order: headings, sub-items and totals. Copy numbers exactly
as printed (commas, parentheses, minus signs, "-" for nil). Do not compute, round or skip lines. Ignore other statements.

Return ONLY JSON with one array per line:
{{"rows": [[section, label, level, is_total, note, current, prior, page, metric], ...]}}
- section: heading the line sits under, as printed ("" if none); label: as printed
- level: 0 heading/total, 1 normal line, 2 indented sub-line; is_total: true/false; note: note ref or null
- current / prior: raw strings or null; page: PDF page from the "=== PAGE n ===" header
- metric: one of these keys when the line IS that figure, else null: {metric_keys}

PAGES
{pages}
"""

STMT_LABEL = {"financial_position": "statement of financial position (balance sheet)",
              "profit_or_loss": "statement of profit or loss (income statement)",
              "cash_flows": "statement of cash flows"}

PROMPT_C = """Below are pages from the notes to an Ethiopian bank's financial statements. Extract these breakdown tables
for the BANK (current and prior year columns). Copy numbers exactly as printed; do not compute.

TOPICS (map every printed row to one member key; keep the printed label):
{topics}

Rules: one entry per printed row of the table (not totals). If a topic's table is not on these pages, omit the topic.
Also give the printed total line of the table if there is one. page = the "=== PAGE n ===" number.

Return ONLY JSON: {{"topics": [{{"topic": "<key>", "rows": [{{"label": "...", "member": "<member key>", "current": "...",
"prior": "...", "page": n}}], "total": {{"label": "...", "current": "...", "prior": "...", "page": n}} | null}}]}}

PAGES
{pages}
"""


def topic_brief() -> str:
    out = []
    for t in TOPICS:
        ms = ", ".join(f"{k} ({lab})" for k, lab in t["members"])
        out.append(f"- {t['key']}: {t['label']}. Members: {ms}. {t['hint']}")
    return "\n".join(out)


def score_topic_pages(pages: list[list[str]], skip: set[int]) -> list[int]:
    """Pages most likely to hold the note tables, ranked across all topics."""
    best: dict[int, float] = {}
    for t in TOPICS:
        ranked = []
        for i, rows in enumerate(pages):
            if i + 1 in skip:
                continue
            text = "\n".join(rows).lower()
            hits = sum(1 for p in t["find"] if re.search(loose(p), text))
            nums = len(re.findall(r"\d{1,3}(?:,\d{3})+", text))
            if hits >= 2 and nums >= 6:
                ranked.append((hits * 3 + min(nums, 60) / 20, i))
        ranked.sort(reverse=True)
        for s, i in ranked[:2]:
            best[i] = max(best.get(i, 0), s)
    return sorted(best, key=lambda i: -best[i])[:14]


def block(pages: list[list[str]], idx: list[int]) -> str:
    return "\n\n".join(f"=== PAGE {i + 1} ===\n" + "\n".join(pages[i]) for i in sorted(idx))


def val(raw, mult: float, unit: str = "ETB"):
    if raw in (None, ""):
        return None
    if unit == "ETB":
        return amount(raw, mult)  # OCR-aware; honours "36.2 billion"
    return parse_number(str(raw))



def as_int(v) -> int:
    """LLM output is untrusted: a page/level can come back as '6o8,o49' or '12-13'. 0 = unusable."""
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0

def main(argv):
    load_env()
    OUT.mkdir(parents=True, exist_ok=True)
    only = [a for a in argv if not a.startswith("--")]
    force = "--force" in argv
    for ex in sorted(EXTRACTED.glob("*.json")):
        rid = ex.stem
        if only and rid not in only and rid.split("-")[0] not in only:
            continue
        dest = OUT / f"{rid}.json"
        if dest.exists() and not force and dest.stat().st_mtime >= ex.stat().st_mtime:
            continue  # up to date (pass A re-runs, e.g. after OCR, make it stale)
        a = json.loads(ex.read_text(encoding="utf-8"))
        pf = PAGES / f"{rid}.json"
        if not pf.exists():
            continue
        pages = json.loads(pf.read_text(encoding="utf-8"))
        mult = float(a["llm"].get("multiplier") or 1)
        sp = a.get("statement_pages") or {}
        stmt_pages = sorted({p - 1 for k in STATEMENTS for p in sp.get(k, [])})
        print(f"== {rid}: statements {[p + 1 for p in stmt_pages]}")

        # ---- pass B: line items
        lines, problems = [], []
        rows_b = []
        for stmt in STATEMENTS:
            pg = [p - 1 for p in sp.get(stmt, [])]
            if not pg:
                continue
            # neighbours too: statements often run onto a second page
            pg = sorted({q for p in pg for q in (p, p + 1) if q < len(pages)})
            try:
                rb = llm_json(PROMPT_B.format(stmt_label=STMT_LABEL[stmt], pages=block(pages, pg)[:40000],
                                              metric_keys=", ".join(m["key"] for m in METRICS if m["statement"] == stmt)),
                              max_tokens=24000)
            except Exception as e:
                problems.append(f"pass B {stmt} failed: {e}")
                continue
            for r in rb.get("rows") or []:
                if isinstance(r, list) and len(r) >= 9:
                    rows_b.append({"statement": stmt, "section": r[0], "label": r[1], "level": r[2], "is_total": r[3],
                                   "note": r[4], "current": r[5], "prior": r[6], "page": r[7], "metric": r[8]})
            time.sleep(2)
        if True:
            for seq, r in enumerate(rows_b):
                if r.get("statement") not in STATEMENTS or not r.get("label"):
                    continue
                page = as_int(r.get("page"))
                if not 1 <= page <= len(pages):
                    continue
                cols = {}
                for col in ("current", "prior"):
                    raw = r.get(col)
                    if raw in (None, ""):
                        continue
                    ok = found_on_page(str(raw), pages[page - 1]) or str(raw).strip() in {"-", "–", "—"}
                    cols[col] = {"raw": str(raw), "value": val(raw, mult), "verified": ok}
                    if not ok:
                        problems.append(f"line '{r['label']}' {col} '{raw}' not on p.{page}")
                metric = r.get("metric") if r.get("metric") in METRIC else None
                lines.append({"seq": seq, "statement": r["statement"], "section": (r.get("section") or "")[:80],
                              "label": str(r["label"])[:200], "level": as_int(r.get("level")) or 1,
                              "is_total": bool(r.get("is_total")), "note": (str(r["note"])[:20] if r.get("note") else None),
                              "page": page, "metric": metric, **cols})

        # ---- pass C: breakdowns
        note_pages = score_topic_pages(pages, set(sp.get("financial_position", []) + sp.get("profit_or_loss", [])))
        breakdowns = []
        if note_pages:
            try:
                rc = llm_json(PROMPT_C.format(topics=topic_brief(), pages=block(pages, note_pages)[:80000]))
            except Exception as e:
                rc = {"topics": []}
                problems.append(f"pass C failed: {e}")
            known = {t["key"]: {m for m, _ in t["members"]} for t in TOPICS}
            for t in rc.get("topics") or []:
                key = t.get("topic")
                if key not in known:
                    continue
                rows = []
                for r in t.get("rows") or []:
                    page = as_int(r.get("page"))
                    if not 1 <= page <= len(pages) or not r.get("label"):
                        continue
                    member = r.get("member") if r.get("member") in known[key] else "other"
                    for col in ("current", "prior"):
                        raw = r.get(col)
                        if raw in (None, ""):
                            continue
                        ok = found_on_page(str(raw), pages[page - 1])
                        if not ok:
                            problems.append(f"{key} '{r['label']}' {col} '{raw}' not on p.{page}")
                        rows.append({"label": str(r["label"])[:160], "member": member, "column": col, "raw": str(raw),
                                     "value": val(raw, mult), "page": page, "verified": ok})
                # sum check against the printed total
                tot = t.get("total") or {}
                check = {}
                for col in ("current", "prior"):
                    printed = val(tot.get(col), mult)
                    s = sum(x["value"] or 0 for x in rows if x["column"] == col and x["member"] != "ecl_allowance")
                    if printed:
                        check[col] = {"printed_total": printed, "sum_of_rows": s,
                                      "ok": abs(printed - s) <= 0.01 * abs(printed)}
                breakdowns.append({"topic": key, "rows": rows, "total_check": check})

        out = {"report_id": rid, "multiplier": mult, "lines": lines, "breakdowns": breakdowns,
               "note_pages": [p + 1 for p in note_pages], "problems": problems}
        dest.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding="utf-8")
        nv = sum(1 for l in lines for c in ("current", "prior") if c in l and l[c]["verified"])
        nt = sum(1 for l in lines for c in ("current", "prior") if c in l)
        bt = {b["topic"]: f"{len(b['rows'])}r{'' if not b['total_check'] else (' ✓' if all(c['ok'] for c in b['total_check'].values()) else ' ✗sum')}" for b in breakdowns}
        print(f"   lines {len(lines)} ({nv}/{nt} values verified); breakdowns {bt}; problems {len(problems)}")
        time.sleep(3)


if __name__ == "__main__":
    main(sys.argv[1:])
