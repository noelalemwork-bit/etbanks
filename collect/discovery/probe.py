import sys, json, concurrent.futures as cf, requests, urllib3
urllib3.disable_warnings()
sys.path.insert(0, '.')
from banks import BANKS
UA={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}
def probe(b):
    id_,name,doms=b; out=[]
    for d in doms:
        for u in (f"https://{d}/", f"https://www.{d}/", f"http://{d}/"):
            try:
                r=requests.get(u,headers=UA,timeout=20,verify=False,allow_redirects=True)
                out.append((u,r.status_code,r.url,len(r.content),r.headers.get('server'),'cf-mitigated' in r.headers or 'Just a moment' in r.text[:3000]))
                if r.status_code<400: return id_,out
            except Exception as e:
                out.append((u,'ERR',type(e).__name__+':'+str(e)[:80]))
    return id_,out
with cf.ThreadPoolExecutor(16) as ex:
    for id_,out in ex.map(probe,BANKS):
        print(id_); [print('   ',o) for o in out]
