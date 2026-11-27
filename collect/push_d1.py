"""Step 6 — push the database to D1 incrementally.

build_db.py writes web/db/parts/: 00-schema (DDL, drops everything), 01-vocab,
02-banks (upserts) and one r-<report>.sql per report that deletes and re-inserts
everything that report contributes. This script compares each part's hash with
what was last pushed to the target and sends only what changed:

  * schema or vocabulary changed (or first push) -> full load, every part;
  * otherwise -> changed banks/report parts, plus deletes for reports that are gone.

Why: D1's free tier allows 100k rows written per UTC day for the WHOLE account
(another site on the same account may spend part of it). A full load is ~30-60k rows;
a single report is a few hundred.

    python -I collect/push_d1.py --remote [--build] [--dry-run] [--full] [--budget N]
    python -I collect/push_d1.py --local  [--build]

Budget guard: every remote push adds its estimated rows written to
data/d1-ledger.json (per UTC day). --budget N (default 75000 of the account's
100k) makes a push that would cross it exit 3 without sending anything; the
publish loop just retries after midnight UTC. Estimate: inserts x1.4 (index writes,
calibrated on the first full load: 24.8k inserts -> 33.7k rows), and a replaced
report costs its old rows again as deletes.

Remote pushes use the wrangler OAuth login of the etbanks account (ACCOUNT_ID).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_db import MIGRATE_VIEWS, PARTS, delete_report, refresh_sql  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
# Moved 2026-11-25 to its own Cloudflare account (its own free D1 budget; the old
# account's 100k writes/day were shared with another site). Pushes use the
# wrangler OAuth login for this account. CLOUDFLARE_API_TOKEN in ../.env belongs to
# the OLD account (another project) and is deliberately NOT passed to wrangler.
# The account is the one named in web/wrangler.jsonc (one place to change it).
_m = re.search(r'"account_id"\s*:\s*"([0-9a-f]{32})"', (WEB / "wrangler.jsonc").read_text(encoding="utf-8"))
ACCOUNT_ID = os.environ.get("CLOUDFLARE_ACCOUNT_ID") or (_m.group(1) if _m else None)


from envfile import load_env  # noqa: E402  (repo .env, then the folder above)


def digest(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def run_sql_file(sql: str, target: str) -> tuple[bool, str]:
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False, encoding="utf-8") as f:
        f.write(sql)
        path = f.name
    try:
        env = dict(os.environ)
        env.pop("CLOUDFLARE_API_TOKEN", None)  # old account's token; use the OAuth login
        if target == "--remote" and ACCOUNT_ID:
            env["CLOUDFLARE_ACCOUNT_ID"] = ACCOUNT_ID
        r = subprocess.run(["npx", "wrangler", "d1", "execute", "etbanks", target, f"--file={path}", "-y"],
                           cwd=WEB, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           env=env, shell=sys.platform == "win32", timeout=1800)
        out = (r.stdout or "") + (r.stderr or "")
        return r.returncode == 0 and "ERROR" not in out, out[-1500:]
    finally:
        os.unlink(path)


def main(argv: list[str]) -> int:
    target = "--remote" if "--remote" in argv else "--local"
    dry = "--dry-run" in argv
    load_env()
    if "--build" in argv:
        import build_db
        build_db.main()
    state_path = ROOT / "data" / f"d1-state{'-remote' if target == '--remote' else '-local'}.json"
    state: dict[str, str] = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {}
    current = {p.stem: digest(p) for p in sorted(PARTS.glob("*.sql"))}

    # financials / bank_year / breakdown became tables (materialised); a database
    # that still has them as views gets them dropped first, then a full load
    migrate = state.get("_materialized") != "1"
    full = migrate or "--full" in argv or any(state.get(k) != current.get(k) for k in ("00-schema", "01-vocab"))
    if full:
        send = sorted(current)
        gone: list[str] = []
    else:
        send = [k for k in sorted(current) if state.get(k) != current[k]]
        gone = [k for k in state if k.startswith("r-") and k not in current]
    if not send and not gone:
        print(f"d1 {target[2:]}: up to date ({len(current)} parts)")
        return 0

    sql = [f"-- migrate: views -> materialised tables", *MIGRATE_VIEWS] if migrate else []
    for k in gone:
        sql += [f"-- {k} is gone", *delete_report(k[2:])]
    for k in send:
        sql.append((PARTS / f"{k}.sql").read_text(encoding="utf-8"))
    # re-materialise what changed: everything on a full load or a bank-table change,
    # else just the banks whose report parts were sent or removed
    if full or "02-banks" in send:
        sql += refresh_sql()
    else:
        sql += refresh_sql([k[2:].rsplit("-", 1)[0] for k in [*send, *gone] if k.startswith("r-")])
    body = "\n".join(sql) + "\n"
    n_rows = sum(1 for line in body.splitlines() if line.startswith(("INSERT", "DELETE")))
    what = "FULL load" if full else f"{len(send)} part(s): {', '.join(send[:8])}{' ...' if len(send) > 8 else ''}"
    print(f"d1 {target[2:]}: {what}{f'; removing {gone}' if gone else ''} (~{n_rows} statements, {len(body) / 1e6:.1f} MB)")
    n_ins = sum(1 for line in body.splitlines() if line.startswith("INSERT"))
    # + the refresh: ~10k rows re-materialised on a full load, a few hundred a bank otherwise.
    # x1.6: calibrated on the new account's first full load (estimated 52,409, Cloudflare
    # counted 82,024 rows written: the materialised tables' indexes and FTS shadow rows)
    est = int(1.6 * (n_ins * 1.4 * (1 if full else 2) + (14000 if full else 2000)))
    ledger_path = ROOT / "data" / "d1-ledger.json"
    ledger = json.loads(ledger_path.read_text(encoding="utf-8")) if ledger_path.exists() else {}
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    budget = int(argv[argv.index("--budget") + 1]) if "--budget" in argv else 75000
    if target == "--remote":
        print(f"   ~{est:,} rows written; ledger today {ledger.get(today, 0):,} of {budget:,}")
        if not dry and ledger.get(today, 0) + est > budget:
            print("   DEFERRED: would cross today's D1 write budget; retry after 00:00 UTC")
            return 3
    if dry:
        return 0
    ok, out = run_sql_file(body, target)
    if not ok:
        print("   FAILED:\n" + out)
        return 1
    new_state = dict(current) if full else {**{k: v for k, v in state.items() if k not in gone}, **{k: current[k] for k in send}}
    new_state["_materialized"] = "1"
    state_path.write_text(json.dumps(new_state, indent=1), encoding="utf-8")
    if target == "--remote":
        ledger[today] = ledger.get(today, 0) + est
        ledger_path.write_text(json.dumps(dict(sorted(ledger.items())[-14:]), indent=1), encoding="utf-8")
    print("   ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
