"""Step 4 — build the D1 database script from the extracted, verified figures.

    python -I collect/build_db.py            # writes web/db/etbanks.sql + data/qa.json
    cd web && npm run db:local               # load into local D1 (wrangler)

Only figures whose printed value was found on the cited page go in (verified=1),
plus hand-checked entries from collect/overrides.json (method='manual').
Everything excluded is listed in data/qa.json with the reason.
"""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from extract import amount, reverify  # noqa: E402
from metrics import METRICS  # noqa: E402
from topics import TOPICS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
EXTRACTED = ROOT / "data" / "extracted"
DETAIL = ROOT / "data" / "detail"
PAGES = ROOT / "data" / "pages"
SEEDS = ROOT / "collect" / "seeds.json"
BANKS_EXTRA = ROOT / "collect" / "banks.json"   # short names, ownership, logos (from logos.py)
OVERRIDES = ROOT / "collect" / "overrides.json"
SCHEMA = ROOT / "web" / "db" / "schema.sql"
OUT_SQL = ROOT / "web" / "db" / "etbanks.sql"
PARTS = ROOT / "web" / "db" / "parts"   # one file per unit of change, for incremental pushes (push_d1.py)
QA = ROOT / "data" / "qa.json"
HOSTED = ROOT / "data" / "pdf_hosting.json"


def passage_id(rid: str, page: int) -> int:
    """Stable across rebuilds (a report re-pushed alone must not collide with others)."""
    return int(hashlib.sha1(f"{rid}:{page}".encode()).hexdigest()[:13], 16)


def q(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)
    return "'" + str(v).replace("'", "''") + "'"


def bank_year_view() -> str:
    cols = ",\n".join(f"    MAX(CASE WHEN metric = '{m['key']}' THEN value END) AS {m['key']}" for m in METRICS)
    plain = ", ".join(m["key"] for m in METRICS)
    return f"""
CREATE VIEW bank_year_v AS
WITH w AS (
  SELECT bank_id, fiscal_year,
{cols}
  FROM financials
  GROUP BY bank_id, fiscal_year
),
l AS (
  SELECT w.*,
    LAG(total_assets) OVER (PARTITION BY bank_id ORDER BY fiscal_year) AS prev_total_assets,
    LAG(total_equity) OVER (PARTITION BY bank_id ORDER BY fiscal_year) AS prev_total_equity,
    LAG(fiscal_year)  OVER (PARTITION BY bank_id ORDER BY fiscal_year) AS prev_year
  FROM w
)
SELECT l.bank_id, b.short_name AS bank, b.ownership, l.fiscal_year,
  printf('%d/%02d', l.fiscal_year - 1, l.fiscal_year % 100) AS fy_label,
  {plain},
  100.0 * loans_and_advances / NULLIF(customer_deposits, 0) AS loan_to_deposit_ratio,
  100.0 * net_profit / NULLIF(CASE WHEN prev_year = fiscal_year - 1
          THEN (total_assets + prev_total_assets) / 2.0 ELSE total_assets END, 0) AS return_on_assets,
  100.0 * net_profit / NULLIF(CASE WHEN prev_year = fiscal_year - 1
          THEN (total_equity + prev_total_equity) / 2.0 ELSE total_equity END, 0) AS return_on_equity,
  -- when no "total operating expenses" line is printed, use the statement identity
  -- operating income - impairment - profit before tax (all verified figures)
  100.0 * COALESCE(operating_expenses, total_operating_income - COALESCE(impairment_charge, 0) - profit_before_tax)
        / NULLIF(total_operating_income, 0) AS cost_to_income_ratio,
  100.0 * total_equity / NULLIF(total_assets, 0) AS equity_to_assets,
  100.0 * net_interest_income / NULLIF(total_operating_income, 0) AS nii_share_of_income,
  100.0 * net_profit / NULLIF(profit_before_tax, 0) AS net_to_pretax
FROM l JOIN banks b ON b.id = l.bank_id;

CREATE TABLE bank_year AS SELECT * FROM bank_year_v WHERE 0;
CREATE INDEX bank_year_bank ON bank_year (bank_id, fiscal_year);
CREATE INDEX bank_year_year ON bank_year (fiscal_year);
"""


# The live database before materialisation held these names as VIEWS; SQLite
# refuses DROP TABLE on a view (and DROP VIEW on a table), so push_d1 sends this
# once, ahead of the first full load that creates them as tables.
MIGRATE_VIEWS = ["DROP VIEW IF EXISTS bank_year;", "DROP VIEW IF EXISTS financials;", "DROP VIEW IF EXISTS breakdown;"]


