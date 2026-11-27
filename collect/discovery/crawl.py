import sys, json, re, time, threading, concurrent.futures as cf, requests, urllib3, html as H
from urllib.parse import urljoin, urlparse
urllib3.disable_warnings()
from bs4 import BeautifulSoup
sys.path.insert(0, str(__import__('pathlib').Path(__file__).resolve().parent))
from banks import BANKS
UA={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}
KW=re.compile(r'annual|report|financ|investor|publication|download|shareholder|audit|statement|resource|document',re.I)
def get(s,u,**kw):
    time.sleep(0.4)
    return s.get(u,headers=UA,timeout=25,verify=False,**kw)
def crawl(b):
    id_,name,home=b
    s=requests.Session(); res={"id":id_,"home":home,"pages":{},"pdfs":{},"errors":[],"logo_cands":[],"wp_media":[]}
    try:
        r=get(s,home); res["home_final"]=r.url; res["home_status"]=r.status_code
        hs=r.text
    except Exception as e:
        res["errors"].append(f"home {e}"[:200]); return res
    host=urlparse(r.url).netloc.replace('www.','')
    soup=BeautifulSoup(hs,'html.parser')
    # logos
    for im in soup.find_all(['img','link','meta']):
        attrs=' '.join(str(v) for v in im.attrs.values())
        src=im.get('src') or im.get('data-src') or im.get('href') or im.get('content')
        if src and re.search(r'logo',attrs,re.I) and not src.startswith('data:'):
            res["logo_cands"].append(urljoin(r.url,src))
        if im.name=='meta' and im.get('property')=='og:image': res["logo_cands"].append(urljoin(r.url,im.get('content','')))
    res["inline_svg_logo"]=bool(soup.select('header svg, .logo svg, a.navbar-brand svg'))
    def links(soup,base):
        for a in soup.find_all('a',href=True):
            yield urljoin(base,a['href'].strip()), a.get_text(' ',strip=True)[:150]
    cand={}
    def add_pdf(u,t,src):
        if re.search(r'\.pdf($|\?)',u,re.I):
            res["pdfs"].setdefault(u,{"text":t,"src":src})
    for u,t in links(soup,r.url):
        add_pdf(u,t,'home')
        if host in urlparse(u).netloc and (KW.search(t) or KW.search(urlparse(u).path)) and not u.lower().endswith('.pdf'):
            cand.setdefault(u.split('#')[0],t)
    seen=set(); queue=list(cand.items())[:25]; depth2=[]
    for u,t in queue:
        if u in seen: continue
        seen.add(u)
        try:
            r2=get(s,u); res["pages"][u]={"text":t,"status":r2.status_code}
            if 'html' not in r2.headers.get('content-type',''): continue
            sp=BeautifulSoup(r2.text,'html.parser')
            n=0
            for v,tt in links(sp,r2.url):
                if re.search(r'\.pdf($|\?)',v,re.I): add_pdf(v,tt,u); n+=1
                elif host in urlparse(v).netloc and re.search(r'annual|financial|report|investor',tt+urlparse(v).path,re.I) and v.split('#')[0] not in seen and v.split('#')[0] not in cand:
                    depth2.append((v.split('#')[0],tt))
            res["pages"][u]["pdf_links"]=n
        except Exception as e: res["errors"].append(f"{u} {e}"[:200])
    for u,t in depth2[:20]:
        if u in seen: continue
        seen.add(u)
        try:
            r2=get(s,u); res["pages"][u]={"text":t,"status":r2.status_code,"depth":2}
            if 'html' not in r2.headers.get('content-type',''): continue
            sp=BeautifulSoup(r2.text,'html.parser'); n=0
            for v,tt in links(sp,r2.url):
                if re.search(r'\.pdf($|\?)',v,re.I): add_pdf(v,tt,u); n+=1
            res["pages"][u]["pdf_links"]=n
        except Exception as e: res["errors"].append(f"{u} {e}"[:200])
    # WP media
    base=f"{urlparse(r.url).scheme}://{urlparse(r.url).netloc}"
    for q in ("annual","financial","report","audited"):
        try:
            r3=get(s,f"{base}/wp-json/wp/v2/media?search={q}&per_page=100&mime_type=application/pdf")
            if r3.status_code==200 and r3.text.lstrip().startswith('['):
                for m in r3.json():
                    u=m.get('source_url'); 
                    if u: res["wp_media"].append(u); res["pdfs"].setdefault(u,{"text":H.unescape(m.get('title',{}).get('rendered','')),"src":"wp-json"})
            else:
                res.setdefault("wp_json_status",r3.status_code); break
        except Exception as e: res["errors"].append(f"wpjson {e}"[:200]); break
    return res
out={}
with cf.ThreadPoolExecutor(12) as ex:
    for res in ex.map(crawl,BANKS):
        out[res["id"]]=res
        print(res["id"],res.get("home_status"),len(res["pages"]),"pages",len(res["pdfs"]),"pdfs",len(res["wp_media"]),"wp",len(res["errors"]),"err",flush=True)
json.dump(out,open(str(__import__('pathlib').Path(__file__).resolve().parent / 'crawl.json'),'w'),indent=1)
