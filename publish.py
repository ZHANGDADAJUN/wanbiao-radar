"""Rebuild a read-only public site. No desktop database, local account or cloud secrets are used."""
from __future__ import annotations
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import sys
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

BASE=Path(__file__).resolve().parent
sys.path.insert(0,str(BASE))
import feeds as f

HOME='https://zhangdadajun.github.io/wanbiao-radar/'
SITE_ID='wanbiao-anhui-v2'
RANK={'aq':3,'ah':2,'cn':1}
OFFICIAL={'aq':f.AQ,'ah':f.AH,'cn':f.CN}
DETAIL_KEYS='code buyer duration scope qualification method joint price_type date_warning revised_deadline time_change deadline attachments _shape _body _files'.split()
INDEX_KEYS='title city district kind trade section published state'.split()
ROW_KEYS=set(INDEX_KEYS+DETAIL_KEYS+'id source checked links amount change_id change_reason changed next_check'.split())
SENSITIVE=re.compile(r'(?<![0-9])1[3-9]\d{9}(?![0-9])|[\w.]+@[\w.]+|联系电话|联系人|身份证')
def compact_json(x):return json.dumps(x,ensure_ascii=False,separators=(',',':'))
def clean_details(info):
    row={k:info[k] for k in DETAIL_KEYS if info.get(k)}
    if info.get("amount_fen"): row["amount"]=info["amount_fen"]
    for k in ('method','duration','qualification','scope','buyer','joint','attachments'):
        if k in row and SENSITIVE.search(str(row[k])):row.pop(k)
    return row

def validate(state):
    if not (isinstance(state,dict) and state.get('schema')==2 and state.get('namespace')==SITE_ID):
        raise ValueError('Unexpected data format')
    ids=set()
    urls=set()
    if not state.get('rows'):raise ValueError('Refusing to publish an empty catalogue')
    for r in state['rows']:
        if (set(r)-ROW_KEYS or not isinstance(r.get('id'),int) or not 0<r['id']<10**12 or r['id'] in ids or
            not r.get('links') or r['kind'] not in f.KINDS or not r.get('title') or not f.valid_day(r['published'])):
            raise ValueError('Invalid record')
        ids.add(r['id'])
        if r['source']!=r['links'][0]['source']:raise ValueError('Source mismatch')
        for a in r['links']:
            if set(a)!={'source','uid','url'} or a['source'] not in OFFICIAL:raise ValueError('Unknown source')
            key=(a['source'],a['uid'])
            if key in urls:raise ValueError('Duplicate link')
            urls.add(key)
            uri=urllib.parse.urlsplit(a['url'])
            if uri.scheme!='https' or 'https://'+uri.netloc!=OFFICIAL[a['source']] or uri.fragment:
                raise ValueError('Unexpected destination')
    return state