def refresh_sql(bank_ids: list[str] | None = None) -> list[str]:
    """Re-materialise financials -> breakdown -> bank_year (bank_year reads the
    financials TABLE) for some banks, or all. Run after any load."""
    if bank_ids is not None and not bank_ids:
        return []
    w = "" if bank_ids is None else " WHERE bank_id IN (" + ", ".join(q(b) for b in sorted(set(bank_ids))) + ")"
    out = ["-- refresh materialised tables" + ("" if bank_ids is None else f" for {len(set(bank_ids))} bank(s)")]
    for t in ("financials", "breakdown", "bank_year"):
        out += [f"DELETE FROM {t}{w};", f"INSERT INTO {t} SELECT * FROM {t}_v{w};"]
    return out


PROSE_MIN = 500


def narrative(rows: list[str]) -> tuple[str | None, str] | None:
    """Page text if it reads as prose (not a table), with a guessed section heading."""
    text = " ".join(r.replace(" | ", " ") for r in rows)
    if len(text) < PROSE_MIN:
        return None
    letters = sum(c.isalpha() for c in text)
    digits = sum(c.isdigit() for c in text)
    if letters < 4 * digits:
        return None
    heading = None
    for r in rows[:8]:
        r2 = r.replace(" | ", " ").strip()
        if 6 <= len(r2) <= 70 and (r2.isupper() or r2.istitle()) and not re.search(r"\d{3}", r2):
            heading = r2.title() if r2.isupper() else r2
            break
    return heading, re.sub(r"\s+", " ", text)[:6000]


def delete_report(rid: str) -> list[str]:
    """Removes one report's rows; FTS entries first (external-content FTS needs the old values)."""
    r = q(rid)
    return [
        f"INSERT INTO passages_fts(passages_fts, rowid, text, section) SELECT 'delete', id, text, coalesce(section, '') FROM passages WHERE report_id = {r};",
        f"DELETE FROM passages WHERE report_id = {r};",
        f"DELETE FROM breakdown_rows WHERE report_id = {r};",
        f"DELETE FROM line_items WHERE report_id = {r};",
        f"DELETE FROM facts WHERE report_id = {r};",
        f"DELETE FROM reports WHERE id = {r};",
    ]


# Balance-sheet stocks that cannot move 8x in a year. A value off by more than that
# from EVERY other value the bank reports for the neighbouring years (and the same
# year in another report's prior column) is a misread line or unit, not a fact: CBE
# FY2025 loans came out as 0.52 bn after 421 bn. Comparing against all neighbours
# keeps one bad year from condemning the good years around it.
STOCKS = {"total_assets", "loans_and_advances", "customer_deposits", "total_liabilities", "total_equity", "paid_up_capital"}
JUMP = 8.0


def implausible(reports: list[dict]) -> dict[tuple[str, str, str, int], str]:
    """(report_id, column, metric, fiscal_year) -> reason, for stock facts no neighbour supports."""
    seen: dict[tuple[str, str, int], list[tuple[str, float]]] = {}
    for r in reports:
        for f in r["facts"]:
            if f["metric"] in STOCKS and f["verified"] and f.get("identity_ok", True) and (f.get("value") or 0) > 0:
                y = r["fiscal_year"] - (f["column"] != "current")
                seen.setdefault((r["bank_id"], f["metric"], y), []).append((r["report_id"], f["value"]))
    out = {}
    for r in reports:
        for f in r["facts"]:
            if f["metric"] not in STOCKS or not (f.get("value") or 0) > 0:
                continue
            y = r["fiscal_year"] - (f["column"] != "current")
            refs = [v for yy in (y - 1, y, y + 1) for rid, v in seen.get((r["bank_id"], f["metric"], yy), [])
                    if not (yy == y and rid == r["report_id"])]
            if refs and all(max(f["value"] / v, v / f["value"]) > JUMP for v in refs):
                near = min(refs, key=lambda v: abs(v - f["value"]))
                out[(r["report_id"], f["column"], f["metric"], y)] = f"{f['value']:,.0f} vs {near:,.0f} in neighbouring years"
    return out


