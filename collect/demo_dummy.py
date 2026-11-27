"""UI-review ONLY: writes web/db/demo-dummy.sql with made-up figures for real bank
names/logos so the UI can be looked at before extraction finishes. Never load this
into the remote database; `npm run db:local` (the real build) replaces it.

    python -I collect/demo_dummy.py && cd web && npx wrangler d1 execute etbanks --local --file=db/demo-dummy.sql -y
"""
import json
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_db import bank_year_view, q  # noqa: E402
from metrics import METRICS  # noqa: E402
from topics import TOPICS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
random.seed(7)
banks = json.loads((ROOT / "collect" / "banks.json").read_text(encoding="utf-8"))
pick = ["cbe", "awash", "dashen", "abyssinia", "coop", "hibret", "wegagen", "nib", "zemen", "oromia"]
size = {"cbe": 2400, "awash": 280, "dashen": 210, "abyssinia": 230, "coop": 250, "hibret": 120, "wegagen": 90, "nib": 110, "zemen": 75, "oromia": 100}

sql = [(ROOT / "web" / "db" / "schema.sql").read_text(encoding="utf-8"), bank_year_view()]
for i, m in enumerate(METRICS):
    sql.append(f"INSERT INTO metrics VALUES ({q(m['key'])}, {q(m['label'])}, {q(m['statement'])}, {q(m['unit'])}, {q(m['description'])}, {i});")
for i, t in enumerate(TOPICS):
    sql.append(f"INSERT INTO topics VALUES ({q(t['key'])}, {q(t['label'])}, {q(t['unit'])}, {q(t['parent'])}, {i});")
    for j, (mm, lab) in enumerate(t["members"]):
        sql.append(f"INSERT INTO topic_members VALUES ({q(t['key'])}, {q(mm)}, {q(lab)}, {j});")
for b in pick:
    e = banks[b]
    sql.append(f"INSERT INTO banks VALUES ({q(b)}, {q(e['name'])}, {q(e['short_name'])}, {q(e['ownership'])}, NULL, NULL, {q(e.get('logo'))}, {q(e.get('logo_aspect'))}, {q(e.get('brand_color'))});")