def previous():
    req=urllib.request.Request(HOME+'feed.json?last='+str(int(time.time()//60)),headers={'User-Agent':'WanBiao-Refresh/2.0', 'Accept':'application/json'})
    with urllib.request.build_opener(f.NoRedirect).open(req,timeout=20) as res:
        data=res.read(36*1024*1024+1)
        if len(data)>36*1024*1024:raise ValueError('Feed too large')
    return validate(json.loads(data))

def age(days):return (f.now().date()-dt.timedelta(days=days-1)).isoformat()
def issue(msg):
    if any(x in msg for x in ("限制访问","限流","人工验证")):return "受限"
    if "上限" in msg:return "页数"
    if "超时" in msg:return "超时"
    if "未识别" in msg or "无法识别" in msg:return "格式"
    return "连接"
def collect(src,known):
    try:
        # Cover earlier pages once per catalogue, then resume low-volume updates.
        rows,note=f.scan(src,known,pages=12 if src=='cn' and not known else 4)
        if not rows:return [],'error',"空列表"
        return rows,'partial' if note else 'ok',issue(note) if note else ""
    except f.SourceError as err:
        print(src,'unavailable',str(err)[:140],flush=True)
        return [],'error',issue(str(err))
    except Exception as err:
        print(src,'unavailable',type(err).__name__,flush=True)
    return [],'error','连接'

class Catalog:
    def __init__(self,state):
        self.state=validate(state)
        self.ids={(a['source'],a['uid']):r for r in state['rows'] for a in r['links']}
        self.nextid=max(state.get('high_id',0),max(r['id'] for r in state['rows']))
        self.names=defaultdict(list)
        for r in state['rows']:self.names[self.group(r)].append(r)
    @staticmethod
    def group(r):return (r['kind'],r['published'],f.compact(r['title']).lower())
    def find(self,x):
        src=x['source']
        target=self.ids.get((src,x['uid']))
        if target:return target
        if src in ('aq','ah'):
            other=self.ids.get(('ah' if src=='aq' else 'aq',x['uid']))
            if other and x['kind']==other['kind']:return other
        if len(x['title'])<10 or (x['kind']!='tender' and x['city'] not in f.CITIES):return
        options=[r for r in self.names[self.group(x)] if not any(l['source']==src for l in r['links'])
                 and (x['city']==r['city'] or x['kind']=='tender' and
                 ((src=='cn' and x['city']=='安徽省') or (r['source']=='cn' and r['city']=='安徽省')))]
        if len(options)==1:return options[0]
    def ingest(self,items):
        added=0
        for x in sorted(items,key=lambda i:i['published']):
            src=x['source']
            key=(src,x['uid'])
            row=self.find(x)
            if not row:
                if x['published']<age(90) and x.get('state')!='live':continue
                self.nextid+=1
                row=dict(id=self.nextid,source=src,links=[])
                self.state['rows'].append(row)
                added+=1
            elif RANK[src]>=RANK[row['source']]:
                self.names[self.group(row)].remove(row)
            if RANK[src]>=RANK[row['source']]:
                if src!=row['source'] or row.get('title')!=x['title']:row.pop('checked',None)
                for k in INDEX_KEYS:
                    if k in ('district','state') and not x.get(k) and row.get(k):continue
                    if k=='city' and x['city']=='安徽省' and row.get('city') in f.CITIES:continue
                    if x.get(k):row[k]=x[k]
                    else:row.pop(k,None)
                row['source']=src
                self.names[self.group(row)].append(row)
            if key not in self.ids:
                row['links'].append({k:x[k] for k in ('source','uid','url')})
                row['links'].sort(key=lambda link:-RANK[link['source']])
                self.ids[key]=row
        return added
    def review(self,src,deadline):
        old=(f.now()-dt.timedelta(hours=12)).strftime('%Y-%m-%d %H:%M:%S')
        def relevant(r):
            if r['source']==src:return True
            return (src=='cn' and self.state['reports'].get(r['source'],{}).get('state')=='error'
                and not r.get('_shape') and any(a['source']=='cn' for a in r['links']))
        pending=[r for r in self.state['rows'] if relevant(r) and r['published']>=age(40)
                 and r.get('next_check','')<=f.stamp()
                 and r.get('state')!='ended' and r.get('deadline','9999')>=f.stamp()[:16]
                 and (not r.get('checked') or r['kind']=='tender' and r['checked']<old)]
        pending.sort(key=lambda r:(bool(r.get('checked')),r['city']!='安庆市',r['kind']!='tender',
                                    r.get('checked',''),-int(r['published'].replace('-',''))))
        done=0
        failures=0
        for r in pending[:8 if src=="cn" else 10]:
            if time.monotonic()>deadline:break
            link=next(a for a in r['links'] if a['source']==src)
            try:
                raw=f.get_detail(src,link['url'],link['uid'])
                extra=clean_details(f.parse_detail(raw,r['kind'],r['published'],src))
                if not extra.get('_shape'):raise f.SourceError('正文未识别')
                if r.get('_shape')==extra['_shape']:
                    diff=[label for key,label in [('_body','公告正文'),('_files','附件清单')] if r.get(key)!=extra.get(key)]
                    if diff:
                        r['changed']=f.stamp()
                        r['change_id']=str(r['id'])+'-'+str(int(time.time()))
                        r['change_reason']='和'.join(diff)+'有变化，请到官网核对'
                for k in [*DETAIL_KEYS,'amount']:r.pop(k,None)
                r.pop('next_check',None)
                r.update(extra,checked=f.stamp())
                done+=1
            except Exception as e:
                failures+=1
                r['next_check']=(f.now()+dt.timedelta(hours=6)).strftime('%Y-%m-%d %H:%M:%S')
                print(src,"detail",type(e).__name__,issue(str(e)),flush=True)
                if any(x in str(e) for x in ['验证','限制','限流']):
                    self.state['reports'][src]['detail_retry']=(f.now()+dt.timedelta(hours=12)).strftime('%Y-%m-%d %H:%M:%S')
                    break
                if failures>=2 or '超时' in str(e):break
        return done,bool(failures)
    def refresh(self):
        deadline=time.monotonic()+210
        with ThreadPoolExecutor(max_workers=3) as pool:
            scans={}
            for src in RANK:
                report=self.state['reports'].get(src,{})
                if report.get('retry','')>f.stamp():
                    report.update(added=0,details=0,scanned=0)
                    continue
                known={k[1] for k in self.ids if k[0]==src}
                if src=='cn' and not self.state.get("national_baseline"):
                    known=set()
                scans[src]=pool.submit(collect,src,known)
            for src,task in scans.items():
                batch,status,reason=task.result()
                added=self.ingest(batch)
                if src=='cn' and batch and (status=='ok' or reason=='页数'):
                    self.state['national_baseline']=True
                prior=self.state['reports'].get(src,{})
                report=dict(last=f.stamp() if batch else prior.get('last'),state=status,scanned=len(batch),added=added,details=0)
                if reason:report['reason']=reason
                if reason=="受限":report['retry']=(f.now()+dt.timedelta(hours=12)).strftime('%Y-%m-%d %H:%M:%S')
                if prior.get("detail_retry","")>f.stamp():report["detail_retry"]=prior["detail_retry"]
                self.state['reports'][src]=report
            reviews={a:pool.submit(self.review,a,deadline) for a,d in self.state['reports'].items() if d['state']!='error'
                and d.get('reason','') in ('','页数') and d.get('detail_retry','')<=f.stamp() and d.get('retry','')<=f.stamp()}
            for src,task in reviews.items():
                done,failed=task.result()
                report=self.state['reports'][src]
                report['details']=done
                if failed:report['detail_note']='部分原文未读到'
        checked=f.stamp()
        self.state.update(checked=checked,high_id=self.nextid,at=max(v['last'] or '' for v in self.state['reports'].values()))
        rows=[r for r in self.state['rows'] if r['published']>=age(90) or r.get('deadline','')>=checked[:16]]
        if rows:self.state['rows']=sorted(rows,key=lambda r:(r['published'],r['id']),reverse=True)
        print('Read-only output',len(self.state['rows']),compact_json(self.state['reports']),flush=True)
        return validate(self.state)

def publish(state,dest):
    validate(state)
    dest.mkdir(exist_ok=True,parents=True)
    state.update(cities=f.CITIES,districts=list(f.DISTRICTS.values()),trades=f.TRADES,kinds=f.KINDS,
        sources={k:v['short'] for k,v in f.SOURCES.items()})
    state.pop("revision",None)
    content=compact_json(state)
    version=hashlib.sha256(content.encode()).hexdigest()[:16]
    state['revision']=version
    content=compact_json(state)
    (dest/'feed.json').write_text(content,'utf8')
    (dest/'version.json').write_text(compact_json({'revision':version, 'checked':state['checked']}),'utf8')
    for name in ['brand.svg','bridge.svg','icons.svg','NOTICE.txt','app.js','app.css','sw.js']:
        shutil.copyfile(BASE/name,dest/name)
    # Embed an immediately usable snapshot. Escape markup even inside JSON data blocks.
    html=(BASE/'template.html').read_text('utf8')
    bootstrap=content.replace('&',r'\u0026').replace('<',r'\u003c').replace('>',r'\u003e')
    if len(bootstrap.encode())>1350000:
        mini={**state,'rows':state['rows'][:160],'incomplete':True}
        bootstrap=compact_json(mini).replace('&',r'\u0026').replace('<',r'\u003c').replace('>',r'\u003e')
    page=html.replace('<!--SNAPSHOT-->',bootstrap)
    (dest/'index.html').write_text(page,'utf8')
    (dest/'robots.txt').write_text('User-agent: *\nDisallow: /\n','utf8')
    print('Site built',version,len(content.encode()),'bytes')
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('--output',type=Path,default=BASE/'public')
    p.add_argument('--refresh',action='store_true')
    p.add_argument('--previous',action='store_true')
    p.add_argument('--require-previous',action='store_true')
    args=p.parse_args()
    state=validate(json.loads((BASE/'seed.json').read_text('utf8')))
    if args.previous or args.require_previous:
        for attempt in range(3):
            try:
                old=previous()
                if old['checked']>=state['checked']:state=old
                break
            except Exception as exc:
                print('Previous snapshot unavailable',type(exc).__name__,flush=True)
                if attempt==2 and args.require_previous:raise
                if attempt!=2:time.sleep(3)
    if args.refresh:state=Catalog(state).refresh()
    publish(state,args.output)