def main():
    seeds = {b["id"]: b for b in json.loads(SEEDS.read_text(encoding="utf-8"))["banks"]}
    extra = json.loads(BANKS_EXTRA.read_text(encoding="utf-8")) if BANKS_EXTRA.exists() else {}
    overrides = json.loads(OVERRIDES.read_text(encoding="utf-8")) if OVERRIDES.exists() else {}
    hosted = json.loads(HOSTED.read_text(encoding="utf-8")) if HOSTED.exists() else {}  # upload_pdfs.py
    reports = [json.loads(p.read_text(encoding="utf-8")) for p in sorted(EXTRACTED.glob("*.json"))]

    parts: dict[str, list[str]] = {"00-schema": [SCHEMA.read_text(encoding="utf-8"), bank_year_view()]}
    sql = parts["01-vocab"] = ["-- metrics"]
    for i, m in enumerate(METRICS):
        sql.append(f"INSERT INTO metrics VALUES ({q(m['key'])}, {q(m['label'])}, {q(m['statement'])}, {q(m['unit'])}, {q(m['description'])}, {i});")

    sql.append("-- breakdown vocabulary")
    for i, t in enumerate(TOPICS):
        sql.append(f"INSERT INTO topics VALUES ({q(t['key'])}, {q(t['label'])}, {q(t['unit'])}, {q(t['parent'])}, {i});")
        for j, (m, lab) in enumerate(t["members"]):
            sql.append(f"INSERT INTO topic_members VALUES ({q(t['key'])}, {q(m)}, {q(lab)}, {j});")

    used_banks = sorted({r["bank_id"] for r in reports})
    sql = parts["02-banks"] = ["-- banks (upsert: reports reference them)"]
    for bid in used_banks:
        s, e = seeds.get(bid, {}), extra.get(bid, {})
        sql.append(
            "INSERT INTO banks VALUES (" + ", ".join(q(x) for x in [
                bid, s.get("name") or e.get("name"), e.get("short_name") or s.get("short_name") or s.get("name"),
                e.get("ownership", "private"), e.get("established"), s.get("homepage"),
                e.get("logo"), e.get("logo_aspect"), e.get("brand_color") or s.get("brand_color"),
            ]) + ") ON CONFLICT(id) DO UPDATE SET name=excluded.name, short_name=excluded.short_name, ownership=excluded.ownership,"
            " established=excluded.established, homepage=excluded.homepage, logo=excluded.logo, logo_aspect=excluded.logo_aspect,"
            " brand_color=excluded.brand_color;"
        )

    idfs = {}
    for r in reports:  # re-parse + re-check before the cross-year check reads the values
        pf = PAGES / f"{r['report_id']}.json"
        mult0 = (r.get("llm") or {}).get("multiplier") or 1
        idfs[r["report_id"]] = (reverify(r["facts"], json.loads(pf.read_text(encoding="utf-8")), float(mult0))
                                if pf.exists() else r.get("identity_failures", {}))
    odd = implausible(reports)
    qa = {"reports": {}, "totals": {}}
    n_facts = n_pass = 0
    pid = 0
    for r in reports:
        rid, fy = r["report_id"], r["fiscal_year"]
        sql = parts[f"r-{rid}"] = [f"-- report {rid}: replaces everything it contributes", *delete_report(rid)]
        llm = r.get("llm", {})
        mult = llm.get("multiplier") or 1
        unit = llm.get("unit") or ("Birr" if mult == 1 else "Birr'000" if mult == 1000 else "Birr million")
        bank = seeds.get(r["bank_id"], {})
        title = f"{bank.get('name', r['bank_id'])} — Annual Report {fy - 1}/{fy % 100:02d}"
        src = r["source"]
        sql.append(
            "INSERT INTO reports VALUES (" + ", ".join(q(x) for x in [
                rid, r["bank_id"], fy, f"{fy - 1}/{fy % 100:02d}", f"{fy - 1}-07-01", llm.get("period_end_current") or f"{fy}-06-30",
                "ETB", unit, mult, llm.get("scope") or "bank", "IFRS", llm.get("auditor"), title, src["url"], f"{rid}.pdf",
                src["sha256"], src["pages"], (hosted.get(rid) or {}).get("url"),
            ]) + ");"
        )
        idf = idfs[rid]
        excluded = []
        rows = {}
        for f in r["facts"]:
            col_fy = fy if f["column"] == "current" else fy - 1
            key = (f["metric"], col_fy)
            if f.get("unreadable"):
                excluded.append(f"{f['metric']} {f['column']}: '{f['raw_value']}' p.{f['page']} unreadable (OCR damage or a lost digit)")
                continue
            if not f["verified"]:
                excluded.append(f"{f['metric']} {f['column']}: '{f['raw_value']}' not found on p.{f['page']} (or wrong line)")
                continue
            if not f.get("identity_ok", True):
                excluded.append(f"{f['metric']} {f['column']}: '{f['raw_value']}' p.{f['page']} fails a statement identity")
                continue
            why = odd.get((rid, f["column"], f["metric"], col_fy))
            if why:
                excluded.append(f"{f['metric']} {f['column']}: '{f['raw_value']}' p.{f['page']} implausible ({why})")
                continue
            rows[key] = (f, "llm_ocr" if f["page"] in set(r.get("ocr_pages") or []) else "llm_table")
        for o in overrides.get(rid, []):  # manual corrections win
            key = (o["metric"], o["fiscal_year"])
            rows[key] = ({"metric": o["metric"], "column": "current" if o["fiscal_year"] == fy else "prior", "value": o["value"],
                          "raw_value": o["raw_value"], "raw_label": o["raw_label"], "page": o["page"], "verified": True}, "manual")
        for (metric, col_fy), (f, method) in sorted(rows.items()):
            sql.append(
                "INSERT INTO facts VALUES (" + ", ".join(q(x) for x in [
                    rid, metric, col_fy, 0 if col_fy == fy else 1, f["value"], f["raw_value"], f["raw_label"], f["page"], method, 1,
                ]) + ");"
            )
        n_facts += len(r["facts"])
        n_pass += len(rows)
        qa["reports"][rid] = {"facts_extracted": len(r["facts"]), "facts_loaded": len(rows), "excluded": excluded,
                              "identity_failures": idf, "statement_pages": r.get("statement_pages"), "model": llm.get("_model")}

        # detail: statement line items + note breakdowns (extract_detail.py); verified values only
        dpath = DETAIL / f"{rid}.json"
        if dpath.exists():
            det = json.loads(dpath.read_text(encoding="utf-8"))
            dmult = float(det.get("multiplier") or mult)
            nl = nb = 0
            for ln in det["lines"]:
                for col, col_fy in (("current", fy), ("prior", fy - 1)):
                    c = ln.get(col)
                    if not c or not c["verified"]:
                        continue
                    if not re.search(r"per\s+share|EPS", ln["label"] or "", re.I):
                        c = {**c, "value": amount(c["raw"], dmult)}  # re-parse (OCR-aware, scale words)
                        if c["value"] is None:
                            continue
                    sql.append("INSERT OR IGNORE INTO line_items VALUES (" + ", ".join(q(x) for x in [
                        rid, ln["statement"], ln["seq"], ln["section"], ln["label"], ln["level"], ln["is_total"], ln["note"],
                        ln["metric"], col_fy, 0 if col == "current" else 1, c["value"], c["raw"], ln["page"]]) + ");")
                    nl += 1
            for b in det["breakdowns"]:
                for row in b["rows"]:
                    if not row["verified"] or row["value"] is None:
                        continue
                    row = {**row, "value": amount(row["raw"], dmult)}
                    if row["value"] is None:
                        continue
                    col_fy = fy if row["column"] == "current" else fy - 1
                    sql.append("INSERT OR IGNORE INTO breakdown_rows VALUES (" + ", ".join(q(x) for x in [
                        rid, b["topic"], row["member"], row["label"], col_fy, 0 if row["column"] == "current" else 1,
                        row["value"], row["raw"], row["page"]]) + ");")
                    nb += 1
            qa["reports"][rid].update({"line_items_loaded": nl, "breakdown_rows_loaded": nb,
                                       "breakdown_sum_checks": {b["topic"]: b["total_check"] for b in det["breakdowns"]},
                                       "detail_problems": det["problems"][:40]})

        stmt_pages = {p for ps in (r.get("statement_pages") or {}).values() for p in ps}
        pf = PAGES / f"{rid}.json"
        if pf.exists():
            for i, page_rows in enumerate(json.loads(pf.read_text(encoding="utf-8")), start=1):
                if i in stmt_pages:
                    continue
                n = narrative(page_rows)
                if not n:
                    continue
                pid += 1
                sql.append(f"INSERT INTO passages VALUES ({passage_id(rid, i)}, {q(rid)}, {i}, {q(n[0])}, {q(n[1])});")
        sql.append(f"INSERT INTO passages_fts(rowid, text, section) SELECT id, text, coalesce(section, '') FROM passages WHERE report_id = {q(rid)};")

    PARTS.mkdir(parents=True, exist_ok=True)
    for old in PARTS.glob("*.sql"):
        if old.stem not in parts:
            old.unlink()
    for name, lines in parts.items():
        PARTS.joinpath(f"{name}.sql").write_text("\n".join(lines) + "\n", encoding="utf-8")
    OUT_SQL.write_text("\n".join("\n".join(parts[k]) for k in sorted(parts)) + "\n" + "\n".join(refresh_sql()) + "\n",
                       encoding="utf-8")
    qa["totals"] = {"reports": len(reports), "banks": len(used_banks), "facts_extracted": n_facts, "facts_loaded": n_pass, "passages": pid}
    QA.write_text(json.dumps(qa, indent=1, ensure_ascii=False), encoding="utf-8")
    print(json.dumps(qa["totals"]))


if __name__ == "__main__":
    main()
