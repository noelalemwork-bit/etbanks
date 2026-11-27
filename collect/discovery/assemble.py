import sys, json, re, io, time, collections, concurrent.futures as cf, requests, urllib3
from urllib.parse import urlparse, quote
urllib3.disable_warnings()
from PIL import Image
HERE = str(__import__('pathlib').Path(__file__).resolve().parent)
OUT = str(__import__('pathlib').Path(__file__).resolve().parent.parent / 'seeds.json')
sys.path.insert(0, HERE)
from curated import BANKS
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}

def check(u):
    try:
        r = requests.get(u, headers={**UA, "Range": "bytes=0-1023"}, timeout=60, verify=False, stream=True, allow_redirects=True)
        head = r.raw.read(1024, decode_content=True) if r.status_code < 400 else b''
        r.close()
        size = None
        cr = r.headers.get('content-range')
        if cr and '/' in cr and cr.split('/')[-1].isdigit(): size = int(cr.split('/')[-1])
        elif r.status_code == 200 and r.headers.get('content-length', '').isdigit(): size = int(r.headers['content-length'])
        return dict(status=r.status_code, ctype=r.headers.get('content-type'), pdf=b'%PDF-' in head[:1024], bytes=size, range=(r.status_code == 206))
    except Exception as e:
        return dict(status='ERR', error=str(e)[:150], pdf=False)

def hexcol(rgb): return '#%02X%02X%02X' % rgb
def keep_col(r, g, b):
    mx, mn = max(r, g, b), min(r, g, b)
    return not ((mx > 235 and mn > 235) or mx < 30 or mx - mn < 25)
