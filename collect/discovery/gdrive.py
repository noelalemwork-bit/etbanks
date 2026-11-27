import sys,re,requests,html,time
UA={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"}
def check(fid):
    t=requests.get(f"https://drive.google.com/file/d/{fid}/view",headers=UA,timeout=30)
    m=re.search(r'<title>(.*?)</title>',t.text,re.S); title=html.unescape(m.group(1)) if m else None
    dl=f"https://drive.usercontent.google.com/download?id={fid}&export=download&confirm=t"
    r=requests.get(dl,headers={**UA,"Range":"bytes=0-1023"},timeout=30,stream=True)
    head=r.raw.read(1024); 
    size=None
    cr=r.headers.get('content-range'); 
    if cr and '/' in cr: size=cr.split('/')[-1]
    return dict(id=fid,title=title,view_status=t.status_code,dl=dl,status=r.status_code,ctype=r.headers.get('content-type'),pdf=head[:5]==b'%PDF-',size=size)
if __name__=='__main__':
    for fid in sys.argv[1:]:
        print(check(fid)); time.sleep(0.5)
