import sys, json, re, time, collections, concurrent.futures as cf, requests, urllib3
from urllib.parse import urlparse, quote, unquote
urllib3.disable_warnings()
HERE = str(__import__('pathlib').Path(__file__).resolve().parent)
sys.path.insert(0, HERE)
from extra import EXTRA
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}

def fy_of(text):
    t = unquote(text)
    t = re.sub(r'/(?:wp-content/uploads|storage)/20\d\d/\d\d/', '/', t)
    t = re.sub(r'/(?:storage)/20\d\d/', '/', t)
    t = re.sub(r'/file/\d{9,}_', '/', t)
    m = re.search(r'(20[12]\d)\s*[-_/&–— ]+\s*(?:20)?([12]\d)(?!\d)', t)
    if m and int(m.group(2)) == (int(m.group(1)) + 1) % 100:
        y = int(m.group(1)); return f"{y}/{(y+1)%100:02d}", "explicit"
    m = re.search(r'(?<!\d)(20[12]\d)([12]\d)(?!\d)', t)
    if m and int(m.group(2)) == (int(m.group(1)) + 1) % 100:
        y = int(m.group(1)); return f"{y}/{(y+1)%100:02d}", "explicit"
    m = re.search(r'(?:june|jun)[-_ ,]*30[-_ ,]*(20[12]\d)|30[-_ ]*(?:june|jun)[-_ ,]*(20[12]\d)', t, re.I)
    if m:
        y = int(m.group(1) or m.group(2)); return f"{y-1}/{y%100:02d}", "explicit(june30)"
    m = re.search(r'(?<![\d])([12]\d)[-_]([12]\d)(?![\d])', t)
    if m and int(m.group(2)) == int(m.group(1)) + 1 and 18 <= int(m.group(1)) <= 26:
        y = 2000 + int(m.group(1)); return f"{y}/{(y+1)%100:02d}", "explicit(short)"
    m = re.search(r'(?<!\d)(20[12]\d)(?!\d)', t)
    if m:
        y = int(m.group(1)); return f"{y-1}/{y%100:02d}", "inferred(single year = FY ending June of that year)"
    return None, None

def kind_of(text):
    t = unquote(text).lower()
    if re.search(r'interim|six.?month|dec(ember)?[-_ ]?3?1?[-_ ]?20|intriem', t): return "interim"
    if re.search(r'newsletter|magazine|prospectus|allotment|announcement|bulletin|accompanying|nomination|memorandum|moa|aoa', t): return "skip"
    if re.search(r'audit|financial.?statement|financail|financial.?report|financial_report|statment', t): return "audited_financial_statements"
    if re.search(r'annual|anual|annule|reporte?|\bar\b|agm', t): return "annual_report"
    return "other"

def lang_of(text):
    t = unquote(text)
    if re.search(r'amh|amharic|[\u1200-\u137F]', t, re.I): return "am"
    return "en"

def norm(u):
    p = urlparse(u)
    return p._replace(path=quote(unquote(p.path), safe="/%-._~&()+,'"), scheme='https' if p.scheme == 'http' and 'anbesabank' in p.netloc else p.scheme).geturl()

crawl = json.load(open(HERE + r'\crawl.json'))
cands = []
for bid, v in crawl.items():
    for u, m in v['pdfs'].items():
        txt = u + ' ' + (m.get('text') or '')
        cands.append(dict(bank=bid, url=norm(u), label=m.get('text') or '', src=m.get('src'), txt=txt))
for bid, u, label, src in EXTRA:
    cands.append(dict(bank=bid, url=u, label=label, src=src, txt=label + ' ' + u, extra=True))
keep = []
seen = set()
for c in cands:
    fy, how = fy_of(c['txt']) if not c.get('extra') else fy_of(c['label'])
    if c.get('extra') and not fy: fy, how = fy_of(c['txt'])
    k = kind_of(c['txt'])
    if k in ("skip",): continue
    if not re.search(r'annual|anual|annule|report|financ|audit|statement|statment|\bar\b', unquote(c['txt']), re.I): continue
    if not fy or fy < "2020/21": continue
    key = (c['bank'], c['url'])
    if key in seen: continue
    seen.add(key)
    c.update(fiscal_year=fy, fy_basis=how, kind=k, lang=lang_of(c['txt']))
    keep.append(c)
print(len(keep), "candidates", file=sys.stderr)

def check(u):
    try:
        r = requests.get(u, headers={**UA, "Range": "bytes=0-1023"}, timeout=40, verify=False, stream=True, allow_redirects=True)
        head = r.raw.read(1024, decode_content=True) if r.status_code < 400 else b''
        r.close()
        size = None
        cr = r.headers.get('content-range')
        if cr and '/' in cr and cr.split('/')[-1].isdigit(): size = int(cr.split('/')[-1])
        elif r.status_code == 200 and r.headers.get('content-length', '').isdigit(): size = int(r.headers['content-length'])
        return dict(status=r.status_code, ctype=r.headers.get('content-type'), pdf=head[:5] == b'%PDF-' or b'%PDF-' in head[:1024], bytes=size, final=r.url)
    except Exception as e:
        return dict(status='ERR', error=str(e)[:150], pdf=False)

byhost = collections.defaultdict(list)
for c in keep: byhost[urlparse(c['url']).netloc].append(c)
def run(host):
    for c in byhost[host]:
        c['check'] = check(c['url']); time.sleep(0.4)
with cf.ThreadPoolExecutor(16) as ex: list(ex.map(run, list(byhost)))
json.dump(keep, open(HERE + r'\verified.json', 'w'), indent=1, ensure_ascii=False)
for c in sorted(keep, key=lambda c: (c['bank'], c['fiscal_year'], c['kind'])):
    ch = c['check']
    print(c['bank'], c['fiscal_year'], c['kind'][:5], c['lang'], ch.get('status'), 'PDF' if ch['pdf'] else '---', ch.get('bytes'), c['url'][:150])
