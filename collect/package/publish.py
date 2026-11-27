"""Move the Bank Report data onto your own Cloudinary (and optionally your own Cloudflare D1).

Run it from inside the unzipped package folder:

    pip install -r requirements.txt
    python publish.py                 # asks for your Cloudinary keys, uploads everything
    python publish.py --d1            # ...then also loads the database into Cloudflare D1

What it does
  1. Asks for your Cloudinary cloud name, API key and API secret (or reads
     CLOUDINARY_URL / CLOUDINARY_CLOUD_NAME + CLOUDINARY_API_KEY + CLOUDINARY_API_SECRET
     from the environment) and checks them against Cloudinary before uploading.
  2. Uploads every report PDF in pdfs/ as a raw file <prefix>/<report_id>.pdf.
     A PDF above your plan's file-size limit (10 MB on the free plan) is re-saved
     with its images downsampled: pages that citations land on keep a readable
     resolution, page numbering never moves. Needs PyMuPDF; without it such files
     are skipped and the site links to the bank's own copy instead.
  3. Uploads the extracted data (db/ and data/) as zip archives under <prefix>/data/.
  4. Writes pdf_hosting.json and pdf_urls.sql (points the database at YOUR copies).
  5. With --d1: logs in to Cloudflare through wrangler (a browser window opens the
     first time), creates the D1 database if needed, loads db/etbanks.sql and
     pdf_urls.sql, and prints the database id for web/wrangler.jsonc.

It is safe to stop and re-run: finished uploads are recorded in publish-state.json
and skipped. Your secret is never written to disk.

Options
  --prefix NAME     Cloudinary folder (default: etbanks)
  --limit-mb N      override the per-file limit Cloudinary reports for your plan
  --only ID ...     only these report ids (e.g. awash-2024) or banks (e.g. awash)
  --skip-pdfs       --skip-data       leave that part out
  --d1 [NAME]       also load Cloudflare D1 (database name, default: etbanks)
  --yes             don't ask before the D1 load
  --dry-run         show what would be uploaded, upload nothing
"""
from __future__ import annotations

import getpass
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from urllib.parse import unquote, urlparse

HERE = Path(__file__).resolve().parent
STATE = HERE / "publish-state.json"
IMG = dict(lossy=True, lossless=True, bitonal=True, color=True, gray=True)
# (dpi for ordinary pages, dpi for cited pages); None = one resolution for the whole file
TIERS = [(150, None), (110, 220), (90, 170), (72, 150), (60, 130), (50, 110)]

try:
    import requests
except ImportError:  # pragma: no cover
    sys.exit("This script needs the 'requests' package:  pip install -r requirements.txt")


# --------------------------------------------------------------------------- credentials

class Cloud:
    def __init__(self, name: str, key: str, secret: str):
        self.name, self.key, self.secret = name.strip(), key.strip(), secret.strip()

    def sign(self, params: dict) -> dict:
        to_sign = "&".join(f"{k}={params[k]}" for k in sorted(params)) + self.secret
        return {**params, "signature": hashlib.sha1(to_sign.encode()).hexdigest(), "api_key": self.key}

    def admin(self, path: str) -> requests.Response:
        return requests.get(f"https://api.cloudinary.com/v1_1/{self.name}/{path}", auth=(self.key, self.secret), timeout=60)


def ask_credentials() -> Cloud:
    url = os.environ.get("CLOUDINARY_URL", "")
    env = [os.environ.get(k, "") for k in ("CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET")]
    if url.startswith("cloudinary://"):
        print("Using CLOUDINARY_URL from the environment.")
        return parse_url(url)
    if all(env):
        print("Using CLOUDINARY_CLOUD_NAME / _API_KEY / _API_SECRET from the environment.")
        return Cloud(*env)
    print("Cloudinary credentials: Console -> Settings -> API Keys (https://console.cloudinary.com/settings/api-keys).")
    print("Paste the API environment variable (cloudinary://KEY:SECRET@CLOUD_NAME), or press Enter to type them one by one.")
    url = getpass.getpass("CLOUDINARY_URL (hidden, Enter to skip): ").strip()
    if url.startswith("CLOUDINARY_URL="):
        url = url.split("=", 1)[1]
    if url:
        return parse_url(url)
    name = input("Cloud name: ").strip()
    key = input("API key: ").strip()
    secret = getpass.getpass("API secret (hidden): ").strip()
    return Cloud(name, key, secret)


