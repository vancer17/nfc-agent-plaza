/** 当前会话的实地依据。点位使用服务端同一坐标系，照片框按原图等比例叠加。 */
"use client";

import {useState} from "react";
import {MessageSquare,Camera,ChevronRight,ExternalLink,Footprints,MapPin} from "lucide-react";
import type {FieldEvidence} from "@/domain/b1/history";
import {baiduMapSource,type B1MapResult,type B1MapRoute} from "@/domain/b1/map-investigation";
import type {FieldPhotoEvidence} from "@/domain/b1/field-photo";
import {ReviewEvidenceView} from "./review-evidence";
import styles from "./field.module.css";

const distance=(n:number)=>n>=1000?(n/1000).toFixed(1)+" 公里":Math.round(n)+" 米";
const stamp=(value:string)=>new Date(value).toLocaleString("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",timeZone:"Asia/Shanghai"});
type Point={lng:number;lat:number;name:string};
/** 百度调起链接直接声明证据使用的坐标系，无需传递应用密钥。 */
function baiduLink(action:"marker"|"direction",params:Record<string,string>):string{
  return "https://api.map.baidu.com/"+action+"?"+new URLSearchParams({
    ...params,coord_type:"gcj02",output:"html",src:"webapp.nfc.agentplaza",
  });
}
/** 点位与路线均使用实际来源的地图，历史记录沿用原有跳转方式。 */
function mapLink(p:Point,baidu:boolean):string{
  if(baidu)return baiduLink("marker",{location:p.lat+","+p.lng,title:p.name,content:"经营诊断 · 地图位置"});
  return "https://uri.amap.com/marker?"+new URLSearchParams({position:p.lng+","+p.lat,name:p.name,coordinate:"gaode"});
}
/** 以回执中的真实起终点打开步行导航，避免按同名地点重新定位。 */
function walkLink({origin,destination,source}:B1MapRoute):string{
  if(source===baiduMapSource)return baiduLink("direction",{
    origin:origin.lat+","+origin.lng,destination:destination.lat+","+destination.lng,mode:"walking",
  });
  return "https://uri.amap.com/navigation?"+new URLSearchParams({
    from:[origin.lng,origin.lat,origin.name].join(","),to:[destination.lng,destination.lat,destination.name].join(","),
    mode:"walk",coordinate:"gaode",
  });
}
function MapView({item}:{item:B1MapResult}){
  const [index,setIndex]=useState<number|null>(null);
  const [basemap,setBasemap]=useState(false);
  const {center,places,route}=item;
  const selected=index===null?undefined:places[index];
  const coords:[number,number][]=[...(center?[[center.lng,center.lat] as [number,number]]:[]),...places.map(p=>[p.lng,p.lat] as [number,number]),
    ...(route?[[route.origin.lng,route.origin.lat] as [number,number],[route.destination.lng,route.destination.lat] as [number,number],...route.path]:[])];
  const locations=coords.filter(([x,y])=>Number.isFinite(x)&&Number.isFinite(y));
  const lat=center?.lat??locations[0]?.[1]??0;
  const cos=Math.max(.01,Math.cos(lat*Math.PI/180));
  // 以米制等比例换算经纬度范围；不接入可公开下载的第三方瓦片。
  let west=Infinity,east=-Infinity,south=Infinity,north=-Infinity;
  for(const [x,y] of locations){west=Math.min(west,x);east=Math.max(east,x);south=Math.min(south,y);north=Math.max(north,y);}
  const scale=Math.min(270/Math.max(.0001,(east-west)*cos),147/Math.max(.0001,north-south));
  const xy=(x:number,y:number):[number,number]=>[160+(x-(east+west)/2)*scale*cos,96-(y-(north+south)/2)*scale];
  const point=(p:Point)=>xy(p.lng,p.lat);
  const current=selected??center;
  const baidu=item.source===baiduMapSource;
  const embedded=baidu?undefined:route&&!selected?"https://www.amap.com/ssr/embed/dir?"+new URLSearchParams({
    from:[route.origin.lng,route.origin.lat,route.origin.name].join(","),to:[route.destination.lng,route.destination.lat,route.destination.name].join(","),type:"walk",platform:"pc",
  }):current?"https://www.amap.com/ssr/embed/place?"+new URLSearchParams({lng:String(current.lng),lat:String(current.lat),name:current.name,platform:"pc"}):undefined;
  return <div className={styles.fact}>
    <small>{item.source ? item.source+" · " : ""}{stamp(item.observedAt)}</small>
    <h4>{item.label}</h4>
    {!!locations.length&&<figure className={styles.plot}>
      <svg viewBox="0 0 320 192" role="img" aria-label="门店、调查点位与已取得的步行路线示意图">
        {route&&route.path.length>1&&<polyline points={route.path.map(([x,y])=>xy(x,y).join(",")).join(" ")} stroke="#16715d" strokeWidth="2.8" strokeLinejoin="round" fill="none"/>}
        {places.map((p,i)=>{const [x,y]=point(p);return <g key={p.id+"-"+i} onClick={()=>setIndex(i)}>
          <circle cx={x} cy={y} r={index===i?7:4.5} fill={p.needsReview?"#b27718":"#5283d3"} stroke="#fff" strokeWidth="1.4"><title>{p.name}</title></circle></g>;})}
        {route&&<circle cx={point(route.origin)[0]} cy={point(route.origin)[1]} r="5" fill="#16715d" stroke="white" strokeWidth="1.5"><title>{route.origin.name}</title></circle>}
        {center&&<g transform={"translate("+point(center).join(" ")+")"}><circle r="8" fill="white" stroke="#214c98" strokeWidth="2"/><circle r="4.5" fill="#214c98"><title>{center.name}</title></circle></g>}
        <text x="298" y="21" fill="#50617f" fontSize="10">北 ↑</text>
      </svg>
      <figcaption><span><i/>门店</span>{places.length>0&&<span><i className={styles.poiDot}/>周边点位</span>}{route&&<span><i className={styles.routeDot}/>步行起点</span>}<span>点位示意</span></figcaption>
    </figure>}
    {embedded&&<div className={styles.baseWrap}><button type="button" className={styles.sourceLink} aria-expanded={basemap} onClick={()=>setBasemap(!basemap)}>{basemap?"收起高德道路地图":"展开高德道路地图"}</button>
      {basemap&&<iframe loading="lazy" referrerPolicy="no-referrer" title="高德道路底图" src={embedded}/>}</div>}
    {current&&<a className={styles.sourceLink} href={mapLink(current,baidu)} target="_blank" rel="noreferrer">在{baidu?baiduMapSource:"高德地图"}查看{selected?selected.name:"门店位置"}<ExternalLink size={12}/></a>}
    {selected&&<dl className={styles.trace}>
      {selected.address&&<><dt>地址</dt><dd>{selected.address}{selected.floor&&" · "+selected.floor}</dd></>}
      <dt>点位来源</dt><dd>{selected.references.length?selected.references.map(ref=>ref.source+" · "+ref.id).join("；"):selected.source}</dd>
    </dl>}
    {route&&<div className={styles.route}><Footprints size={16}/><div><strong>{route.origin.name} → {route.destination.name}</strong>
      <p>{distance(route.distanceMeters)} · 约 {Math.max(1,Math.round(route.durationSeconds/60))} 分钟 · {route.source}</p>
      <a className={styles.sourceLink} href={walkLink(route)} target="_blank" rel="noreferrer">在{route.source===baiduMapSource?baiduMapSource:"高德"}查看走法<ExternalLink size={12}/></a></div></div>}
    {item.locationIssue?.address&&<dl className={styles.trace}><dt>本次查询地址</dt><dd>{item.locationIssue.address}</dd>{item.locationIssue.scope&&<><dt>城市范围</dt><dd>{item.locationIssue.scope}</dd></>}</dl>}
    {item.matchedStore&&<dl className={styles.trace}><dt>匹配到的本店</dt><dd>{item.matchedStore.name}</dd><dt>点位来源</dt><dd>{item.matchedStore.references.map(r=>r.source+" · "+r.id).join("，")}</dd></dl>}
    {item.details?.map(d=><section key={d.reference.source+":"+d.reference.id} className={styles.route}><div><strong>{d.name}</strong><p>{[d.category,d.address,d.rating!=null?"评分 "+d.rating:"",d.averagePrice!=null?"人均 "+d.averagePrice+" 元":"",d.openingHours].filter(Boolean).join(" · ")}</p><small>{d.reference.source} · {d.reference.id}</small>{d.limitations.map(n=><p key={n} className={styles.note}>{n}</p>)}</div></section>)}
    {!route&&item.walks?.map((w,i)=><div className={styles.route} key={i}><Footprints size={15}/><div><strong>{w.origin}</strong><p>{[w.distanceMeters!=null?distance(w.distanceMeters):"",w.durationSeconds!=null?"约 "+Math.max(1,Math.round(w.durationSeconds/60))+" 分钟":"",w.source,w.note].filter(Boolean).join(" · ")}</p></div></div>)}
    {item.counts&&<p>半径 {distance(item.radiusMeters)}{item.keyword&&" · "+item.keyword} · 返回 {item.counts.raw} 条，范围内保留 {item.counts.unique} 个点位{item.counts.ambiguous>0&&"（含待核实 "+item.counts.ambiguous+" 个）"}</p>}
    {places.length>0&&<details><summary>点位清单（{places.length}）</summary><ol className={styles.placeList}>{places.map((p,i)=><li key={p.id+"-"+i}><button type="button" aria-pressed={index===i} onClick={()=>setIndex(i)}>
      <strong>{p.name}</strong><small>{[p.address,p.floor,p.distanceMeters!==undefined?"直线 "+distance(p.distanceMeters):"",p.needsReview?"待核实":""].filter(Boolean).join(" · ")}</small></button></li>)}</ol></details>}
    {item.source.includes("OpenStreetMap")&&<p className={styles.note}><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a> · <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">修正地图</a></p>}
    {item.notes.map((note,i)=><p key={i} className={styles.note}>{note}</p>)}
  </div>;
}
function PhotoView({item}:{item:FieldPhotoEvidence}){
  const [selected,setSelected]=useState<number|null>(null);
  const [size,setSize]=useState<{w:number;h:number}>();
  const box=selected===null?undefined:item.observations[selected]?.box;
  const crop=box&&size?[box[0]*size.w/1000,box[1]*size.h/1000,(box[2]-box[0])*size.w/1000,(box[3]-box[1])*size.h/1000]:null;
  return <div className={styles.fact}>
    <small>会话上传 · {stamp(item.uploadedAt)}</small>
    <a className={styles.photoLink} href={item.url} target="_blank" rel="noreferrer" aria-label="打开门店现场原图">
      {/* 私有接口的图片须随当前商家凭据读取。 */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img alt="用于本次分析的门店现场照片" src={item.url} loading="lazy" onLoad={event=>setSize({w:event.currentTarget.naturalWidth,h:event.currentTarget.naturalHeight})}/>
      {item.observations.map((o,i)=>o.box&&<span key={i} data-active={i===selected} className={styles.box} style={{
        left:o.box[0]/10+"%",top:o.box[1]/10+"%",width:(o.box[2]-o.box[0])/10+"%",height:(o.box[3]-o.box[1])/10+"%"}}><b>{i+1}</b></span>)}
    </a>
    {item.observations.length>0&&<ol className={styles.obs}>{item.observations.map((o,i)=><li key={i}>
      {o.box?<button type="button" aria-pressed={selected===i} onClick={()=>setSelected(selected===i?null:i)}>{o.text}</button>:o.text}</li>)}</ol>}
    {crop&&crop[2]>0&&crop[3]>0&&size&&selected!==null&&<figure className={styles.crop}>
      <svg viewBox={crop.join(" ")} role="img" aria-label={"观察 "+(selected+1)+" 的照片局部"}>
        <image href={item.url} width={size.w} height={size.h}/>
      </svg><figcaption>观察 {selected+1} · 原图局部</figcaption></figure>}
    {item.visibleText.length>0&&<details><summary>照片中识别到的文字</summary><p>{item.visibleText.join(" · ")}</p></details>}
    {item.limitations.map((n,i)=><p className={styles.note} key={i}>{n}</p>)}
  </div>;
}
/** 历史仅定位的回执也可能带默认半径。依据真实点位计数区分已定位与查无匹配。 */
function mapStatus(item:B1MapResult):string {
  if (item.status==="needs_input") return "待补充";
  if (item.status==="unavailable") return "暂不可用";
  if (item.status==="partial") return "部分结果";
  if (item.counts) return item.counts.unique ? item.counts.unique+" 个点位" : "未匹配";
  return item.center && !item.keyword && !item.route && !item.walks && !item.details && !item.places.length ? "仅定位" : "已查询";
}
/** 以本轮存档的证据和查询状态展示可展开的现场资料。 */
export function FieldEvidenceList({items,focus}:{items:FieldEvidence[];focus?:FieldEvidence}):React.ReactElement|null{
  if(!items.length)return null;
  return <section className={styles.section} aria-label="本次会话现场依据"><h3>本次会话现场依据</h3>
    {items.map((item,i)=><details open={focus===item||undefined} key={item.kind==="photo"?item.photoId:item.kind==="reviews"?item.datasetId:item.observedAt+"-"+i} className={styles.entry}>
      <summary>{item.kind==="photo"?<Camera size={16}/>:item.kind==="reviews"?<MessageSquare size={16}/>:<MapPin size={16}/>}<span>{item.kind==="photo"?"门店现场照片":item.label}{item.kind==="map"&&item.keyword&&" · "+item.keyword}</span>
        <small>{item.kind==="photo"?(item.status==="analyzed"?"已核对":"原图已保存"):item.kind==="reviews"?"已导入":mapStatus(item)}</small><ChevronRight size={14}/></summary>
      {item.kind==="photo"?<PhotoView item={item}/>:item.kind==="reviews"?<ReviewEvidenceView item={item}/>:<MapView item={item}/>}
    </details>)}
  </section>;
}
