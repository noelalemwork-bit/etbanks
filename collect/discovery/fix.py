import json, sys, time, requests, urllib3
urllib3.disable_warnings()
P = str(__import__('pathlib').Path(__file__).resolve().parent.parent / 'seeds.json')
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36", "Range": "bytes=0-1023"}
d = json.load(open(P, encoding='utf8'))
for b in d['banks']:
    for r in b['reports']:
        if r['verified'] or 'acrobat' in r['url']: continue
        for attempt in range(3):
            try:
                x = requests.get(r['url'], headers=UA, timeout=60, verify=False, stream=True)
                head = x.raw.read(1024); x.close()
                cr = x.headers.get('content-range', '')
                if b'%PDF-' in head:
                    r.update(verified=True, http_status=x.status_code, range_supported=x.status_code == 206, bytes=int(cr.split('/')[-1]) if '/' in cr else None)
                    r.pop('verify_error', None); break
            except Exception as e:
                print('retry', r['url'], e); time.sleep(3)
        print(b['id'], r['fiscal_year'], r['verified'], r.get('bytes'))
    if b['id'] == 'zemen':
        b['notes'] += " brand_color left null: the SVG logo has only black and #F5F5F5 fills."
    if b['id'] == 'gadaa':
        b['notes'] += " The favicon.png chosen as the logo is opaque (no alpha)."
json.dump(d, open(P, 'w', encoding='utf8'), indent=2, ensure_ascii=False)