def parse_url(url: str) -> Cloud:
    u = urlparse(url.strip())
    if u.scheme != "cloudinary" or not (u.username and u.password and u.hostname):
        sys.exit("That is not a cloudinary://KEY:SECRET@CLOUD_NAME URL.")
    return Cloud(u.hostname, unquote(u.username), unquote(u.password))


def check_account(c: Cloud, override_mb: float | None) -> int:
    """Verifies the keys and returns the raw-file size limit in bytes."""
    r = c.admin("usage")
    if r.status_code == 401:
        sys.exit("Cloudinary refused these credentials (401). Check the API key and secret.")
    if r.status_code == 404:
        sys.exit(f"Cloudinary has no cloud named '{c.name}'. Check the cloud name.")
    if r.status_code != 200:
        sys.exit(f"Cloudinary answered HTTP {r.status_code}: {r.text[:200]}")
    u = r.json()
    limits = u.get("media_limits") or {}
    raw = limits.get("raw_max_size_bytes")
    limit = int(override_mb * 2**20) if override_mb else int(raw) if raw else 10 * 2**20
    used = (u.get("storage") or {}).get("usage")
    print(f"Cloudinary account '{c.name}' OK · plan: {u.get('plan', '?')} · raw file limit {limit / 2**20:.0f} MB"
          + (f" · storage used {used / 2**20:.0f} MB" if isinstance(used, (int, float)) else ""))
    return limit - 64 * 1024  # a little headroom under the hard cap


# --------------------------------------------------------------------------- uploads

CHUNK = 20 * 2**20


def upload(c: Cloud, path: Path, public_id: str) -> dict:
    """Signed raw upload; files over 20 MB go in chunks (Cloudinary's limit per request is 100 MB)."""
    size = path.stat().st_size
    endpoint = f"https://api.cloudinary.com/v1_1/{c.name}/raw/upload"
    params = c.sign({"public_id": public_id, "overwrite": "true", "invalidate": "true", "timestamp": str(int(time.time()))})
    filename = public_id.rsplit("/", 1)[-1]
    with open(path, "rb") as f:
        if size <= CHUNK:
            r = post(endpoint, params, {"file": (filename, f)})
        else:
            uid = hashlib.sha1(f"{public_id}{time.time()}".encode()).hexdigest()[:16]
            start = 0
            while start < size:
                data = f.read(CHUNK)
                end = start + len(data) - 1
                r = post(endpoint, params, {"file": (filename, data)},
                         {"X-Unique-Upload-Id": uid, "Content-Range": f"bytes {start}-{end}/{size}"})
                start = end + 1
    return r.json()


def post(url: str, data: dict, files: dict, headers: dict | None = None) -> requests.Response:
    for attempt in range(4):
        try:
            r = requests.post(url, data=data, files=files, headers=headers or {}, timeout=900)
        except requests.RequestException as e:
            err = str(e)
        else:
            if r.status_code == 200:
                return r
            if r.status_code < 500 and r.status_code != 420 and r.status_code != 429:
                raise RuntimeError(f"HTTP {r.status_code}: {r.text[:300]}")
            err = f"HTTP {r.status_code}"
        for v in files.values():  # rewind for the retry
            if hasattr(v[1], "seek"):
                v[1].seek(0)
        wait = 15 * (attempt + 1)
        print(f"    upload failed ({err}); retrying in {wait}s")
        time.sleep(wait)
    raise RuntimeError("upload failed 4 times")


def signed_download(c: Cloud, public_id: str) -> str:
    p = c.sign({"public_id": public_id, "type": "upload", "timestamp": str(int(time.time()))})
    return requests.Request("GET", f"https://api.cloudinary.com/v1_1/{c.name}/raw/download", params=p).prepare().url


# --------------------------------------------------------------------------- shrinking

def _tmp(suffix: str = ".pdf") -> Path:
    fd, name = tempfile.mkstemp(suffix=suffix)
    os.close(fd)
    return Path(name)