pid = 0
for b in pick:
    ta = size[b] * 1e9 * 0.55
    for fy in range(2022, 2027):
        rid = f"{b}-{fy}"
        sql.append("INSERT INTO reports VALUES (" + ", ".join(q(x) for x in [rid, b, fy, f"{fy-1}/{fy%100:02d}", f"{fy-1}-07-01", f"{fy}-06-30", "ETB", "Birr'000", 1000, "bank", "IFRS", "DEMO Auditors", f"{banks[b]['name']} — Annual Report {fy-1}/{fy%100:02d} (DUMMY)", "https://example.invalid", f"{rid}.pdf", "0"*64, 180, None]) + ");")
        ta *= random.uniform(1.18, 1.42)
        dep = ta * random.uniform(0.74, 0.84)
        loans = dep * random.uniform(0.62, 0.95)
        eq = ta * random.uniform(0.09, 0.15)
        ii = loans * random.uniform(0.11, 0.15)
        ie = dep * random.uniform(0.04, 0.06)
        nii = ii - ie
        fee = nii * random.uniform(0.2, 0.45)
        oth = nii * random.uniform(0.05, 0.3)
        toi = nii + fee + oth
        imp = toi * random.uniform(0.02, 0.08)
        opex = toi * random.uniform(0.48, 0.68)
        pers = opex * 0.55
        pbt = toi - imp - opex
        tax = pbt * 0.27
        vals = dict(total_assets=ta, customer_deposits=dep, loans_and_advances=loans, total_equity=eq, total_liabilities=ta - eq,
                    cash_and_bank_balances=ta * 0.12, investment_securities=ta * 0.18, paid_up_capital=eq * 0.55,
                    interest_income=ii, interest_expense=ie, net_interest_income=nii, fee_and_commission_income=fee,
                    other_operating_income=oth, total_operating_income=toi, impairment_charge=imp, personnel_expenses=pers,
                    operating_expenses=opex, profit_before_tax=pbt, income_tax_expense=tax, net_profit=pbt - tax,
                    branches=float(int(size[b] ** 0.7 * 6 + fy - 2000)), employees=float(int(size[b] ** 0.7 * 120)),
                    capital_adequacy_ratio=round(random.uniform(11, 19), 2), npl_ratio=round(random.uniform(1.5, 6), 2))
        for k, v in vals.items():
            unit = next(m["unit"] for m in METRICS if m["key"] == k)
            raw = f"{v/1000:,.0f}" if unit == "ETB" else f"{v:g}"
            page = 60 if k in ("total_assets", "customer_deposits", "loans_and_advances", "total_equity", "total_liabilities", "cash_and_bank_balances", "investment_securities", "paid_up_capital") else 61 if unit == "ETB" else 8
            sql.append("INSERT INTO facts VALUES (" + ", ".join(q(x) for x in [rid, k, fy, 0, round(v, 0) if unit == "ETB" else v, raw, k.replace("_", " ").capitalize(), page, "manual", 1]) + ");")
        # breakdowns
        sectors = ["agriculture", "manufacturing", "domestic_trade", "export", "import", "building_construction", "personal", "transport_communication", "hotel_tourism", "staff", "other"]
        w = [random.uniform(0.3, 3) for _ in sectors]
        for s, wi in zip(sectors, w):
            v = loans * wi / sum(w)
            sql.append("INSERT INTO breakdown_rows VALUES (" + ", ".join(q(x) for x in [rid, "loans_by_sector", s, s.replace("_", " ").title(), fy, 0, round(v), f"{v/1000:,.0f}", 112]) + ");")
        for s, share in [("savings", random.uniform(0.45, 0.6)), ("demand", random.uniform(0.15, 0.25)), ("fixed_time", random.uniform(0.08, 0.15)), ("interest_free", random.uniform(0.03, 0.1))]:
            sql.append("INSERT INTO breakdown_rows VALUES (" + ", ".join(q(x) for x in [rid, "deposits_by_type", s, s.replace("_", " ").title() + " deposits", fy, 0, round(dep * share), f"{dep*share/1000:,.0f}", 118]) + ");")
        s3 = random.uniform(0.015, 0.07)
        for s, share in [("stage1", 0.9 - s3), ("stage2", 0.1), ("stage3", s3)]:
            sql.append("INSERT INTO breakdown_rows VALUES (" + ", ".join(q(x) for x in [rid, "loans_by_stage", s, s.title(), fy, 0, round(loans * share), f"{loans*share/1000:,.0f}", 115]) + ");")
        if fy == 2026:
            seq = 0
            for st, section, label, lvl, tot, key in [
                ("financial_position", "Assets", "ASSETS", 0, 0, None),
                ("financial_position", "Assets", "Cash and balances with banks", 1, 0, "cash_and_bank_balances"),
                ("financial_position", "Assets", "Loans and advances to customers", 1, 0, "loans_and_advances"),
                ("financial_position", "Assets", "Investment securities", 1, 0, "investment_securities"),
                ("financial_position", "Assets", "Total assets", 0, 1, "total_assets"),
                ("financial_position", "Liabilities", "LIABILITIES", 0, 0, None),
                ("financial_position", "Liabilities", "Deposits from customers", 1, 0, "customer_deposits"),
                ("financial_position", "Liabilities", "Total liabilities", 0, 1, "total_liabilities"),
                ("financial_position", "Equity", "Total equity", 0, 1, "total_equity"),
                ("profit_or_loss", "", "Interest income", 1, 0, "interest_income"),
                ("profit_or_loss", "", "Interest expense", 1, 0, "interest_expense"),
                ("profit_or_loss", "", "Net interest income", 0, 1, "net_interest_income"),
                ("profit_or_loss", "", "Profit before tax", 0, 1, "profit_before_tax"),
                ("profit_or_loss", "", "Profit for the year", 0, 1, "net_profit"),
            ]:
                seq += 1
                if key is None:
                    continue
                v = vals[key]
                raw = f"({v/1000:,.0f})" if key == "interest_expense" else f"{v/1000:,.0f}"
                for col, cfy, mult in ((0, fy, 1), (1, fy - 1, 0.8)):
                    sql.append("INSERT INTO line_items VALUES (" + ", ".join(q(x) for x in [rid, st, seq, section, label, lvl, tot, "12", key, cfy, col, v * mult, raw if col == 0 else f"{v*mult/1000:,.0f}", 60]) + ");")
        pid += 1
        sql.append(f"INSERT INTO passages VALUES ({pid}, {q(rid)}, 9, 'Message From The President', {q('DUMMY TEXT. The bank grew deposits despite foreign exchange shortages and the NBE credit growth cap of 14 percent; digital banking transactions rose sharply.')});")

sql.append("INSERT INTO passages_fts(rowid, text, section) SELECT id, text, coalesce(section, '') FROM passages;")
(ROOT / "web" / "db" / "demo-dummy.sql").write_text("\n".join(sql) + "\n", encoding="utf-8")
print("ok")