def dominant(img):
    img = img.convert('RGBA'); img.thumbnail((240, 240))
    c = collections.Counter()
    for r, g, b, a in img.getdata():
        if a >= 200 and keep_col(r, g, b): c[(r // 8 * 8, g // 8 * 8, b // 8 * 8)] += 1
    return hexcol(c.most_common(1)[0][0]) if c else None
def svg_color(t):
    c = collections.Counter()
    for h in re.findall(r'(?:fill|stop-color|stroke)\s*[:=]\s*"?\s*(#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b)', t):
        h = h.lower()
        if len(h) == 4: h = '#' + ''.join(ch * 2 for ch in h[1:])
        r, g, b = int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16)
        if keep_col(r, g, b): c[h.upper()] += 1
    return c.most_common(1)[0][0] if c else None

def logo_info(u, referer=None):
    if not u: return {}
    h = dict(UA)
    if referer: h['Referer'] = referer
    try:
        r = requests.get(quote(u, safe=':/?&=%#'), headers=h, timeout=40, verify=False)
        if r.status_code >= 400: return dict(logo_status=r.status_code)
        b = r.content
        if b'<svg' in b[:3000]:
            t = b.decode('utf8', 'replace')
            raster_only = '<image' in t and not re.search(r'<path|<polygon|<rect|<circle|<ellipse|<polyline', t)
            full_bg = bool(re.search(r'<rect[^>]*width="100%"[^>]*height="100%"[^>]*fill="#?(?:fff|ffffff|white)"', t, re.I))
            return dict(logo_format='svg', logo_transparent=(not raster_only and not full_bg), logo_transparency_check='svg: vector paths, no full-canvas background rect' if not raster_only and not full_bg else 'svg wraps a raster or has a full background', logo_bytes=len(b), _color=svg_color(t))
        im = Image.open(io.BytesIO(b)); fmt = (im.format or '').lower()
        trans = False; corners = None
        if im.mode in ('RGBA', 'LA', 'PA') or 'transparency' in im.info:
            a = im.convert('RGBA').getchannel('A'); trans = a.getextrema()[0] < 255
            w, hh = im.size; corners = [a.getpixel(p) for p in [(0, 0), (w - 1, 0), (0, hh - 1), (w - 1, hh - 1)]]
        return dict(logo_format=fmt, logo_transparent=trans, logo_transparency_check=f'PIL mode={im.mode}, min alpha<255={trans}, corner alpha={corners}', logo_size=list(im.size), logo_bytes=len(b), _color=dominant(im))
    except Exception as e:
        return dict(logo_error=str(e)[:120])

# collect URL checks, polite per host
urls = set()
for bid, b in BANKS.items():
    for fy, kind, u, ex in b['reports']:
        if ex.get('verified') is False: continue
        urls.add(u); urls.update(ex.get('alt_urls', []))
byhost = collections.defaultdict(list)
for u in urls: byhost[urlparse(u).netloc].append(u)
res = {}
def run(host):
    for u in byhost[host]:
        res[u] = check(u); time.sleep(0.35)
with cf.ThreadPoolExecutor(16) as ex: list(ex.map(run, list(byhost)))
logos = {}
with cf.ThreadPoolExecutor(10) as ex:
    for bid, li in zip(BANKS, ex.map(lambda b: logo_info(b.get('logo'), b.get('logo_referer')), BANKS.values())):
        logos[bid] = li

out = []
for bid, b in BANKS.items():
    reps = []
    for fy, kind, u, ex in b['reports']:
        e = dict(fiscal_year=fy, url=u, kind=kind)
        if ex.get('verified') is False:
            e.update(verified=False, bytes=None)
        else:
            c = res[u]
            e.update(verified=bool(c.get('pdf')), bytes=c.get('bytes'), http_status=c.get('status'), range_supported=c.get('range'))
            if not c.get('pdf'): e['verify_error'] = c.get('error') or f"status {c.get('status')} ctype {c.get('ctype')}"
        e['language'] = ex.get('language', 'en')
        if 'esx.et' in u: e['source'] = 'esx_mirror'
        elif 'drive.usercontent.google.com' in u: e['source'] = 'google_drive'
        else: e['source'] = 'bank_site'
        if ex.get('fy_basis'): e['fy_basis'] = ex['fy_basis']
        if ex.get('note'): e['note'] = ex['note']
        alts = []
        for a in ex.get('alt_urls', []):
            c = res[a]
            alts.append(dict(url=a, verified=bool(c.get('pdf')), bytes=c.get('bytes')))
        if alts: e['alt_urls'] = alts
        reps.append(e)
    li = logos[bid]
    entry = dict(id=bid, name=b['name'], homepage=b['homepage'], report_pages=b['report_pages'], reports=reps,
                 logo=b.get('logo'), logo_format=li.get('logo_format'), logo_transparent=li.get('logo_transparent'),
                 logo_transparency_check=li.get('logo_transparency_check') or li.get('logo_error') or (f"HTTP {li.get('logo_status')}" if li.get('logo_status') else None))
    if li.get('logo_size'): entry['logo_size'] = li['logo_size']
    if b.get('logo_referer'): entry['logo_requires_referer'] = b['logo_referer']
    entry['brand_color'] = b.get('brand') or li.get('_color')
    entry['notes'] = b['notes']
    out.append(entry)

json.dump({"generated": "2026-11-25", "fiscal_year_convention": "Ethiopian FY ends 30 June (Sene 30); '2023/24' = FY ending June 2024", "banks": out}, open(OUT, 'w', encoding='utf8'), indent=2, ensure_ascii=False)
# summary
fys = ["2020/21", "2021/22", "2022/23", "2023/24", "2024/25", "2025/26"]
cnt = collections.Counter()
for e in out:
    have = {r['fiscal_year'] for r in e['reports'] if r['verified']}
    for f in fys:
        if f in have: cnt[f] += 1
    bad = [r['url'] for r in e['reports'] if not r['verified']] + [a['url'] for r in e['reports'] for a in r.get('alt_urls', []) if not a['verified']]
    print(e['id'], sorted(have), '| logo', e['logo_format'], e['logo_transparent'], e['brand_color'], '| BAD:', bad)
print(dict(cnt), len(out))
