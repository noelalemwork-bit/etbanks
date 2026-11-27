"""Per-page unit detection: which multiplier a statement or note page prints.

Pass A/B ask the model for ONE unit per report and scale every figure by it. Two
things break that, so build_db re-derives the unit per page in code:

  * units differ between statements in the same report: Gadaa 2025 prints its
    income statement in "Birr" and its balance sheet in "Birr'000";
  * the unit line is typed many ways — Birr'000, Birr’000 (curly), ETB'000,
    "In thousands of Birr", Birr million — and OCR mangles it further:
    Birr'ooo, Birr'o00, Birrtooo, Birr ’0O0.

Only header-like evidence counts (a table cell that is just the unit, or an
"in thousands/millions" phrase), never a number in a sentence. A page with no
evidence, or with conflicting evidence, returns None and keeps the report's unit.
"""
from __future__ import annotations

import re

APOS = r"['’‘`´ʼ′]"
Z = r"[0oO]"  # OCR reads zeros as o/O
CUR = r"(?:birr|etb|br)"

# a whole cell that names the unit
CELL_1000 = re.compile(rf"^\(?\s*{CUR}\s*(?:{APOS}|t|\s)?\s*{Z}{{3}}\s*'?s?\s*\)?$|^\(?\s*{APOS}?\s*{Z}{{3}}\s*{APOS}?s?\s*\)?$"
                       rf"|^\(?\s*{Z}{{3}}\s*{APOS}?\s*s?\s*{CUR}\s*\)?$", re.I)
CELL_1M = re.compile(rf"^\(?\s*{CUR}\s*(?:{APOS}|\s)?\s*(?:m|mn|mln|million|millions|{Z}{{3}}\s*,?\s*{Z}{{3}})\s*\)?$|^\(?\s*{CUR}\s+in\s+millions?\s*\)?$", re.I)
CELL_1 = re.compile(rf"^\(?\s*{CUR}\s*\)?$", re.I)
# phrases anywhere on a line
PHRASE_1000 = re.compile(rf"in\s+thousands|thousands\s+of\s+{CUR}|{CUR}\s+in\s+thousands|{CUR}\s*{APOS}\s*{Z}{{3}}\b(?!\s*,?\s*{Z}{{3}})", re.I)
PHRASE_1M = re.compile(rf"in\s+millions|millions\s+of\s+{CUR}|{CUR}\s+in\s+millions", re.I)


def page_unit(rows: list[str] | str) -> float | None:
    """The multiplier this page's tables print in, or None if the page doesn't say."""
    lines = rows if isinstance(rows, list) else str(rows).splitlines()
    votes = {1.0: 0, 1e3: 0, 1e6: 0}
    for line in lines:
        cells = [c.strip() for c in line.split("|")]
        # header rows: "Notes | Birr'000 | Birr'000", "| ETB | ETB"; skip prose (long single cells)
        if len(cells) > 1 or len(line) <= 40:
            for c in cells:
                if CELL_1M.match(c):
                    votes[1e6] += 1
                elif CELL_1000.match(c):
                    votes[1e3] += 1
                elif CELL_1.match(c):
                    votes[1.0] += 1
        if PHRASE_1M.search(line):
            votes[1e6] += 1
        elif PHRASE_1000.search(line):
            votes[1e3] += 1
    found = [m for m, n in votes.items() if n]
    if len(found) == 1:
        return found[0]
    if len(found) > 1:
        # "Birr | Birr'000" on one page is rare; trust a clear majority (>= 3x), else don't guess
        best = max(found, key=lambda m: votes[m])
        if all(votes[best] >= 3 * votes[m] for m in found if m != best):
            return best
    return None


def rescale(value: float | None, page: int | None, report_mult: float, units: list[float | None]) -> float | None:
    """A money value scaled by the report's multiplier, rescaled to its own page's unit."""
    if value is None or not page or not 1 <= page <= len(units):
        return value
    pm = units[page - 1]
    if pm is None or pm == report_mult or not report_mult:
        return value
    return value / report_mult * pm
