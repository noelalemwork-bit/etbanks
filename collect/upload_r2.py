"""Step 5 — put the selected report PDFs in R2 as <report_id>.pdf (what /reports/<file> serves).

    python -I collect/upload_r2.py --local     # wrangler's local R2 (next dev / wrangler dev)
    python -I collect/upload_r2.py --remote    # the deployed bucket
"""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"


def main(argv):
    where = "--remote" if "--remote" in argv else "--local"
    reports = {p.stem for p in (ROOT / "data" / "extracted").glob("*.json")}
    selection = json.loads((ROOT / "data" / "selection.json").read_text(encoding="utf-8"))
    for s in selection:
        rid = f"{s['bank_id']}-{s['fiscal_year']}"
        if rid not in reports:
            continue
        src = ROOT / s["path"]
        cmd = ["npx", "wrangler", "r2", "object", "put", f"etbanks-reports/{rid}.pdf", "--file", str(src),
               "--content-type", "application/pdf", where]
        r = subprocess.run(cmd, cwd=WEB, capture_output=True, text=True, shell=sys.platform == "win32")
        print(("ok " if r.returncode == 0 else "FAIL ") + rid, "" if r.returncode == 0 else r.stderr[-300:])


if __name__ == "__main__":
    main(sys.argv[1:])
