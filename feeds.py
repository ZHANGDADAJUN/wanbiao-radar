"""Public engineering notices, restricted to the three official portals."""
from __future__ import annotations
import datetime as dt
import gzip
import hashlib
import io
import json
import re
import ssl
import threading
import time
import unicodedata
import urllib.error
import urllib.parse as up
import urllib.request as ur
from decimal import Decimal, InvalidOperation
from lxml import etree as ET

TZ = dt.timezone(dt.timedelta(hours=8))
AQ = "https://aqggzy.anqing.gov.cn"
AH = "https://ggzy.ah.gov.cn"
CN = "https://www.ggzy.gov.cn"
SOURCES = {
    "aq": {"name": "安庆市公共资源交易服务网", "short": "安庆市平台",
           "url": AQ + "/jyxx/003001/construction.html?categoryNum=003001002",
           "scope": "市本级和七县市 · 工程招标、答疑澄清、项目异常"},
    "ah": {"name": "安徽省公共资源交易监管网", "short": "安徽省平台",
           "url": AH + "/jsgc/list",
           "scope": "全省建筑、水利、交通、农业、其他工程招标"},
    "cn": {"name": "全国公共资源交易平台", "short": "全国平台",
           "url": CN + "/deal/dealList.html?HEADER_DEAL_TYPE=01",
           "scope": "安徽省工程建设招标、资格预审和文件澄清"}
}
CITIES = "安庆市 合肥市 芜湖市 蚌埠市 淮南市 马鞍山市 淮北市 铜陵市 黄山市 滁州市 阜阳市 宿州市 六安市 亳州市 池州市 宣城市".split()
DISTRICTS = {"340801": "市本级", "340822": "怀宁县", "340881": "桐城市", "340826": "宿松县",
             "340824": "潜山市", "340827": "望江县", "340825": "太湖县", "340828": "岳西县"}
PROVINCE_SECTIONS = {"1": "建筑工程", "2": "水利工程", "3": "交通工程", "5": "农业工程", "4": "其他工程"}
KINDS = {"tender": "招标公告", "change": "答疑澄清", "risk": "项目异常"}
TRADES = ["房建", "市政", "水利", "公路", "桥梁", "能源", "交通", "农业", "其他"]
NOTICE_PATHS = {"003001002": "tender", "003001005": "change", "003001014": "risk"}
GUID = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
MAX_PAGE = 5 * 1024 * 1024

def now():
    return dt.datetime.now(TZ)

def stamp():
    return now().strftime("%Y-%m-%d %H:%M:%S")

def compact(s):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", str(s or "")))

def text(node):
    return " ".join("".join(node.itertext()).split())

def title_text(s):
    return re.sub(r"[\s\u200b]+", " ", s or "").strip()[:500]

def parse_html(data):
    if isinstance(data, bytes):
        try:
            data = data.decode("utf-8-sig")
        except UnicodeError:
            data = data.decode("gb18030", errors="replace")
    node = ET.HTML(data.encode(), ET.HTMLParser(encoding="utf-8", no_network=True, recover=True, remove_comments=True))
    if node is None:
        raise SourceError("未读到网页内容")
    return node

class SourceError(Exception):
    pass