def _rewrite(src: Path, dpi: int, quality: int, cache: dict) -> Path | None:
    """src with images resampled to dpi, made in a child process: MuPDF's
    rewrite_images can crash when called twice in one process."""
    if (dpi, quality) not in cache:
        out = _tmp()
        for q in dict.fromkeys((quality, 75, 60)):
            r = subprocess.run([sys.executable, "-I", __file__, "--rewrite", str(src), str(out), str(dpi), str(q)],
                               capture_output=True, text=True, timeout=1800)
            if r.returncode == 0 and out.stat().st_size:
                break
        else:
            out.unlink(missing_ok=True)
            out = None
        cache[(dpi, quality)] = out
    return cache[(dpi, quality)]


def shrink(src: Path, keys: set[int], limit: int) -> tuple[Path, str] | None:
    import pymupdf
    ratio = src.stat().st_size / limit
    start = 0 if ratio < 1.6 else 1 if ratio < 3 else 2 if ratio < 6 else 3
    cache: dict = {}
    try:
        for other, key in TIERS[start:]:
            low = _rewrite(src, other, 55 if key else 75, cache)
            hi = _rewrite(src, key, 80, cache) if key and keys else None
            if not low or (key and keys and not hi):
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
            if out.stat().st_size <= limit:
                return out, (f"{len(keys)} cited pages at {key} dpi, rest at {other} dpi" if hi else f"images at {other} dpi")
            out.unlink()
        return None
    finally:
        for p in cache.values():
            if p:
                p.unlink(missing_ok=True)


def rewrite(src: str, out: str, dpi: int, quality: int) -> None:
    import pymupdf
    doc = pymupdf.open(src)
    doc.rewrite_images(**IMG, dpi_threshold=dpi + 10, dpi_target=dpi, quality=quality)
    doc.save(out, garbage=3, deflate=True)
    doc.close()


# --------------------------------------------------------------------------- steps

def load_state() -> dict:
    return json.loads(STATE.read_text(encoding="utf-8")) if STATE.exists() else {}


def save_state(s: dict) -> None:
    STATE.write_text(json.dumps(s, indent=1), encoding="utf-8")


def publish_pdfs(c: Cloud, limit: int, prefix: str, only: list[str], dry: bool, state: dict) -> None:
    reports = json.loads((HERE / "reports.json").read_text(encoding="utf-8"))
    done = state.setdefault("pdfs", {})
    try:
        import pymupdf  # noqa: F401
        can_shrink = True
    except ImportError:
        can_shrink = False
    todo = [r for r in reports
            if (not only or r["id"] in only or r["bank_id"] in only)
            and not (done.get(r["id"], {}).get("sha256") == r["sha256"] and done[r["id"]].get("prefix") == prefix
                     and (done[r["id"]].get("url") or done[r["id"]].get("too_big")))]
    big = sum(1 for r in todo if r["bytes"] > limit)
    print(f"\nPDFs: {len(reports)} reports, {len(todo)} to upload ({big} above the {limit / 2**20:.0f} MB limit"
          + ("" if can_shrink or not big else "; PyMuPDF not installed, those will be skipped") + ")")
    if dry:
        for r in todo:
            print(f"  would upload {r['id']} ({r['bytes'] / 2**20:.1f} MB)")
        return
    for n, r in enumerate(todo, 1):
        src = HERE / r["file"]
        if not src.exists():
            print(f"  [{n}/{len(todo)}] {r['id']}: {r['file']} missing from the package, skipped")
            continue
        public_id = f"{prefix}/{r['id']}.pdf"
        tmp, how = None, "original"
        t0 = time.time()
        try:
            if r["bytes"] > limit:
                if not can_shrink:
                    print(f"  [{n}/{len(todo)}] {r['id']}: {r['bytes'] / 2**20:.0f} MB, over the limit; install pymupdf to shrink it")
                    continue
                got = shrink(src, {p - 1 for p in r.get("key_pages") or []}, limit)
                if not got:
                    done[r["id"]] = {"sha256": r["sha256"], "prefix": prefix, "too_big": True}
                    print(f"  [{n}/{len(todo)}] {r['id']}: still over the limit after downsampling; the site will use the bank's own copy")
                    continue
                tmp, how = got
            res = upload(c, tmp or src, public_id)
            head = requests.get(signed_download(c, public_id), headers={"range": "bytes=0-4"}, timeout=60)
            if not head.content.startswith(b"%PDF"):
                raise RuntimeError(f"uploaded, but the signed download did not return the PDF (HTTP {head.status_code})")
            done[r["id"]] = {"sha256": r["sha256"], "prefix": prefix, "url": res["secure_url"], "bytes": res["bytes"],
                             "source_bytes": r["bytes"], "compressed": how}
            print(f"  [{n}/{len(todo)}] {r['id']}: {r['bytes'] / 2**20:.1f} MB -> {res['bytes'] / 2**20:.1f} MB ({how}), {time.time() - t0:.0f}s")
        except Exception as e:  # keep going; a re-run retries it
            print(f"  [{n}/{len(todo)}] {r['id']}: FAILED {str(e)[:240]}")
        finally:
            if tmp:
                tmp.unlink(missing_ok=True)
            save_state(state)


