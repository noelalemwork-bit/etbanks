import sys, json, re, io, time, collections, concurrent.futures as cf, requests, urllib3
from urllib.parse import urlparse
urllib3.disable_warnings()
from PIL import Image
HERE = str(__import__('pathlib').Path(__file__).resolve().parent)
sys.path.insert(0, HERE)
from banks import BANKS
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}
crawl = json.load(open(HERE + r'\crawl.json'))

def score(u):
    l = u.lower(); s = 0
    if l.split('?')[0].endswith('.svg'): s += 50
    if l.split('?')[0].endswith('.png'): s += 20
    if 'logo' in l: s += 20
    if re.search(r'white|footer|favicon|icon|cropped|32x32|192x192|180x180|ebirr|apple|google|play|store|partner|visa|master|fb|twitter|telegram|whatsapp|linkedin|youtube|instagram|tiktok|swift|wadya|-150x|-300x', l): s -= 40
    if re.search(r'og|banner|slider|\.jpe?g', l): s -= 30
    return s

def hexcol(rgb): return '#%02X%02X%02X' % rgb

def dominant(img):
    img = img.convert('RGBA'); img.thumbnail((200, 200))
    c = collections.Counter()
    for r, g, b, a in img.getdata():
        if a < 200: continue
        mx, mn = max(r, g, b), min(r, g, b)
        if mx > 235 and mn > 235: continue  # white
        if mx < 30: continue  # black
        if mx - mn < 25: continue  # grey
        c[(r // 8 * 8, g // 8 * 8, b // 8 * 8)] += 1
    return hexcol(c.most_common(1)[0][0]) if c else None

def svg_color(txt):
    cols = re.findall(r'(?:fill|stop-color|stroke)\s*[:=]\s*"?\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b', txt)
    c = collections.Counter()
    for h in cols:
        h = h.lower()
        if len(h) == 4: h = '#' + ''.join(ch * 2 for ch in h[1:])
        r, g, b = int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16)
        mx, mn = max(r, g, b), min(r, g, b)
        if (mx > 235 and mn > 235) or mx < 30 or mx - mn < 25: continue
        c[h.upper()] += 1
    return c.most_common(1)[0][0] if c else None

def inspect(u):
    try:
        r = requests.get(u, headers=UA, timeout=25, verify=False)
        if r.status_code >= 400: return dict(url=u, status=r.status_code)
        b = r.content; ct = r.headers.get('content-type', '')
        head = b[:300].lstrip()
        if b'<svg' in b[:2000] or 'svg' in ct:
            t = b.decode('utf8', 'replace')
            raster_only = ('<image' in t) and not re.search(r'<path|<polygon|<rect|<circle|<ellipse', t)
            bg_rect = bool(re.search(r'<rect[^>]*width="100%"[^>]*fill="#(?:fff|ffffff)"', t, re.I))
            return dict(url=u, status=r.status_code, format='svg', bytes=len(b), transparent=(not bg_rect and not raster_only), raster_embedded=('<image' in t), raster_only=raster_only, color=svg_color(t))
        im = Image.open(io.BytesIO(b)); fmt = (im.format or '').lower()
        info = dict(url=u, status=r.status_code, format=fmt, bytes=len(b), size=im.size, mode=im.mode)
        trans = False
        if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info) or 'transparency' in im.info:
            a = im.convert('RGBA').getchannel('A')
            lo, hi = a.getextrema(); trans = lo < 255
            # corners transparent?
            w, h = im.size
            info['corner_alpha'] = [a.getpixel((0, 0)), a.getpixel((w - 1, 0)), a.getpixel((0, h - 1)), a.getpixel((w - 1, h - 1))]
        info['transparent'] = trans
        info['color'] = dominant(im)
        return info
    except Exception as e:
        return dict(url=u, error=str(e)[:120])

def commons(name):
    try:
        r = requests.get('https://commons.wikimedia.org/w/api.php', params=dict(action='query', list='search', srsearch=f'{name} logo', srnamespace=6, format='json', srlimit=5), headers={"User-Agent": "etbanks-seed/0.1 (research script)"}, timeout=20)
        return [h['title'] for h in r.json()['query']['search']]
    except Exception as e:
        return ['ERR ' + str(e)[:80]]

def run(b):
    bid, name, home = b
    v = crawl[bid]
    cands = sorted(set(v.get('logo_cands', [])), key=score, reverse=True)[:6]
    res = [inspect(u) for u in cands if not u.startswith('data:')]
    return bid, dict(cands=res, inline_svg=v.get('inline_svg_logo'), commons=commons(name))

out = {}
with cf.ThreadPoolExecutor(10) as ex:
    for bid, r in ex.map(run, BANKS):
        out[bid] = r
json.dump(out, open(HERE + r'\logos.json', 'w'), indent=1)
for bid, r in out.items():
    print('==', bid, 'inline_svg' if r['inline_svg'] else '', '| commons:', r['commons'][:3])
    for c in r['cands']:
        print('   ', c.get('format'), c.get('transparent'), c.get('color'), c.get('size'), c.get('mode'), c.get('raster_only'), c.get('status') or c.get('error'), c['url'][:140])