class NoRedirect(ur.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

LIMIT_LOCK = threading.Lock()
LAST = {}


def load(url, form=None, timeout=10, retry=True):
    """HTTPS only, fixed official hosts, no automatic redirects or credentials."""
    p = up.urlsplit(url)
    if p.scheme != "https" or "https://" + p.netloc not in (AQ, AH, CN):
        raise SourceError("采集地址不在官方站点范围内")
    data = up.urlencode(form).encode() if form else None
    req = ur.Request(url, data=data, headers={
        "User-Agent": "WanBiao/1.0 (public construction notice reader)",
        "Accept-Encoding": "gzip", "Accept": "application/json, text/html, */*"})
    with LIMIT_LOCK:
        start = max(time.monotonic(), LAST.get(p.netloc, 0) + 1.6)
        LAST[p.netloc] = start
    time.sleep(max(0, start-time.monotonic()))
    try:
        opener=ur.build_opener(NoRedirect)
        with opener.open(req, timeout=timeout) as r:
            raw = r.read(MAX_PAGE + 1)
            if r.headers.get("Content-Encoding", "").lower() == "gzip":
                raw = gzip.GzipFile(fileobj=io.BytesIO(raw)).read(MAX_PAGE + 1)
        if len(raw) > MAX_PAGE:
            raise SourceError("公告页面过大，请到官网查看")
        return raw
    except urllib.error.HTTPError as e:
        if e.code in (403, 429):
            raise SourceError(f"网站限制访问（HTTP {e.code}），已停止本轮请求") from None
        raise SourceError(f"官网响应异常（HTTP {e.code}）") from None
    except (TimeoutError, ConnectionError, OSError, EOFError, urllib.error.URLError) as e:
        reason=getattr(e,"reason",e)
        if isinstance(reason,ssl.SSLCertVerificationError):
            raise SourceError("官网安全证书未通过验证，本轮已停止。请检查系统时间或网络") from None
        transient=isinstance(reason,(TimeoutError,ConnectionError,ssl.SSLEOFError,EOFError))
        if retry and (url.startswith(CN+"/") or transient):
            time.sleep(2.5)
            return load(url,form,timeout,retry=False)
        error="连接官网超时" if isinstance(reason,TimeoutError) else "暂时无法连接官网"
        raise SourceError(error+"，保留已有公告，请检查网络或稍后重试") from None

def valid_day(value):
    try:
        return dt.date.fromisoformat(value[:10]).isoformat()
    except (ValueError, TypeError):
        return ""

def detect_city(s):
    return next((c for c in CITIES if c in s), "安徽省")

def kind_for(title):
    if re.search("终止|流标|暂停|中止|失败公告|废标|取消招标|项目异常", title):
        return "risk"
    if re.search("澄清|答疑|更正|补遗|异议的?回复|变更公告|延期公告|修改公告|补充公告", title):
        return "change"
    return "tender"

def trade_for(title, section=""):
    for label, pattern in (
        ("能源", "光伏|充电|变电|供配电|光储|储能|风电|发电|配电|能源"),
        ("桥梁", "大桥|桥梁|危桥"),
        ("水利", "水利|灌区|水库|堤防|水闸|防洪|河道|流域|泵站"),
        ("公路", r"公路|国道|省道|县道|农村道路|[GS]\d{2,}"),
        ("市政", "市政|道路|污水|管网|街道|排水|供水|广场|大道|绿化|人居环境"),
        ("农业", "农田|农业|农垦|种植"),
        ("房建", "房建|厂房|住宅|小区|安置房|办公楼|教学楼|装修改造")):
        if re.search(pattern, title):
            return label
    return {"水利工程":"水利","交通工程":"交通","农业工程":"农业","建筑工程":"房建"}.get(section, "其他")

def new_item(source, key, url, title, published, city, district="", kind="tender",
             trade="", section="", state=""):
    return dict(source=source, uid=key.lower(), url=url, title=title_text(title), published=published,
                city=city, district=district, kind=kind, trade=trade or trade_for(title, section),
                section=section, state=state, facts={})

def parse_anqing(data):
    tree = parse_html(data)
    items = {}
    matched = set()
    for group in tree.xpath('//div[contains(concat(" ",normalize-space(@class)," ")," jggcxqnr ")]'):
        centers = group.xpath('.//a[contains(@href,"citycode=")]/@href')
        if not centers:
            continue
        code = up.parse_qs(up.urlsplit(centers[0]).query).get("citycode", [""])[0]
        district = DISTRICTS.get(code)
        if not district:
            continue
        for a in group.xpath('.//a[starts-with(@href,"/jyxx/003001/003001")]'):
            path = a.get("href").split("?", 1)[0]
            m = re.fullmatch(r"/jyxx/003001/(\d{9})/(\d{8})/("+GUID+r")\.html", path)
            if not m or m[1] not in NOTICE_PATHS:
                continue
            kind = NOTICE_PATHS[m[1]]
            visible = text(a)
            title = a.get("title") or visible
            title = re.sub(r"^【(?:正在公告|公告结束|项目终止|项目暂停|项目流标)】", "", title)
            title = re.sub(r"(?:【[^】]{1,8}】)+$", "", title).strip()
            pub = valid_day(m[2])
            if not title or not pub:
                continue
            labels = [text(e).strip("【】 ") for e in a.xpath(".//font")]
            trade = next((t for t in labels if t in TRADES), "")
            state = ("ended" if "【公告结束】" in visible else
                     "live" if "【正在公告】" in visible else "")
            if kind == "tender":
                matched.add(code)
            item = new_item("aq", m[3], AQ+path, title, pub, "安庆市", district, kind, trade,
                            "工程建设", state)
            items[item["uid"]] = item
    if not matched:
        raise SourceError("未识别到安庆市工程招标栏目，可能是网站改版或需验证")
    missing = [v for k, v in DISTRICTS.items() if k not in matched]
    return list(items.values()), missing

def province_list(section, page):
    return AH + "/jsgc/list?" + up.urlencode(dict(tenderProjectType=section, bulletinNature=1, currentPage=page))

def parse_province(data, section):
    tree = parse_html(data)
    items = []
    for li in tree.xpath('//li[contains(@class,"list-item")]'):
        anchors = li.xpath('.//a[starts-with(@href,"/jsgc/newDetail?")]')
        if not anchors:
            continue
        params = up.parse_qs(up.urlsplit(anchors[0].get("href")).query)
        guid = params.get("guid", [""])[0]
        actual = params.get("tenderProjectType", [""])[0]
        if not re.fullmatch(GUID, guid) or params.get("bulletinNature") != ["1"] or actual != str(section):
            continue
        href = AH + "/jsgc/newDetail?" + up.urlencode(dict(guid=guid, tenderProjectType=actual, bulletinNature=1))
        title = "".join(li.xpath('.//span[contains(@class,"title")]/@title')).strip()
        area = "".join(li.xpath('.//span[contains(@class,"area")]/text()')).strip("【】 \r\n")
        day = valid_day("".join(li.xpath('.//span[contains(@class,"date")]/text()')).strip())
        if not day or not title:
            continue
        city = detect_city(area)
        parts = area.split("-")
        district = parts[1].strip() if len(parts)>2 and parts[1] not in ("市辖区","省直") else ""
        items.append(new_item("ah", guid, href, title, day, city, district, kind_for(title),
                              section=PROVINCE_SECTIONS[actual]))
    if not items:
        raise SourceError("未识别到"+PROVINCE_SECTIONS[str(section)]+"列表，请检查官网栏目")
    return items

def national_params(page, keyword="", stage="0101"):
    params = dict(DEAL_CLASSIFY="01", DEAL_STAGE=stage, DEAL_PROVINCE="340000",
                  SOURCE_TYPE="1", DEAL_TIME="03", PAGENUMBER=str(page))
    if keyword:
        params["FINDTXT"] = keyword
    return params

def parse_national(raw,stage="0101"):
    if stage not in ("0101","0105"):
        raise SourceError("栏目不在工程采集范围内")
    try:
        resp = json.loads(raw)
        code = int(resp["code"])
        if code != 200:
            messages = {829:"全国平台要求人工验证，已停止访问", 800:"全国平台限流，已停止本轮请求",
                        804:"官网要求缩小查询条件", 801:"官网未接受本次查询"}
            raise SourceError(messages.get(code, "全国平台当前不可用"))
        data = resp["data"]
        records, pages = data["records"], int(data.get("pages",1))
        if not isinstance(records, list):
            raise ValueError
    except (TypeError, ValueError, KeyError, AttributeError):
        raise SourceError("全国平台未返回可识别的公告列表") from None
    items = []
    for entry in records:
        if entry.get("province") != "340000" or entry.get("informationType") != stage:
            continue
        title = title_text(entry.get("title"))
        day = valid_day(entry.get("publishTime") or "")
        path = entry.get("url") or ""
        path = path.removeprefix(CN)
        if not re.fullmatch(r"/information/deal/html/a/340000/"+stage+r"/\d{8}/[\w-]+\.html", path):
            continue
        if not title or not day:
            continue
        city = detect_city(entry.get("transactionSourcesPlatformText") or entry.get("cityText") or title)
        district=""
        if city=="安庆市":
            areas=[v for v in list(DISTRICTS.values())[1:] if v in title]
            if len(areas)==1:district=areas[0]
        kind=kind_for(title)
        if stage=="0105" and kind!="risk":kind="change"
        items.append(new_item("cn", path.rsplit("/",1)[1][:-5], CN+path, title, day, city,district,
                              kind=kind, section="招标/资审文件澄清" if stage=="0105" else "工程建设"))
    if records and not items:
        raise SourceError("全国平台的省份或栏目不符合筛选条件")
    return items, pages


def get_detail(source, url, uid):
    if source == "aq" and url.startswith(AQ+"/jyxx/003001/"):
        return load(url)
    if source == "ah" and re.fullmatch(GUID, uid):
        return load(AH+"/jsgc/newDetailSub",
                    dict(type="tender", bulletinNature="1", guid=uid, statusGuid=""))
    if source=="cn":
        path=up.urlsplit(url).path
        if (not re.fullmatch(r"/information/deal/html/a/340000/(0101|0105)/\d{8}/[a-zA-Z0-9_-]+\.html",path)
                or url!=CN+path or path.rsplit("/",1)[1][:-5].lower()!=uid):
            raise SourceError("公告地址和平台记录不一致")
        page=load(url,timeout=12,retry=False)
        bodypath=path.replace("/html/a/","/html/b/")
        switch=re.search(rb"""var\s+firstLastUrl\s*=\s*['"]([^'"]+)['"]""",page)
        if not switch or switch[1]!=bodypath.encode():
            raise SourceError("全国平台未给出当前公告原文")
        raw=load(CN+bodypath,timeout=12,retry=False)
        root=parse_html(raw)
        body=compact("".join(root.xpath('//body//text()[not(ancestor::script) and not(ancestor::style) and not(ancestor::noscript)]')))
        if (len(body)<90 or not re.search('招标|投标|澄清|文件编号|项目编号',body) or
                any(x in body for x in ['验证码','暂时无法访问','访问过于频繁','访问受限'])):
            raise SourceError("全国平台未返回完整公告正文")
        return raw
    raise SourceError("此来源请直接查阅公告原文")

def public_parts(root):
    """Record changes to public text and listed file names/IDs. Never request attachments."""
    blocks=root.xpath('//*[contains(concat(" ",normalize-space(@class)," ")," notice-content ") or contains(concat(" ",normalize-space(@class)," ")," article-text-box ")]')
    if not blocks:return {}
    body=compact("".join(blocks[0].xpath('.//text()[not(ancestor::script) and not(ancestor::style) and not(ancestor::noscript)]')))
    if len(body)<50:return {}
    def fingerprint(v):return hashlib.sha256(v.encode("utf8")).hexdigest()
    listing=[]
    for a in root.xpath('//a[contains(concat(" ",normalize-space(@class)," ")," enclosure-name ")]')[:80]:
        name=title_text(a.get("title") or text(a))[:220]
        if not name:continue
        m=re.search(r"attachGuid=("+GUID+")",a.get("onclick","")+" "+a.get("href",""),re.I)
        listing.append((name,m[1].lower() if m else ""))
    result={"_shape":"aq" if "notice-content" in blocks[0].get("class","") else "ah",
            "_body":fingerprint(body),"_files":fingerprint(json.dumps(sorted(listing),ensure_ascii=False))}
    if listing:result["attachments"]=[f[0] for f in listing]
    return result

def parse_detail(data, kind, published,source=None):
    root = parse_html(data)
    body = compact("".join(root.xpath('//body//text()[not(ancestor::script) and not(ancestor::style) and not(ancestor::noscript)]')))
    if len(body)<90 or "请输入验证码" in body:
        raise SourceError("原文未返回有效的工程公告")
    results=public_parts(root)
    if source=="cn":
        results={"_shape":"cn","_body":hashlib.sha256(body.encode("utf8")).hexdigest()}
    def pick(key, pattern, cap=120):
        m=re.search(pattern,body)
        if m:
            value=m[1].strip("：:、;,。.，")
            if len(value)>1:
                results[key] = value[:cap]+("…" if len(value)>cap else "")
    pick("code", r"(?:招标项目编号|项目编号|招标编号|项目标段编号):?([皖a-zA-Z0-9][a-zA-Z0-9_重-]{5,53}?)(?=2\.[2-5][\u4e00-\u9fff]|1\.招标条件|[^a-zA-Z0-9_重-]|$)")
    if kind != "tender":
        deadline=r"(?:投标文件递交的?截止时间|投标截止时间|递交投标文件的截止时间)"
        revision=r"(?:更改为|更正为|变更为|调整为|修改为|延长至|延期至|顺延至|推迟至)"
        results["time_change"]=bool(re.search(deadline+r".{0,75}(?:更改|更正|调整|变更|延期|修改|推迟|顺延|延迟|另行通知)",body))
        if kind=="change":
            exp=(r"(?:"+revision+r":?(?:本项目)?"+deadline+r"(?:\([^)]{1,25}\))?(?:[、,]开标时间)?(?:为|:)?|"
                 +deadline+r"(?:\([^)]{1,25}\))?(?:[、,]开标时间)?(?:现|统一)?"+revision+r":?)"
                 r"(?:北京时间)?(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})日?(\d{1,2})[时:点](\d{1,2})(?:分|:|[^\d]|$)")
            found=set()
            for match in re.finditer(exp,body):
                try:
                    day=dt.datetime(*map(int,match.groups()))
                    if 0 <= (day.date()-dt.date.fromisoformat(published)).days <= 550:
                        found.add(day.strftime("%Y-%m-%d %H:%M"))
                except ValueError:pass
            if len(found)==1:
                results["time_change"]=True
                results["revised_deadline"]=found.pop()
        return results
    pick("buyer", r"(?:招标人(?:名称)?|项目业主):([\u4e00-\u9fffA-Za-z0-9()、·&]{3,85}?)(?:;|。|1\.\d|单位地址|地址:|联系人:|联系方式:)")
    pick("duration",r"(?:计划工期|工期要求|计划服务期|设计周期):?([^\n;。]{1,58}?)(?:;|。|2\.\d|招标范围)")
    pick("scope",r"(?:建设规模|项目规模|工程规模|主要建设内容):([^;]{6,1200}?)(?:;|2\.\d合同|合同估算价|招标范围:)",180)
    pick("qualification",r"(?:投标人资质要求|投标人资格要求|投标人应具备的资质条件):([^\n]{6,700}?)(?:3\.2|3\.1\.2|项目经理资格要求|投标人业绩要求|。)",180)
    pick("method",r"(?:本招标项目评标办法采用|评标办法:)([^;。(,]{3,38})",38)
    joint = re.search(r"本次招标(不接受|接受|不允许|允许)联合体投标",body)
    if joint:
        results["joint"] = joint[1]+"联合体"
    for label in ("合同估算价","最高投标限价","招标控制价","最高限价","项目预算","预算金额","招标估算价"):
        amounts = set()
        for m in re.finditer(label + r"(?:为|是|:)?(?:人民币)?(?:约为|约|为|:)?(?:人民币)?([0-9][0-9,]{0,16}(?:\.\d{1,6})?)(亿元|万元|元)",body):
            try:
                num = Decimal(m[1].replace(",","")) * {"亿元":100000000, "万元":10000,"元":1}[m[2]]
                if Decimal("1")<num<Decimal("1000000000000"):
                    amounts.add(round(num*100))
            except InvalidOperation:
                pass
        if len(amounts)==1:
            results["amount_fen"] = amounts.pop()
            results["price_type"] = label
            break
        if len(amounts)>1:
            break
    # Only a date explicitly labelled submission deadline. Never infer it from opening time.
    times = set()
    exp = (r"(?:投标文件(?:递交|提交)(?:网址)?(?:的)?截止时间|递交投标文件的截止时间|投标截止时间|投标文件递交截止日期)"
           r"(?:\([^)]{1,25}\))?(?:为|:|是|至|定于){0,2}(?:北京时间)?"
           r"(20\d\d)[年./-](\d{1,2})[月./-](\d{1,2})日?(?:上午|下午)?(\d{1,2})[时:点](\d{1,2})(?:分|:|[^\d]|$)")
    for m in re.finditer(exp,body):
        try:
            parts=list(map(int,m.groups()))
            if "下午" in m[0] and parts[3]<12:
                parts[3]+=12
            day=dt.datetime(*parts)
            if 0 <= (day.date()-dt.date.fromisoformat(published)).days <= 550:
                times.add(day.strftime("%Y-%m-%d %H:%M"))
            else:
                results["date_warning"] = "原文中的截止时间 "+day.strftime("%Y-%m-%d %H:%M")+" 与发布日期不符，请查看澄清或联系招标人。"
        except ValueError:
            results["date_warning"] = "原文中的投标截止日期异常，请到官网核对。"
    if len(times)>1:
        results["date_warning"] = "原文出现多个投标截止时间，请按标段查阅原文。"
    if len(times)==1 and not results.get("date_warning"):
        results["deadline"] = times.pop()
    return results

def scan(source, known, pages=4, fetch=load, words=None):
    """Read latest sections. Stop after overlap. Surface a capped scan, never label it complete."""
    items, warnings = {}, []
    def save(batch):
        for x in batch:
            items[x["uid"]] = x
    if source=="aq":
        rows, missing=parse_anqing(fetch(AQ+"/"))
        save(rows)
        if missing:
            warnings.append("部分栏目未识别："+"、".join(missing))
    if source=="ah":
        for s,section in PROVINCE_SECTIONS.items():
            try:
                for p in range(1,pages+1):
                    batch=parse_province(fetch(province_list(s,p)),s)
                    save(batch)
                    if len(batch)<10 or all(i["uid"] in known for i in batch):
                        break
                    if not known and p>=2:
                        break
                    if p==pages and not any(i["uid"] in known for i in batch):
                        warnings.append(section+"达到翻页上限")
            except SourceError as e:
                warnings.append(section+" · "+str(e))
                if any(k in str(e) for k in ("限制","验证","无法连接","超时")):break
    if source=="cn":
        for stage in ("0101","0105"):
            label="招标公告" if stage=="0101" else "文件澄清"
            try:
                limit=pages
                for p in range(1,limit+1):
                    raw=fetch(CN+"/information/pubTradingInfo/getTradList",national_params(p,stage=stage))
                    batch, total=parse_national(raw,stage)
                    save(batch)
                    if p>=total or not batch or all(i["uid"] in known for i in batch):
                        break
                    if p==limit:
                        warnings.append(label+"达到翻页上限，可到官网补查")
            except SourceError as e:
                warnings.append(label+" · "+str(e))
                if any(k in str(e) for k in ("限制","验证","限流","无法连接","超时")):break
    if not items and warnings:
        raise SourceError("；".join(warnings)[:300])
    return list(items.values()), "；".join(dict.fromkeys(warnings))[:300]