def publish_data(c: Cloud, limit: int, prefix: str, dry: bool, state: dict) -> None:
    files = sorted(p for d in ("db", "data") if (HERE / d).exists() for p in (HERE / d).rglob("*") if p.is_file())
    fp = hashlib.sha256("\n".join(f"{p.relative_to(HERE).as_posix()}:{p.stat().st_size}" for p in files).encode()).hexdigest()
    prev = state.get("data") or {}
    if prev.get("fingerprint") == fp and prev.get("prefix") == prefix and prev.get("archives"):
        print(f"\nData: already uploaded ({len(prev['archives'])} archive(s)).")
        return
    total = sum(p.stat().st_size for p in files)
    print(f"\nData: {len(files)} files, {total / 2**20:.0f} MB, packed into zip archives of at most {limit / 2**20:.0f} MB")
    if dry:
        return
    work = Path(tempfile.mkdtemp())
    archives: list[Path] = []
    contents: dict[str, list[str]] = {}
    try:
        z = None
        for p in files:
            if z is None:
                archives.append(work / f"part-{len(archives) + 1:02d}.zip")
                z = zipfile.ZipFile(archives[-1], "w", zipfile.ZIP_DEFLATED, compresslevel=9)
                contents[archives[-1].name] = []
            z.write(p, p.relative_to(HERE).as_posix())
            contents[archives[-1].name].append(p.relative_to(HERE).as_posix())
            z.fp.flush()
            if archives[-1].stat().st_size > limit * 0.85:  # next file starts a new archive
                z.close()
                z = None
        if z:
            z.close()
        over = [a.name for a in archives if a.stat().st_size > limit]
        if over:
            sys.exit(f"An archive came out over the limit ({', '.join(over)}); re-run with a larger --limit-mb.")
        uploaded = []
        for a in archives:
            res = upload(c, a, f"{prefix}/data/{a.name}")
            uploaded.append({"name": a.name, "url": res["secure_url"], "bytes": res["bytes"], "files": len(contents[a.name])})
            print(f"  {a.name}: {res['bytes'] / 2**20:.1f} MB, {len(contents[a.name])} files")
        index = work / "index.json"
        index.write_text(json.dumps({"archives": uploaded, "contents": contents}, indent=1), encoding="utf-8")
        upload(c, index, f"{prefix}/data/index.json")
        state["data"] = {"fingerprint": fp, "prefix": prefix, "archives": uploaded}
        save_state(state)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def write_outputs(state: dict) -> Path:
    reports = json.loads((HERE / "reports.json").read_text(encoding="utf-8"))
    done = state.get("pdfs", {})
    hosting = {r["id"]: done.get(r["id"], {}) for r in reports}
    (HERE / "pdf_hosting.json").write_text(json.dumps(hosting, indent=1), encoding="utf-8")
    q = lambda s: "NULL" if s is None else "'" + str(s).replace("'", "''") + "'"  # noqa: E731
    lines = ["-- Point each report at YOUR hosted PDF; NULL = the site proxies the bank's own copy."]
    lines += [f"UPDATE reports SET pdf_url = {q(h.get('url'))} WHERE id = {q(rid)};" for rid, h in hosting.items()]
    sql = HERE / "pdf_urls.sql"
    sql.write_text("\n".join(lines) + "\n", encoding="utf-8")
    ok = sum(1 for h in hosting.values() if h.get("url"))
    print(f"\n{ok} of {len(hosting)} PDFs hosted on your Cloudinary -> pdf_hosting.json, pdf_urls.sql")
    return sql


# --------------------------------------------------------------------------- Cloudflare D1

