
"use strict";
const $=q=>document.querySelector(q),view=$("#view"),dock=$("#dock"),popup=$("#popup");
const h=x=>String(x??"").replace(/[&<>"']/g,s=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[s]));
const i=(name,cl="")=>`<svg aria-hidden="true" class="icon ${cl}"><use href="./icons.svg#${name}"></use></svg>`;
const button=(action,label,icon="",cls="",a="")=>`<button type="button" class="${cls}" data-action="${action}" ${a}>${icon?i(icon):""}${label}</button>`;
const toMoney=n=>(n/1e6).toLocaleString("zh-CN",{maximumFractionDigits:2,minimumFractionDigits:2});
const norm=s=>String(s||"").normalize("NFKC").toLowerCase().replace(/\s+/g,"");
const tokens=s=>[...new Set(String(s||"").trim().split(/[、,，;；\s]+/).filter(Boolean))].slice(0,25);
const listNames={hall:"商机",watch:"订阅",saved:"收藏",alerts:"消息"};
const navIcons={hall:"LayoutGrid",watch:"Radio",saved:"Star",alerts:"Bell"};
const plain=()=>({city:"",district:"",trade:"",days:"",sort:"aq",active:true,only:false,low:"",high:""});
let db=null,my=null,space="",tick=0,prevPage="",page="hall",q="",kind="tender",filters=plain(),display=12,activeDetail=0,serial=0;
let matching=[],messages=[],toastId,fetching=false,restoreTop=0,temporary=false,lastLoaded=0,requestVersion=0;
const defaultWatch=()=>({cities:"安庆市",district:"",words:"",omit:"",mode:"any",category:"",trade:"",active:true,enabled:true});
function tell(message){
  const el=$("#toast");el.textContent=message;el.hidden=false;clearTimeout(toastId);toastId=setTimeout(()=>{el.hidden=true;},2300);
}
function save(){
  try{localStorage.setItem(space,JSON.stringify(my));}
  catch{temporary=true;tell("当前环境不能保存，仅本次打开有效");}
}
function stored(){
  const out={favorites:[],savedRows:{},rule:defaultWatch(),read:[],seenWatch:false};
  try{
    const raw=JSON.parse(localStorage.getItem(space)||"null");
    if(raw&&Array.isArray(raw.favorites)&&Array.isArray(raw.read)&&raw.rule)return {...out,...raw,rule:{...defaultWatch(),...raw.rule}};
  }catch{temporary=true;}
  return out;
}
function now(){return new Date();}
function left(n){
  if(!n.deadline)return Infinity;
  return (Date.parse(n.deadline.replace(" ","T")+":00+08:00")-now().getTime())/3600000;
}
function end(n){return n.kind==="tender"&&(n.state==="ended"||left(n)<=0);}
function due(n){
  const hr=left(n);
  if(end(n))return "已截止";
  if(n.kind!=="tender")return "";
  if(n.changesDeadline||((n.warning||n.date_warning)&&!n.corrected))return "日期待核";
  if(hr<=1)return "不足 1 小时";
  if(hr<=24)return "剩 "+Math.ceil(hr)+" 小时";
  if(hr<=72)return "不足 "+Math.ceil(hr/24)+" 天";
  return "";
}
function within(n,days){return !days||n.published>=new Date(now().getTime()+28800000-(days-1)*86400000).toISOString().slice(0,10);}
function textOf(n){return norm([n.title,n.code,n.city,n.district,n.trade,n.buyer].filter(Boolean).join(" "));}
function hit(n,r=my.rule){
  if(!r.enabled||r.cities&&r.cities!==n.city||r.district&&r.district!==n.district||r.active&&end(n)||
    r.category&&n.kind!==r.category||r.trade&&n.trade!==r.trade)return false;
  const key=textOf(n),words=tokens(r.words);
  if(tokens(r.omit).some(t=>key.includes(norm(t))))return false;
  return !words.length||(r.mode==="all"?words.every(t=>key.includes(norm(t))):words.some(t=>key.includes(norm(t))));
}
function calc(){
  matching=db.rows.filter(x=>hit(x));
  const map=new Map(matching.filter(x=>within(x,7)).map(n=>[n.id,{r:n,id:"m"+n.id,label:"命中订阅"}]));
  for(const n of db.rows)if(my.favorites.includes(n.id)&&n.kind==="tender"&&left(n)<=72&&!end(n)){
    map.set(n.id,{r:n,id:"d"+n.id+"-"+n.deadline+"-"+(left(n)<=24?"1":"3"),label:"临近截标"});
  }
  const watched=new Map(db.rows.filter(n=>n.kind==="tender"&&n.code&&my.favorites.includes(n.id)).map(n=>[n.city+"|"+n.code,n.published]));
  for(const n of db.rows){
    const from=n.code&&watched.get(n.city+"|"+n.code);
    if(from&&n.kind!=="tender"&&n.published>=from&&within(n,7)){
      map.set(n.id,{r:n,id:"a"+n.id,label:"收藏项目有新动态"});
    }
    if(n.change_id&&(my.favorites.includes(n.id)||hit(n))&&within({published:n.changed},7)){
      map.set("v"+n.id,{r:n,id:"v"+n.change_id,label:"原文有变化",reason:n.change_reason,date:n.changed.slice(0,10)});
    }
  }
  messages=[...map.values()].sort((a,b)=>Number(b.label==="临近截标")-Number(a.label==="临近截标")||(b.date||b.r.published).localeCompare(a.date||a.r.published));
  my.read=my.read.filter(id=>messages.some(x=>x.id===id)).slice(-600);
  dockbar();
}
function unread(){return messages.filter(m=>!my.read.includes(m.id)).length;}
function dockbar(){
  dock.hidden=!!activeDetail;
  const cnt=unread();
  dock.innerHTML=Object.entries(listNames).map(([k,v])=>`<button data-page="${k}" type="button" ${page===k?'class="current" aria-current="page"':""}><span>${i(navIcons[k])}${k==="alerts"&&cnt?`<b>${cnt>99?"99+":cnt}</b>`:""}</span>${v}</button>`).join("");
}
async function get(url){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),12000);
  try{
    const r=await fetch(url,{cache:"no-store",signal:controller.signal,credentials:"omit"});
    if(!r.ok)throw new Error("无法读取公告");
    return await r.json();
  }finally{clearTimeout(timer);}
}
const official={
  aq:"https://aqggzy.anqing.gov.cn/",
  ah:"https://ggzy.ah.gov.cn/jsgc/list",
  cn:"https://www.ggzy.gov.cn/deal/dealList.html?HEADER_DEAL_TYPE=01&DEAL_PROVINCE=340000"
};
const labels={aq:"安庆市公共资源交易服务网",ah:"安徽省公共资源交易监管网",cn:"全国公共资源交易平台"};
const cnDate=()=>new Date(Date.now()+28800000).toISOString().slice(0,19).replace("T"," ");
const stampMs=value=>Date.parse((value||"").replace(" ","T")+"+08:00");
const isOld=value=>!value||!Number.isFinite(stampMs(value))||Date.now()-stampMs(value)>120*60000;
let index=new Map(), group=new Map(),offline=false,lastCheck=0;
function goodLink(link){
  try{return !!official[link.source]&&new URL(link.url).origin===new URL(official[link.source]).origin;}
  catch{return false;}
}
function setup(feed){
  if(feed.namespace!=="wanbiao-anhui-v2"||feed.schema!==2||!feed.rows?.length||!feed.reports)throw new Error("公告数据暂时不可用");
  const tmp=new Map(),related=new Map();
  for(const row of feed.rows){
    if(!Number.isSafeInteger(row.id)||row.id<=0||typeof row.title!=="string"||!/^\d{4}-\d{2}-\d{2}$/.test(row.published)||!row.links?.every(goodLink))throw new Error("数据格式有误");
    row.revision=row.revised_deadline;
    row.warning=row.date_warning;
    row.public_updates=row.changed?[{found:row.changed,reason:row.change_reason}]:[];
    if(row.code){
      const key=row.city+"|"+row.code;
      if(!related.has(key))related.set(key,[]);
      related.get(key).push(row);
    }
    tmp.set(row.id,row);
  }
  for(const r of tmp.values())if(r.code&&r.kind==="tender"){
    const events=related.get(r.city+"|"+r.code).filter(x=>x.kind!=="tender"&&x.published>=r.published);
    r.updates=events.length;
    r.changesDeadline=events.some(x=>x.time_change||x.revised_deadline);
  }
  feed.now=cnDate();feed.warning=Object.values(feed.reports).some(r=>r.state!=="ok"||isOld(r.last));
  db=feed;index=tmp;group=related;
  if(!my){space="wb.cloud.v2."+db.namespace;my=stored();}
  lastLoaded=Date.now();
  calc();
}
async function readDetail(id){
  const n=index.get(Number(id))||my.savedRows[id];
  if(!n)throw new Error("此公告已移出近期列表");
  const related=n.code?(group.get(n.city+"|"+n.code)||[]).filter(x=>x.id!==n.id).slice(0,35):[];
  return {...n,links:(n.links||[]).filter(goodLink),related};
}
function cacheState(){
  if(offline||!navigator.onLine)return "离线缓存";
  if(db.incomplete)return "正在补全";
  if(isOld(db.at))return "等待更新";
  if(db.warning)return "部分来源延迟";
  return "云端采集";
}
function quickStatus(){
  return '<button type="button" class="quickstatus" data-action="sources"><i class="'+(db.warning||offline||!navigator.onLine?"slow":"")+'"></i>'+cacheState()+' · '+h(db.at?.slice(5,16)||"查看来源")+i("ChevronRight")+'</button>';
}
function sourcePanel(){
  const lines=Object.keys(official).map(k=>{
    const row=db.reports[k]||{},flag=row.reason==="受限"?"访问受限":row.state==="error"?"连接异常":isOld(row.last)?"等待更新":row.state==="partial"?"部分更新":"正常";
    let status=row.state==="error"?"保留上次公告，点平台名称可直接查询。":("本轮读取 "+Number(row.scanned||0)+" 条，新增 "+Number(row.added||0)+" 条。");
    if(row.reason==="页数")status+="已到翻页上限。";
    if(row.detail_note||row.detail_retry)status+="部分原文暂未读到。";
    return '<div class="srcitem"><a href="'+h(official[k])+'" rel="noopener noreferrer">'+labels[k]+i("ExternalLink")+'</a><b class="'+(flag==="正常"?"good":"bad")+'">'+flag+'</b><p>最近成功　'+h(row.last?.slice(0,16)||"暂无记录")+'<br>'+h(status)+'</p></div>';
  }).join("");
  popup.innerHTML='<div class="mask"><div class="sheet sources" role="dialog" aria-labelledby="sourcesTitle"><div class="titlebar"><h2 id="sourcesTitle">公告更新与来源</h2>'+button("close","","X","minor",'aria-label="关闭"')+'</div><p>北京时间 · '+h(db.checked?.slice(0,16))+' 核查</p>'+lines+'<div class="sourcenote">云端约每 30 分钟检查一次，遇到访问限制时会暂停该来源，稍后重试。全国平台补充安徽工程招标、资审和文件澄清，可能遗漏地方公告。</div><p class="fine">非官方工具。各平台收录范围不同，投标前请核对官网最新文件。</p>'+button("close","我知道了","","primary")+'</div></div>';
  document.body.classList.add("freeze");
}
function disconnected(){
  view.innerHTML='<div class="center">'+i("Wifi")+'<h2>暂时无法读取公告</h2><p>请检查手机网络，稍后重试。也可以先查阅交易平台官网。</p>'+button("refresh","重新连接","RefreshCw","primary")+'<div class="links"><a href="'+official.aq+'">安庆市平台</a><a href="'+official.ah+'">安徽省平台</a></div></div>';
}
async function update(manual=false){
  if(fetching)return;
  fetching=true;
  const oldUnread=db?unread():0,before=db?.revision,wasOffline=offline;
  try{
    const version=await get("./version.json?t="+Math.floor(Date.now()/60000));
    if(!version.revision)throw new Error("无法读取版本");
    if(!db||version.revision!==db.revision||db.incomplete){
      const fresh=await get("./feed.json?v="+encodeURIComponent(version.revision));
      if(!db||fresh.checked>=db.checked){
        const pending=activeDetail&&!index.has(activeDetail);
        setup(fresh);
        if(pending&&index.has(activeDetail))detail(activeDetail,false);
      }
    }else calc();
    offline=false;lastCheck=Date.now();
    if(manual)tell(db.warning?"已读取站点公告，点更新时间查看来源":before===db?.revision?"已是站点最新公告":"已读取最新公告");
    else if(unread()>oldUnread)tell("有新的订阅或截标消息");
  }catch{
    offline=true;
    if(!db)disconnected();
    else if(manual)tell("网络暂不可用，保留上次公告");
  }finally{
    if(db){
      if(!activeDetail&&!popup.innerHTML&&page!=="watch"&&document.activeElement?.id!=="q"&&(!before||manual||before!==db.revision||unread()!==oldUnread)){
        const y=scrollY;paint();window.scrollTo(0,y);
      }else if($(".quickstatus"))$(".quickstatus").outerHTML=quickStatus();
      if(db.incomplete&&!offline)tell("正在读取完整公告，请稍后刷新");
    }
    fetching=false;
  }
}
function launchCloud(){
  try{
    const init=JSON.parse($("#snapshot").textContent);
    $("#snapshot").remove();
    setup(init);offline=!navigator.onLine;paint();
    if(/^#item-\d+$/.test(location.hash))detail(Number(location.hash.substring(6)),false);
  }catch{disconnected();}
  update();
  if("serviceWorker" in navigator&&location.protocol==="https:"){
    navigator.serviceWorker.register("./sw.js",{scope:"./"}).catch(()=>{});
  }
}

function opts(key,title,options,v,first=true){
  return `<select name="${key}" aria-label="${h(title)}">${first?`<option value="">${h(title)}</option>`:""}${(Array.isArray(options)?options.map(t=>[t,t]):Object.entries(options)).map(([k,name])=>`<option value="${h(k)}"${String(v)===String(k)?" selected":""}>${h(name)}</option>`).join("")}</select>`;
}
const field=(name,body)=>`<label class="field"><span>${name}</span>${body}</label>`;
const check=(name,on,label)=>`<label class="check"><input type="checkbox" name="${name}" ${on?"checked":""}>${label}</label>`;
const searchbar=()=>`<form id="find" role="search">${i("Search")}<input type="search" id="q" placeholder="搜工程、项目编号、招标人" aria-label="搜索公告" maxlength="100" value="${h(q)}"><button type="submit">搜索</button></form>`;
function paint(){
  if(!db)return;
  db.now=cnDate();activeDetail=0;serial++;dockbar();
  document.title=page==="hall"?"皖标雷达 · 安徽工程商机":listNames[page]+" · 皖标雷达";
  if(page==="hall"){
    const extra=!!(filters.district||filters.days||filters.low||filters.high||filters.only||!filters.active);
    view.innerHTML=`<section class="top">
      <div class="heroimg"></div><div class="mbrand"><img src="./brand.svg" alt="" width="25" height="25">皖标雷达
      ${button("refresh","刷新","RefreshCw","refill")}</div>
      <h1>安徽工程商机</h1>${quickStatus()}
      ${searchbar()}</section>
      <section class="control">
       <div class="navtabs">${Object.entries({...db.kinds,"":"全部"}).map(([k,v])=>`<button type="button" class="${kind===k?"on":""}" data-kind="${k}">${k==="risk"?"项目异常":h(v)}</button>`).join("")}</div>
       <div class="bar">${opts("city","全部地区",db.cities,filters.city)}${opts("trade","专业",db.trades,filters.trade)}${opts("sort","排序",{aq:"安庆优先",new:"最新发布",due:"临近截止",money:"金额优先"},filters.sort,false)}
       ${button("morefilters","筛选","SlidersHorizontal",extra?"active":"")}</div>
      </section>${isOld(db.at)||offline?button("sources",offline?"网络暂不可用，正在显示上次公告":"更新已延迟，投标前请核对官网","CircleAlert","cloudinfo"):""}<div id="rs"></div>`;
    renderList();
  }else if(page==="watch")watch();
  else if(page==="saved"){
    view.innerHTML=`${titlebar("我的收藏")}<div class="savedsearch">${searchbar()}</div><div id="rs"></div>`;
    renderList();
  }else alerts();
}
function titlebar(t,act=""){
  return `<div class="titlebar"><h1>${t}</h1>${act||button("refresh","刷新","RefreshCw","minor")}</div>`;
}
function empty(title,explain,btn="",ic="Inbox"){
  return `<div class="empty">${i(ic)}<h3>${title}</h3><p>${explain}</p>${btn}</div>`;
}
function list(){
  const words=tokens(q).map(norm),f=filters;
  let pool=db.rows;
  if(page==="saved"){
    const idx=new Map(db.rows.map(n=>[n.id,n]));
    pool=my.favorites.map(id=>idx.get(id)||my.savedRows[id]).filter(Boolean);
  }
  let items=pool.filter(n=>{
    if(words.length&&!words.every(w=>textOf(n).includes(w)))return false;
    if(page==="saved")return my.favorites.includes(n.id);
    if(kind&&n.kind!==kind||f.city&&n.city!==f.city||f.district&&n.district!==f.district||f.trade&&n.trade!==f.trade||f.active&&end(n)||!within(n,Number(f.days))||f.only&&!hit(n))return false;
    if((f.low||f.high)&&(!n.amount||f.low&&n.amount<Number(f.low)*1e6||f.high&&n.amount>Number(f.high)*1e6))return false;
    return true;
  });
  if(page==="saved")return items.sort((a,b)=>my.favorites.indexOf(a.id)-my.favorites.indexOf(b.id));
  const urgency=n=>end(n)?Infinity:left(n);
  return items.sort((a,b)=>(f.sort==="aq"?Number(b.city==="安庆市")-Number(a.city==="安庆市"):f.sort==="due"?urgency(a)-urgency(b):f.sort==="money"?(b.amount||0)-(a.amount||0):0)||b.published.localeCompare(a.published)||b.id-a.id);
}
function star(n,full=false){
  const yes=my.favorites.includes(n.id),title=yes?"取消收藏":"收藏";
  return `<button type="button" class="star ${yes?"saved":""} ${full?"fullstar":""}" data-save="${n.id}" aria-pressed="${yes}" aria-label="${title}">${i("Star")}${full?yes?"已收藏":"收藏":""}</button>`;
}
function area(n){return [n.city,n.district].filter(Boolean).join(" · ");}
function badge(n){return `<em class="${n.kind}">${h(n.kind==="tender"?n.trade:db.kinds[n.kind])}</em>`;}
function card(n){
  const label=due(n),time=n.deadline?n.deadline.slice(n.deadline.slice(0,4)===db.now.slice(0,4)?5:0):label||"见原文";
  return `<article class="card" data-item="${n.id}">
    <div class="rowone">${badge(n)}<span>${i("MapPin")}${h(area(n))}</span><time>${n.published.slice(5)} 发布</time>${star(n)}</div>
    <button type="button" class="cardtitle" data-item="${n.id}">${h(n.title)}</button>
    ${n.kind==="tender"?`<div class="pair"><div><small>${h(n.price_type||"公告金额")}</small><b class="${n.amount?"money":"na"}">${n.amount?toMoney(n.amount)+" <small>万元</small>":"见原文"}</b></div>
    <div><small>${n.changesDeadline?"原公告截止":n.corrected?"更正后截止":"投标截止"} ${label&&n.deadline?`<strong>${h(label)}</strong>`:""}</small><b class="${label?"attention":n.deadline?"":"na"}">${h(time)}</b></div></div>`:""}
    <div class="foot"><span>${h(db.sources[n.source])}</span>${n.updates?`<span class="alert">${n.updates} 条后续动态</span>`:n.revision?'<span class="alert">涉及截止时间</span>':""}<span class="more">查看详情 ${i("ChevronRight")}</span></div>
  </article>`;
}
function renderList(){
  const items=list(),count=items.length;
  const saved=page==="saved",anyFilter=saved?!!q:!!(filters.city||filters.district||filters.days||filters.trade||filters.low||filters.high||filters.only||q||!filters.active||kind!=="tender"||filters.sort!=="aq");
  $("#rs").innerHTML=`<div class="summary"><span>共 <b>${count}</b> 条${saved?"收藏":filters.district?" · "+h(filters.district):filters.active&&(kind==="tender"||!kind)?" · 隐藏已截止":""}</span>
    ${anyFilter?button("reset","重置筛选","RotateCw","minor"):`<small>${saved?"仅保存在本设备":"近 90 天及未截止项目"}</small>`}</div>
    ${count?items.slice(0,display).map(card).join("")+more(display,count):empty(saved?"暂无匹配的收藏":"没有找到相关公告",saved?"点击公告右上角的星标即可收藏。":"可以放宽筛选条件或修改关键词。",button("reset",saved?"返回商机":"清空筛选","","primary"),saved?"Star":"SearchX")}`;
}
const more=(n,total)=>n<total?button("more",`加载更多 · 剩余 ${total-n} 条`,"ChevronDown","loadmore"):`<div class="endline">已显示全部结果 · 请以官方最新文件为准</div>`;
function sheet(){
  const f=filters;
  popup.innerHTML=`<div class="mask"><form id="refine" class="sheet">
    <div class="titlebar"><h2>筛选条件</h2>${button("close","","X","minor",'aria-label="关闭"')}</div>
    ${field("安庆交易中心",opts("district","不限区县",db.districts,f.district))}
    ${field("发布时间",opts("days","不限时间",{1:"今天",3:"近 3 天",7:"近 7 天",14:"近 14 天",30:"近 30 天"},f.days))}
    ${field("公告金额（万元）",`<span class="fields"><input type="number" min="0" step="any" inputmode="decimal" name="low" aria-label="最低金额" value="${h(f.low)}" placeholder="最低金额"><input type="number" min="0" step="any" inputmode="decimal" name="high" aria-label="最高金额" value="${h(f.high)}" placeholder="最高金额"></span>`)}
    <p class="fine">无金额的公告会在设置金额条件后排除。</p>
    ${check("active",f.active,"隐藏已知截止的招标公告")}
    ${check("only",f.only,"仅看我的订阅")}
    <div class="actions">${button("clear","清空条件","","outline")}<button class="primary" type="submit">应用筛选</button></div></form></div>`;
  document.body.classList.add("freeze");
}


function watch(){
  const r=my.rule;
  view.innerHTML=`${titlebar("关键词订阅",`<span class="status ${r.enabled?"":"pause"}">${r.enabled?"已开启":"已暂停"}</span>`)}
    <div class="watch">
    <div class="callout">${i("BellRing")}<p>打开页面即可查看匹配商机。条件只保存在当前设备，不用注册。关闭网页后不会向微信聊天推送。</p></div>
    <form id="watchform" class="panel">
      <div class="formrow"><h3>我的订阅条件</h3>${check("enabled",r.enabled,"启用")}</div>
      ${field("包含关键词",`<input name="words" maxlength="200" placeholder="多个词用逗号分隔，不填表示不限" value="${h(r.words)}">`)}
      <div class="quick">${["施工","市政","水利","道路","监理","EPC"].map(t=>`<button type="button" data-word="${t}">+ ${t}</button>`).join("")}</div>
      <div class="fields">
      ${field("匹配方式",opts("mode","匹配方式",{any:"匹配任一词",all:"匹配全部词"},r.mode,false))}
      ${field("公告类型",opts("category","全部公告",db.kinds,r.category))}</div>
      ${field("排除关键词",`<input name="omit" placeholder="例如 设计、勘察" maxlength="200" value="${h(r.omit)}">`)}
      <div class="fields">
      ${field("地区",opts("cities","安徽全省",db.cities,r.cities))}
      ${field("工程专业",opts("trade","全部专业",db.trades,r.trade))}</div>
      ${field("安庆交易中心",opts("district","不限区县",db.districts,r.district))}
      ${check("active",r.active,"隐藏已知截止的招标公告")}
      <small class="fine">匹配标题、地区、专业、已提取的项目编号和招标人。未选具体地区时覆盖安徽全省。</small>
      <div id="preview"></div>
      <div class="actions">${button("preview","预览匹配","ScanSearch","outline")}<button type="submit" class="primary">保存订阅</button></div>
    </form>
    <button class="panel seeall" type="button" data-action="matches">${i("Radio")}查看已保存的订阅匹配 <b>${matching.length} 条</b>${i("ChevronRight")}</button>
    </div>`;
}
function watchSettings(){
  const form=$("#watchform"),data=Object.fromEntries(new FormData(form).entries());
  data.enabled=!!data.enabled;data.active=!!data.active;
  if(data.district)data.cities="安庆市";
  return data;
}
function alerts(){
  view.innerHTML=`${titlebar("消息中心",button("readall","全部已读","CheckCheck","minor",unread()?"":"disabled"))}
    <div class="watch"><div class="callout">${i("Info")}<p>显示近 7 天订阅命中、收藏项目的同编号动态和已检测的原文变化。收藏项目在截标前 72 小时和 24 小时提醒。</p></div>
      ${!messages.length?empty("暂时没有提醒","设置关键词订阅，或收藏有截止时间的招标项目。",button("towatch","订阅商机","BellPlus","primary")):
       `<div class="summary"><span>${unread()} 条未读</span></div>${messages.slice(0,display).map(m=>`<button class="notice ${my.read.includes(m.id)?"seen":""}" data-item="${m.r.id}" data-read="${m.id}">
        <span class="stamp">${i(m.label==="临近截标"?"Clock3":"Radio")}${m.label}<time>${m.date||m.r.published}</time></span>
        <b>${h(m.r.title)}</b><small>${h(area(m.r))}　${h(m.reason||(m.r.deadline?"投标截止 "+m.r.deadline:db.kinds[m.r.kind]))}</small></button>`).join("")}${more(display,messages.length)}`}</div>`;
}
function go(p){
  page=p;display=12;q="";closePopup();paint();window.scrollTo(0,0);
}
function closePopup(){$("#popup").innerHTML="";document.body.classList.remove("freeze");}
async function detail(id,push=true){
  const seq=++serial;
  if(!activeDetail)restoreTop=window.scrollY;
  activeDetail=id;dock.hidden=true;
  if(push)history.pushState({id},"","#item-"+id);
  window.scrollTo(0,0);
  view.innerHTML=`<div class="center">${i("LoaderCircle","spin")}正在读取公告…</div>`;
  try{
    const n=await readDetail(id);
    if(seq!==serial)return;
    document.title=n.title+" · 皖标雷达";
    const props=[["所属地区",area(n)],["公告类型",db.kinds[n.kind]],["发布时间",n.published],["项目编号",n.code],["工程专业",n.trade],["招标人",n.buyer],["计划工期",n.duration],["联合体",n.joint],["评标办法",n.method]];
    const changes=n.related.filter(e=>e.kind!=="tender"&&e.published>=n.published);
    const updateNote=n.kind==="tender"&&changes.length?`同编号下有 ${changes.length} 条后续动态。请查看下方的澄清和更正。`:"";
    const note=[n.public_updates?.length?n.public_updates[0].found.slice(0,16)+" 发现"+n.public_updates[0].reason+"。":"",n.date_warning&&!n.corrected?n.date_warning:"",n.revised_deadline?"本次更正提及的投标截止时间为 "+n.revised_deadline+"。":n.time_change?"公告可能涉及时间变更，请核对原文。":"",updateNote].filter(Boolean).join(" ");
    view.innerHTML=`<div class="detail"><div class="titlebar detbar">${button("back","返回","ChevronLeft","minor")}<b>公告详情</b>${star(n,true)}</div>
     <div class="article"><div class="rowone">${badge(n)}<span>${h(area(n))}</span><time>${n.published}</time></div><h1>${h(n.title)}</h1>
     ${note?`<div class="callout caution">${i("CircleAlert")}<p>${h(note)}</p></div>`:""}
     ${n.kind==="tender"?`<div class="pair facts"><div><small>${h(n.price_type||"公告金额")}</small><b class="money">${n.amount?toMoney(n.amount)+" <small>万元</small>":"见原文"}</b></div>
      <div><small>${n.corrected?"确认更正后":"原公告"}投标截止</small><b>${h(n.deadline||due(n)||"见原文")}</b></div></div>`:""}
      <div class="links">${n.links.map(l=>`<a href="${h(l.url)}" rel="noopener noreferrer">${h(db.sources[l.source])}原文 ${i("ExternalLink")}</a>`).join("")}</div>
      <p class="fine">${n.section==="招标/资审文件澄清"?"此条来自全国平台「招标/资审文件澄清」栏目，请到原文核对文件内容。":""}微信打不开官网时，可长按原文链接复制地址，在浏览器中打开。</p>
      <dl>${props.filter(([k,v])=>v).map(([k,v])=>`<div><dt>${k}</dt><dd>${h(v)}</dd></div>`).join("")}</dl>
     </div>
     ${n.attachments?.length?`<div class="article files"><h3>官网附件清单 · ${n.attachments.length} 个文件</h3>
       ${n.attachments.map(name=>`<div>${i("FileText")}<span>${h(name)}</span></div>`).join("")}
       <p class="fine">仅显示公开文件名。请通过上方原文入口获取最新文件。</p></div>`:""}
     ${n.related.length?`<div class="article rel"><h3>同编号公告</h3>${n.related.map(r=>`<button type="button" data-item="${r.id}"><span>${h(r.title)}</span><small>${r.published}　${h(db.kinds[r.kind])}</small>${r.revision?`<strong>更正时间 ${h(r.revision)}</strong>`:""}</button>`).join("")}</div>`:""}
     ${n.scope||n.qualification?`<div class="article">${n.scope?`<h3>建设规模摘录</h3><p>${h(n.scope)}</p>`:""}${n.qualification?`<h3>资质要求摘录</h3><p>${h(n.qualification)}</p>`:""}</div>`:""}
     <footer>时间为北京时间。工程专业可能按标题归类，金额、资质及时间为辅助提取，最终请以最新公告和招标文件为准。</footer></div>`;
  }catch{
    if(seq===serial)view.innerHTML=empty("暂时无法打开","该公告可能已经移出近期列表。请返回刷新或访问官网查询。",button("back","返回","ChevronLeft","primary"),"CloudOff");
  }
}
function back(){
  if(history.state?.id)history.back();
  else{
    history.replaceState(null,"",location.pathname);paint();window.scrollTo(0,restoreTop);
  }
}
window.addEventListener("popstate",()=>{
  closePopup();
  if(!db)return;
  if(/^#item-\d+$/.test(location.hash))detail(Number(location.hash.substring(6)),false);
  else{paint();window.scrollTo(0,restoreTop);}
});
function refreshList(){
  display=12;
  if($("#rs"))renderList();else paint();
}
document.addEventListener("click",async e=>{
  const b=e.target.closest("[data-item],[data-kind],[data-action],[data-page],[data-save],[data-word]");
  if(!b){if(e.target.classList.contains("mask"))closePopup();return;}
  const d=b.dataset;
  if(d.action==="refresh"){await update(true);return;}
  if(!db)return;
  if(d.page){go(d.page);return;}
  if(d.kind!==undefined){kind=d.kind;display=12;paint();return;}
  if(d.save){
    const id=Number(d.save),add=!my.favorites.includes(id);
    if(add){
      const current=db.rows.find(x=>x.id===id);
      if(current)my.savedRows[id]=current;
      else{
        try{
          const n=await readDetail(id);
          my.savedRows[id]={id,title:n.title,published:n.published,city:n.city,district:n.district,source:n.source,kind:n.kind,trade:n.trade,code:n.code,buyer:n.buyer,price_type:n.price_type,deadline:n.deadline,amount:n.amount,corrected:n.corrected,state:n.state};
        }catch{tell("暂时无法保存，请重新连接后再试");return;}
      }
    }else delete my.savedRows[id];
    my.favorites=add?[id,...my.favorites]:my.favorites.filter(x=>x!==id);save();calc();
    if(page==="saved"&&!activeDetail)renderList();else b.outerHTML=star({id},!!activeDetail);
    if(!temporary)tell(add?"已在本设备收藏":"已取消收藏");
    return;
  }
  if(d.item){
    if(d.read&&!my.read.includes(d.read)){my.read.push(d.read);save();}
    await detail(Number(d.item));return;
  }
  if(d.word){
    const box=$('#watchform [name="words"]');
    box.value=[...new Set([...tokens(box.value),d.word])].join("，");$("#preview").innerHTML="";return;
  }
  switch(d.action){
    case "sources":sourcePanel();break;
    case "morefilters":sheet();break;
    case "close":closePopup();break;
    case "back":back();break;
    case "clear":filters=plain();closePopup();paint();break;
    case "reset":kind="tender";filters=plain();go("hall");break;
    case "towatch":go("watch");break;
    case "matches":kind="";filters={...plain(),only:true,active:false,sort:"new"};go("hall");break;
    case "readall":my.read=messages.map(x=>x.id);save();calc();alerts();tell("消息已读");break;
    case "more":{
      const y=window.scrollY;display+=15;
      if(page==="alerts")alerts();else renderList();window.scrollTo(0,y);break;
    }
    case "preview":{
      const candidate={...watchSettings(),enabled:true},hits=db.rows.filter(n=>hit(n,candidate));
      $("#preview").innerHTML=`<div class="preview"><b>当前可匹配 ${hits.length} 条</b>${hits.slice(0,3).map(n=>`<p>${h(n.title)}</p>`).join("")}</div>`;break;
    }
  }
});
document.addEventListener("change",e=>{
  const x=e.target;
  if(x.closest(".bar")){
    filters[x.name]=x.value;
    if(x.name==="city")filters.district="";
    refreshList();
  }
  if(x.closest("#watchform")){
    if(x.name==="district"&&x.value)$('#watchform [name="cities"]').value="安庆市";
    if(x.name==="cities"&&x.value!=="安庆市")$('#watchform [name="district"]').value="";
    $("#preview").innerHTML="";
  }
});
document.addEventListener("input",e=>{
  if(e.target.id==="q"){q=e.target.value;clearTimeout(tick);tick=setTimeout(()=>{if($("#rs"))refreshList();},140);}
  if(e.target.closest("#watchform"))$("#preview").innerHTML="";
});
document.addEventListener("submit",e=>{
  e.preventDefault();
  const f=e.target,data=Object.fromEntries(new FormData(f).entries());
  if(f.id==="find"){q=$("#q").value;$("#q").blur();refreshList();}
  if(f.id==="refine"){
    if(data.low&&data.high&&Number(data.low)>Number(data.high)){tell("最低金额不能高于最高金额");return;}
    filters={...filters,...data,active:!!data.active,only:!!data.only};
    if(filters.district)filters.city="安庆市";
    display=12;closePopup();paint();
  }
  if(f.id==="watchform"){
    my.rule=watchSettings();save();calc();
    if(!temporary)tell(my.rule.enabled?"已保存订阅":"订阅已暂停");
    watch();window.scrollTo(0,0);
  }
});
document.addEventListener("visibilitychange",()=>{if(!document.hidden&&Date.now()-lastCheck>45000)update();});
window.addEventListener("online",()=>update());
window.addEventListener("offline",()=>{offline=true;if($(".quickstatus"))$(".quickstatus").outerHTML=quickStatus();});
setInterval(()=>{if(!document.hidden&&!activeDetail)update();},60000);
launchCloud();
