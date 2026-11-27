"""Step 2 — extract structured figures from each downloaded report.

For every PDF in data/manifest.json:
  1. rebuild each page as table rows from word positions (PyMuPDF), so columns
     survive ("Total assets | 12 | 245,331,002 | 198,004,117");
  2. score pages to find the statement of financial position, profit or loss,
     cash flows and the highlights pages;
  3. ask an LLM to read those pages and return every canonical metric for the
     current and prior-year columns, AS PRINTED (raw string + page + label);
  4. verify in code: each raw value must occur on the cited page, units are
     converted, and accounting identities are checked
     (assets = liabilities + equity, NII = II - IE, PBT - tax = profit).

The model never does arithmetic and its numbers are never trusted unchecked:
`verified` = the printed string was found on that page.

    python -I collect/extract.py                 # all pending reports
    python -I collect/extract.py awash-2024      # one report (by report id)
    python -I collect/extract.py --force         # redo everything

Output: data/extracted/<report_id>.json, data/pages/<report_id>.json (page rows, reused by build_db).
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import fitz

sys.path.insert(0, str(Path(__file__).resolve().parent))
from metrics import BY_KEY, METRICS  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "data" / "manifest.json"
OUT = ROOT / "data" / "extracted"
PAGES = ROOT / "data" / "pages"
SELECTION = ROOT / "data" / "selection.json"


def load_env():
    env = Path(os.environ.get("USERPROFILE", "~")) / "Desktop" / "Noel" / ".env"
    if env.exists():
        for line in env.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


# ---------------------------------------------------------------- page text
def page_rows(page: fitz.Page) -> list[str]:
    """Words grouped into visual rows; a wide horizontal gap becomes ' | '."""
    words = page.get_text("words")  # x0, y0, x1, y1, word, block, line, wno
    if not words:
        return []
    words.sort(key=lambda w: ((w[1] + w[3]) / 2, w[0]))
    rows: list[list] = []
    for w in words:
        yc = (w[1] + w[3]) / 2
        h = max(4.0, (w[3] - w[1]) * 0.55)
        if rows and abs(rows[-1][0] - yc) <= h:
            rows[-1][1].append(w)
            rows[-1][0] = (rows[-1][0] * (len(rows[-1][1]) - 1) + yc) / len(rows[-1][1])
        else:
            rows.append([yc, [w]])
    out = []
    for _, ws in rows:
        ws.sort(key=lambda w: w[0])
        line, prev_x1 = "", None
        for w in ws:
            gap = 0 if prev_x1 is None else w[0] - prev_x1
            sep = "" if prev_x1 is None else (" | " if gap > 14 else " ")
            line += sep + w[4]
            prev_x1 = w[2]
        out.append(line)
    return out


OCR_DIR = Path(__file__).resolve().parent.parent / "data" / "ocr"


def ocr_cache(sha: str | None) -> dict:
    """Pages collect/ocr.py read off page images, {"<1-based page>": {"engine", "rows"}}."""
    p = OCR_DIR / f"{sha}.json"
    return json.loads(p.read_text(encoding="utf-8"))["pages"] if sha and p.exists() else {}


OCR_FIX = str.maketrans({"（": "(", "）": ")", "，": ",", "〔": "(", "〕": ")"})


def clean_ocr(row: str) -> str:
    """OCR misreads a thousands comma as a period ("37.038,839,456", "44,485,798.801").
    Only a period sitting inside a run of 3-digit groups is changed; decimals stay."""
    row = row.translate(OCR_FIX)
    for _ in range(3):
        row = re.sub(r"(?<=\d)\.(?=\d{3}[,.]\d{3}(?!\d))", ",", row)
        row = re.sub(r"(?<=,\d{3})\.(?=\d{3}(?!\d))", ",", row)
    return row


def pdf_pages(path: Path, sha: str | None = None) -> tuple[list[list[str]], list[int]]:
    """Rows per page; picture pages come from the OCR cache. Returns (pages, ocr'd page numbers)."""
    doc = fitz.open(path)
    pages = [page_rows(doc[i]) for i in range(len(doc))]
    doc.close()
    ocr, used = ocr_cache(sha), []
    for k, v in ocr.items():
        i = int(k) - 1
        if 0 <= i < len(pages) and v.get("rows") and len(" ".join(pages[i])) < 300:
            pages[i] = [clean_ocr(r) for r in v["rows"]]
            used.append(i + 1)
    return pages, sorted(used)


NUM = re.compile(r"\(?-?\d{1,3}(?:[,\s]\d{3})+(?:\.\d+)?\)?|\(?-?\d+\.\d+\)?")

SCORES = {
    "financial_position": [
        (r"statement of financial position|balance sheet", 6), (r"total assets", 4), (r"total liabilities", 3),
        (r"total equity|shareholders'? equity", 3), (r"loans and advances", 2), (r"deposits", 2),
    ],
    "profit_or_loss": [
        (r"statement of profit or loss|income statement|comprehensive income", 6), (r"interest income", 3),
        (r"interest expense", 3), (r"profit before (income )?tax", 4), (r"profit for the year|net profit", 3),
        (r"fee and commission|fees and commission", 2), (r"impairment", 1),
    ],
    "cash_flows": [(r"statement of cash flows?|cash flow statement", 6), (r"operating activities", 3), (r"investing activities", 3), (r"financing activities", 3)],
    "highlights": [
        (r"financial highlights|key (financial )?(indicators|highlights)|performance highlights|at a glance", 6),
        (r"branches", 2), (r"employees|staff", 1), (r"capital adequacy", 3), (r"non[- ]performing|npl", 3),
        (r"liquidity ratio", 2), (r"return on (equity|assets)", 2),
    ],
}


def loose(p: str) -> str:
    """OCR often drops the spaces between words ("STATEMENTOFFINANCIALPOSITION")."""
    return p.replace(" ", r"\s*")


def score_pages(pages: list[list[str]]) -> dict[str, list[int]]:
    picks: dict[str, list[int]] = {}
    for kind, pats in SCORES.items():
        scored = []
        for i, rows in enumerate(pages):
            text = "\n".join(rows).lower()
            if len(text) < 200:
                continue
            nums = len(NUM.findall(text))
            s = sum(w for p, w in pats if re.search(loose(p), text))
            if kind != "highlights":
                if nums < 15:
                    continue
                if re.search(r"\bnotes? to the financial statements\b", text[:400]):
                    s -= 4  # notes repeat the same words; the primary statement page does not start like this
                s += min(nums, 80) / 20
            scored.append((s, i))
        scored.sort(reverse=True)
        top = [i for s, i in scored[:3] if s >= (8 if kind != "highlights" else 7)]
        picks[kind] = sorted(top[: (2 if kind != "highlights" else 3)])
    return picks


# ---------------------------------------------------------------- LLM
def metric_brief() -> str:
    lines = []
    for m in METRICS:
        lines.append(f'- {m["key"]}: {m["label"]} [{m["unit"]}] — {m["description"]} Printed as e.g.: {"; ".join(m["aliases"][:4])}')
    return "\n".join(lines)


PROMPT = """You are reading pages of an Ethiopian bank's annual report. Extract the figures listed below EXACTLY AS PRINTED.

Pages are given as text rows rebuilt from the PDF layout; " | " separates columns. Statements usually have columns:
label | note | current year | prior year (sometimes also group columns — use the BANK's own columns when both are shown, and say so in scope).

METRICS
{metrics}

RULES
- Copy numbers character-for-character as printed, including commas, parentheses and minus signs ("raw"). Never round, never convert units, never calculate. If a metric is not printed as its own line, OMIT it.
- "page" is the PDF page number from the "=== PAGE n ===" header where the number appears.
- For operating_expenses use the printed total of operating expenses (excluding impairment) only if such a total line exists.
- For highlights metrics (branches, employees, depositors, ratios) only use clearly labelled figures for the bank as a whole.
- unit: the unit statement printed on the statements, e.g. "Birr'000", "In thousands of Birr", "Birr". multiplier: 1, 1000 or 1000000.
- period_end_current / period_end_prior: ISO dates of the two columns (e.g. 2024-06-30 and 2023-06-30).

Return ONLY JSON:
{{"unit": "...", "multiplier": 1000, "scope": "bank"|"group", "period_end_current": "YYYY-MM-DD", "period_end_prior": "YYYY-MM-DD",
  "auditor": "firm name or null",
  "figures": {{"<metric_key>": {{"label": "printed label", "current": {{"raw": "...", "page": n}} | null, "prior": {{"raw": "...", "page": n}} | null}}}}}}

PAGES
{pages}
"""


DEAD: set[str] = set()


def llm_json(prompt: str, max_tokens: int = 12000) -> dict:
    """Gemini (free tier) first, NVIDIA Nemotron as fallback. JSON mode; retries on 429/5xx."""
    providers = []
    gk = os.environ.get("GEMINI_API_KEY_FREE") or os.environ.get("GEMINI_API_KEY")
    if gk:
        providers.append(("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", gk, "gemini-3.5-flash"))
    if os.environ.get("NVIDIA_API_KEY"):
        providers.append(("https://integrate.api.nvidia.com/v1/chat/completions", os.environ["NVIDIA_API_KEY"], "nvidia/nemotron-3-ultra-550b-a55b"))
    last = None
    if os.environ.get("LLM_PREFER") == "nvidia":
        providers.reverse()
    for url, key, model in providers:
        if model in DEAD:
            continue
        for attempt in range(4):
            body = {"model": model, "messages": [{"role": "user", "content": prompt}], "temperature": 0,
                    "response_format": {"type": "json_object"}, "max_tokens": max_tokens}
            if "gemini" in model:
                body["reasoning_effort"] = "low"  # thinking tokens count against max_tokens and truncate long JSON
            if "nemotron" in model:
                # copying figures needs no reasoning; with thinking on a statement took >5 min and often timed out
                body["chat_template_kwargs"] = {"enable_thinking": False}
            req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={
                "Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "etbanks-extract/0.1"})
            try:
                with urllib.request.urlopen(req, timeout=300) as r:
                    d = json.load(r)
                txt = d["choices"][0]["message"]["content"] or ""
                txt = re.sub(r"^```(?:json)?|```$", "", txt.strip(), flags=re.M).strip()
                out = json.loads(txt[txt.find("{"): txt.rfind("}") + 1])
                out["_model"] = model
                return out
            except urllib.error.HTTPError as e:
                body_txt = e.read()[:4000]
                last = f"{model} HTTP {e.code}: {body_txt[:300]!r}"
                if e.code == 429 and re.search(rb"PerDay|per day|daily", body_txt, re.I):
                    DEAD.add(model)  # daily quota gone: stop paying backoff on every call
                    break
                if e.code in (429, 500, 502, 503, 504):
                    time.sleep(15 * (attempt + 1))
                    continue
                break
            except Exception as e:  # malformed JSON, timeouts
                last = f"{model}: {e}"
                time.sleep(3)
        print(f"    ! {last}")
    raise RuntimeError(last)


# ---------------------------------------------------------------- verification
def parse_number(raw: str) -> float | None:
    s = raw.strip().replace("−", "-").replace("–", "-")
    if s in {"-", "—", "nil", "Nil", ""}:
        return 0.0
    neg = s.startswith("(") and s.endswith(")") or s.startswith("-")
    s = re.sub(r"[^\d.]", "", s.replace(" ", "").replace(",", ""))
    if not s or s.count(".") > 1:
        return None
    v = float(s)
    return -v if neg else v



SCALE_WORDS = {"billion": 1e9, "bn": 1e9, "million": 1e6, "mn": 1e6, "mln": 1e6}


def parse_amount(raw: str) -> tuple[float, bool] | None:
    """A printed money figure -> (number, absolute). absolute=True when the figure
    carries its own scale word ("36.2 billion" in a highlights page: already Birr,
    the statement multiplier must not apply). None when the string can't be read
    reliably — an OCR'd figure we'd otherwise misparse silently:

      '1.759723'   -> 1759723   (comma OCR'd as a period; '.dd' is the only decimal form)
      '(193.675:'  -> -193675   (stray OCR punctuation at the ends)
      '2.o95,559'  -> 2095559   (o for 0)
      '55,89V,406' -> None      (a letter inside the number: was silently 5,589,406)
      '3.096,48--' -> None      (a group of 2 digits: a digit was lost)
    """
    s = raw.strip().replace("−", "-").replace("–", "-").replace("—", "-")
    if s.lower() in {"-", "nil", ""}:
        return 0.0, False
    scale = None
    m = re.search(r"\b(billion|bn|million|mn|mln)\b", s, re.I)
    if m:
        scale = SCALE_WORDS[m.group(1).lower()]
        s = s[:m.start()]
    neg = bool(re.match(r"^\s*[(\-]", s))
    # a currency prefix ("Birr 29", "ETB 5.1"); a unit label ("Birr'000") is not a figure
    cur = re.match(r"^[\s(\-]*(?:birr|etb|br)\.?\s*", s, re.I)
    if cur:
        s = s[cur.end():]
        if re.match(r"['’‘`´]", s):
            return None
    s = s.strip(" ()-:;'\"*_|")
    s = re.sub(r"(?<=[\d.,])[oO]|[oO](?=[\d.,])", "0", s)
    s = re.sub(r"(?<=[\d.,])[oO]|[oO](?=[\d.,])", "0", s)  # runs like 'ooo'
    s = s.replace(" ", "")
    if not s or not re.fullmatch(r"[\d.,]+", s) or not re.search(r"\d", s):
        return None
    if scale is not None or re.fullmatch(r"\d+(?:,\d{3})*\.\d{1,2}", s) or re.fullmatch(r"\d+\.\d{1,2}", s):
        # a real decimal: '36.2 billion', '360.03' (EPS), '1,234.56'
        whole, _, frac = s.partition(".")
        if not re.fullmatch(r"\d{1,3}(?:,\d{3})*|\d+", whole):
            return None
        v = float(whole.replace(",", "") + ("." + frac if frac else ""))
    else:
        groups = re.split(r"[.,]", s)
        if len(groups) > 1 and not (1 <= len(groups[0]) <= 3 and all(g and len(g) % 3 == 0 for g in groups[1:])):
            return None
        v = float("".join(groups))
    v = v * scale if scale else v
    return (-v if neg else v), scale is not None


def amount(raw, mult: float) -> float | None:
    """parse_amount scaled to Birr: the statement multiplier unless the figure names its own scale."""
    got = parse_amount(str(raw))
    if got is None:
        return None
    v, absolute = got
    return v if absolute else v * mult

def norm(s: str) -> str:
    return re.sub(r"[\s,()\-]", "", s)


def found_on_page(raw: str, rows: list[str]) -> bool:
    if raw.strip() in {"-", "–", "—"}:  # printed nil
        return any(re.search(r"(^|\s|\|)[-–—](\s|\||$)", r) for r in rows)
    n = norm(raw)
    if len(n) < 1:
        return False
    page = norm(" ".join(rows))
    return n in page


POSITIVE = {"interest_expense", "personnel_expenses", "operating_expenses", "income_tax_expense"}


# A printed label that contradicts the metric means the model picked the wrong line
# (e.g. "TOTAL EQUITY AND LIABILITIES" as total_equity when the equity subtotal is unlabelled).
LABEL_GUARD = {
    "total_equity": r"liabilit",
    "total_liabilities": r"equity",
    "total_assets": r"liabilit|equity",
    "net_interest_income": r"after\s*(impairment|provision|loan)",
    "net_profit": r"before\s*(income\s*)?tax",
    "profit_before_tax": r"after\s*tax",
    "interest_income": r"net\s*interest|expense",
    "customer_deposits": r"bank|financial institution",
}


def check_identities(vals: dict[str, float]) -> list[tuple[str, list[str]]]:
    """Failed identities as (message, metrics involved). Involved facts are not loaded."""
    out = []

    def close(a, b, tol=0.006):
        return abs(a - b) <= tol * max(abs(a), abs(b), 1)

    v = vals.get
    if v("total_assets") and v("total_liabilities") is not None and v("total_equity") is not None:
        if not close(v("total_assets"), v("total_liabilities") + v("total_equity")):
            out.append((f"assets {v('total_assets'):,.0f} != liabilities+equity {v('total_liabilities') + v('total_equity'):,.0f}",
                        ["total_assets", "total_liabilities", "total_equity"]))
    if v("interest_income") and v("interest_expense") is not None and v("net_interest_income") is not None:
        if not close(v("net_interest_income"), v("interest_income") - v("interest_expense"), 0.01):
            out.append(("NII != interest income - interest expense", ["interest_income", "interest_expense", "net_interest_income"]))
    if v("profit_before_tax") and v("income_tax_expense") is not None and v("net_profit") is not None:
        # tax is stored as a positive charge; a tax CREDIT (common on a loss year) shows as NP > PBT
        if not (close(v("net_profit"), v("profit_before_tax") - v("income_tax_expense"), 0.01)
                or close(v("net_profit"), v("profit_before_tax") + v("income_tax_expense"), 0.01)):
            out.append(("profit != PBT - tax", ["profit_before_tax", "income_tax_expense", "net_profit"]))
    ta = v("total_assets")
    if ta and not (5e8 <= ta <= 1e13):
        out.append((f"total assets {ta:,.0f} ETB implausible — unit multiplier wrong?",
                    [m["key"] for m in METRICS if m["unit"] == "ETB"]))
    return out


def reverify(facts: list[dict], pages: list[list[str]], mult: float | None = None) -> dict:
    """Re-run every code-side check on stored facts (no LLM): the page-string match,
    the label guard and the statement identities. build_db calls this, so a rule
    added later applies to reports extracted before it existed.

    With `mult` (the report's unit multiplier), money values are also re-parsed from
    the printed string with parse_amount: OCR'd figures like '1.759723' or '55,89V,406'
    and scale words ('36.2 billion') were misread by the old parser. The stored sign
    is kept (it encodes the tax-credit / impairment conventions)."""
    by_col: dict[str, dict[str, float]] = {"current": {}, "prior": {}}
    for f in facts:
        if mult and BY_KEY.get(f["metric"], {}).get("unit") == "ETB":
            new = amount(f["raw_value"], mult)
            if new is None:
                f["verified"] = False
                f["unreadable"] = True
                continue
            old = f.get("value")
            f["value"] = abs(new) * (-1 if (old or new) < 0 else 1)
    for f in facts:
        if f.get("unreadable"):
            continue
        p = f.get("page") or 0
        ok = 1 <= p <= len(pages) and found_on_page(str(f["raw_value"]), pages[p - 1])
        guard = LABEL_GUARD.get(f["metric"])
        f["verified"] = bool(ok and not (guard and re.search(guard, f.get("raw_label") or "", re.I)))
        if f["verified"]:
            by_col[f["column"]][f["metric"]] = f["value"]
    for col, v in by_col.items():  # a tax credit is stored negative so profit = PBT - tax holds downstream
        pbt, tax, np_ = v.get("profit_before_tax"), v.get("income_tax_expense"), v.get("net_profit")
        if None not in (pbt, tax, np_) and tax > 0 and abs(np_ - (pbt + tax)) <= 0.01 * max(abs(np_), 1)                 and abs(np_ - (pbt - tax)) > 0.01 * max(abs(np_), 1):
            for f in facts:
                if f["column"] == col and f["metric"] == "income_tax_expense":
                    f["value"] = -abs(f["value"])
    failed = {col: check_identities(v) for col, v in by_col.items()}
    for f in facts:
        f["identity_ok"] = not [m for m, keys in failed[f["column"]] if f["metric"] in keys]
    return {col: [m for m, _ in fs] for col, fs in failed.items()}


def verify(report_id: str, raw: dict, pages: list[list[str]]) -> dict:
    mult = float(raw.get("multiplier") or 1)
    facts, problems = [], []
    by_col: dict[str, dict[str, float]] = {"current": {}, "prior": {}}
    for key, f in (raw.get("figures") or {}).items():
        if key not in BY_KEY or not isinstance(f, dict):
            continue
        unit = BY_KEY[key]["unit"]
        for col in ("current", "prior"):
            c = f.get(col)
            if not c or not c.get("raw"):
                continue
            absolute = False
            if unit == "ETB":
                got = parse_amount(str(c["raw"]))
                num, absolute = got if got else (None, False)
            else:
                num = parse_number(str(c["raw"]))
            page = int(c["page"]) if str(c.get("page") or "").isdigit() else 0
            if num is None or not (1 <= page <= len(pages)):
                problems.append(f"{key}/{col}: unparseable {c}")
                continue
            if key in POSITIVE:
                num = abs(num)
            if key == "impairment_charge":
                # "Impairment reversal/(losses)": printed positive = reversal -> negative charge.
                # Plain "Impairment charge" lines: a charge is stored positive whatever the presentation.
                lab = f.get("label") or ""
                num = -num if re.search(r"reversal|write[- ]?back|release", lab, re.I) else abs(num)
            value = num * mult if unit == "ETB" and not absolute else num
            ok = found_on_page(str(c["raw"]), pages[page - 1])
            if not ok:
                problems.append(f"{key}/{col}: '{c['raw']}' not found on page {page}")
            lab = f.get("label") or ""
            if ok and key in LABEL_GUARD and re.search(LABEL_GUARD[key], lab, re.I):
                ok = False
                problems.append(f"{key}/{col}: label '{lab}' is not this metric")
            facts.append({"metric": key, "column": col, "value": value, "raw_value": str(c["raw"]),
                          "raw_label": (f.get("label") or BY_KEY[key]["label"])[:200], "page": page, "verified": ok})
            if ok:
                by_col[col][key] = value
    failed = {col: check_identities(v) for col, v in by_col.items()}
    for f in facts:
        bad = [msg for msg, keys in failed[f["column"]] if f["metric"] in keys]
        f["identity_ok"] = not bad
    return {"facts": facts, "problems": problems,
            "identity_failures": {col: [msg for msg, _ in fs] for col, fs in failed.items()}}


# ---------------------------------------------------------------- main
def report_id(entry: dict) -> str:
    return f"{entry['bank_id']}-{entry['fiscal_year']}"


def select_reports(manifest: list[dict]) -> list[dict]:
    """One PDF per bank-year: prefer a full annual report with a text layer, else the biggest."""
    best: dict[str, dict] = {}
    for m in manifest:
        if not m.get("fiscal_year"):
            continue
        rid = report_id(m)
        readable = m.get("text_layer", False) or bool(ocr_cache(m.get("sha256")))
        rank = (readable, m.get("text_layer", False), m.get("kind") == "annual_report", m.get("pages", 0))
        if rid not in best or rank > best[rid]["_rank"]:
            best[rid] = {**m, "_rank": rank}
    return sorted(best.values(), key=report_id)


def main(argv):
    load_env()
    OUT.mkdir(parents=True, exist_ok=True)
    PAGES.mkdir(parents=True, exist_ok=True)
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    chosen = select_reports(manifest)
    SELECTION.write_text(json.dumps([{k: v for k, v in c.items() if k != "_rank"} for c in chosen], indent=1), encoding="utf-8")
    only = [a for a in argv if not a.startswith("--")]
    force = "--force" in argv
    for entry in chosen:
        rid = report_id(entry)
        if only and rid not in only and entry["bank_id"] not in only:
            continue
        dest = OUT / f"{rid}.json"
        if dest.exists() and not force:
            old = json.loads(dest.read_text(encoding="utf-8"))
            weak = sum(f["verified"] for f in old.get("facts", [])) < 15
            # a thin result read before its picture pages were OCR'd gets one more try
            if not ("--retry-weak" in argv and weak and not old.get("ocr_pages") and ocr_cache(entry.get("sha256"))):
                continue
        print(f"== {rid}  ({entry['path']}, {entry['pages']} pages)")
        if not entry.get("text_layer") and not ocr_cache(entry.get("sha256")):
            print("   no text layer (scanned) and no OCR yet — skipped; run collect/ocr.py")
            continue
        pages, ocr_pages = pdf_pages(ROOT / entry["path"], entry.get("sha256"))
        (PAGES / f"{rid}.json").write_text(json.dumps(pages, ensure_ascii=False), encoding="utf-8")
        picks = score_pages(pages)
        chosen_pages = sorted({p for ps in picks.values() for p in ps})
        print(f"   pages: {({k: [p + 1 for p in v] for k, v in picks.items()})}" + (f"; OCR pages {len(ocr_pages)}" if ocr_pages else ""))
        if not picks["financial_position"] or not picks["profit_or_loss"]:
            # no LLM call: nothing to read. Kept out of data/extracted so a later OCR run retries it.
            print("   ! statements not located" + ("" if ocr_pages else " (picture pages? run collect/ocr.py)"))
            continue
        block = "\n\n".join(f"=== PAGE {p + 1} ===\n" + "\n".join(pages[p]) for p in chosen_pages)
        raw = llm_json(PROMPT.format(metrics=metric_brief(), pages=block[:60000]))
        v = verify(rid, raw, pages)
        result = {"report_id": rid, "bank_id": entry["bank_id"], "fiscal_year": entry["fiscal_year"], "source": entry,
                  "statement_pages": {k: [p + 1 for p in ps] for k, ps in picks.items()},
                  "ocr_pages": ocr_pages,
                  "llm": {k: raw.get(k) for k in ("unit", "multiplier", "scope", "period_end_current", "period_end_prior", "auditor", "_model")},
                  **v}
        dest.write_text(json.dumps(result, indent=1, ensure_ascii=False), encoding="utf-8")
        n, ok = len(v["facts"]), sum(f["verified"] for f in v["facts"])
        print(f"   {n} facts, {ok} verified on page; unit={raw.get('unit')} x{raw.get('multiplier')}; identity: {v['identity_failures']}")
        for p in v["problems"][:6]:
            print(f"   ? {p}")
        time.sleep(4)


if __name__ == "__main__":
    main(sys.argv[1:])