def wrangler(*args: str, capture: bool = True) -> subprocess.CompletedProcess:
    cmd = ["npx", "--yes", "wrangler@4", *args]
    return subprocess.run(cmd, capture_output=capture, text=True, encoding="utf-8", errors="replace",
                          shell=sys.platform == "win32", cwd=HERE)


def load_d1(name: str, pdf_sql: Path, yes: bool) -> None:
    if not shutil.which("npx"):
        sys.exit("\nThe D1 step needs Node.js (for wrangler): install it from https://nodejs.org and re-run with --d1.")
    print(f"\nCloudflare D1: database '{name}'")
    who = wrangler("whoami")
    if "not authenticated" in (who.stdout + who.stderr).lower() or who.returncode != 0:
        print("  Not logged in to Cloudflare: opening the wrangler login in your browser...")
        if wrangler("login", capture=False).returncode != 0:
            sys.exit("  wrangler login failed.")
    lst = wrangler("d1", "list", "--json")
    try:
        dbs = json.loads(lst.stdout[lst.stdout.index("["):])
    except ValueError:
        sys.exit(f"  could not list D1 databases:\n{(lst.stdout + lst.stderr)[-800:]}")
    db = next((d for d in dbs if d.get("name") == name), None)
    if not db:
        print(f"  creating database '{name}'...")
        cr = wrangler("d1", "create", name)
        if cr.returncode != 0:
            sys.exit(f"  create failed:\n{(cr.stdout + cr.stderr)[-800:]}")
        lst = wrangler("d1", "list", "--json")
        db = next(d for d in json.loads(lst.stdout[lst.stdout.index("["):]) if d.get("name") == name)
    full = HERE / "db" / "etbanks.sql"
    print(f"  loading {full.name} ({full.stat().st_size / 2**20:.0f} MB). A full load writes ~80k rows;")
    print("  the free plan allows 100k rows written per day per account, so run this once a day at most.")
    if not yes and input("  Continue? [y/N] ").strip().lower() not in ("y", "yes"):
        print("  skipped.")
        return
    for f in (full, pdf_sql):
        r = wrangler("d1", "execute", name, "--remote", f"--file={f}", "-y")
        out = r.stdout + r.stderr
        if r.returncode != 0 or "ERROR" in out:
            sys.exit(f"  loading {f.name} failed:\n{out[-1500:]}")
        print(f"  {f.name}: ok")
    print(f"\n  Done. In web/wrangler.jsonc set d1_databases[0].database_id = \"{db.get('uuid') or db.get('id')}\"")
    print("  and give the Worker your Cloudinary keys:  npx wrangler secret put CLOUDINARY_API_KEY  (and CLOUDINARY_API_SECRET)")


# --------------------------------------------------------------------------- main

def main(argv: list[str]) -> None:
    def val(flag: str, default=None):
        if flag in argv and argv.index(flag) + 1 < len(argv) and not argv[argv.index(flag) + 1].startswith("--"):
            return argv[argv.index(flag) + 1]
        return default
    prefix = re.sub(r"[^A-Za-z0-9_/-]", "", val("--prefix", "etbanks")).strip("/") or "etbanks"
    limit_mb = float(val("--limit-mb")) if val("--limit-mb") else None
    only = []
    if "--only" in argv:
        for a in argv[argv.index("--only") + 1:]:
            if a.startswith("--"):
                break
            only.append(a)
    dry = "--dry-run" in argv
    d1 = "--d1" in argv

    c = ask_credentials()
    limit = check_account(c, limit_mb)
    state = load_state()
    if "--skip-pdfs" not in argv:
        publish_pdfs(c, limit, prefix, only, dry, state)
    if "--skip-data" not in argv and not only:
        publish_data(c, limit, prefix, dry, state)
    if dry:
        return
    pdf_sql = write_outputs(state)
    print(f"Everything is under the '{prefix}/' folder of your Cloudinary Media Library (type: raw).")
    if d1:
        load_d1(val("--d1", "etbanks"), pdf_sql, "--yes" in argv)
    else:
        print("To load the database into your own Cloudflare D1 as well, re-run with --d1 (uploads are not repeated).")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--rewrite"]:
        _, _, src, out, dpi, quality = sys.argv
        rewrite(src, out, int(dpi), int(quality))
    else:
        try:
            main(sys.argv[1:])
        except KeyboardInterrupt:
            print("\nStopped. Re-run to continue where it left off.")
