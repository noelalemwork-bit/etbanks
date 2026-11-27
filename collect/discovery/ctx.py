import sys,re,requests,urllib3
urllib3.disable_warnings()
from bs4 import BeautifulSoup
UA={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}
pat=re.compile(sys.argv[1],re.I)
for u in sys.argv[2:]:
    print('===',u)
    s=BeautifulSoup(requests.get(u,headers=UA,verify=False,timeout=30).text,'html.parser')
    for a in s.find_all('a',href=True):
        if pat.search(a['href']):
            # context: walk up until text has a year
            ctx=''; p=a
            for _ in range(6):
                p=p.parent
                if p is None: break
                t=p.get_text(' ',strip=True)
                if re.search(r'20\d\d|19\d\d',t): ctx=t[:160]; break
            print('  ',a['href'],'| a:',a.get_text(' ',strip=True)[:60],'| ctx:',ctx)
