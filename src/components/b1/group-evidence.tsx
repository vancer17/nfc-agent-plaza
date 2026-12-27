/** 所有门店共用会话时间窗口。仅在打开面板时按页读取现有单店经营依据。 */
"use client";

import {useEffect,useRef,useState} from "react";
import {ArrowLeft,ChevronRight,Store} from "lucide-react";
import {trafficQuality} from "@/domain/traffic-display";
import type {B1Period,B1View} from "@/domain/b1/diagnosis";
import {diagnosisEndpoint} from "./diagnosis-scope";
import {EvidencePanel,EvidenceWindow} from "./evidence-panel";
import panel from "./evidence-panel.module.css";

interface Shop {id:string;name:string;address:string}
interface Props {
  shops:Shop[];period:B1Period;asOf:string;source?:"traffic";
  onSourceChange:(source:string|undefined)=>void;
}
const pageSize=5;

function trafficState(view:B1View){
  const {traffic}=view.evidence;
  if(!traffic)return ["未启用客流","neutral"];
  if(traffic.status==="unavailable")return ["客流暂不可用","partial"];
  const quality=traffic.series.map(row=>trafficQuality(row.current));
  if(quality.every(item=>item==="empty"))return ["暂无客流数据","neutral"];
  if(quality.every(item=>item==="ok"))return ["已有客流数据","available"];
  if(quality.every(item=>item==="collecting"))return ["客流积累中","partial"];
  if(quality.every(item=>item==="unreliable"))return ["进出统计暂不可靠","partial"];
  return ["部分客流数据受限","partial"];
}

export function GroupEvidence({shops,period,asOf,source,onSourceChange}:Props){
  const [page,setPage]=useState(0);
  const [selected,setSelected]=useState<Shop>();
  const [views,setViews]=useState(new Map<string,B1View|null>());
  const loaded=useRef(new Set<string>());
  const [retry,setRetry]=useState(0);
  const start=page*pageSize;
  const current=shops.slice(start,start+pageSize);
  const windowView=current.map(shop=>views.get(shop.id)).find(Boolean);
  useEffect(()=>{
    const controller=new AbortController();
    const queue=shops.slice(start,start+pageSize).filter(shop=>!loaded.current.has(shop.id));
    const query=new URLSearchParams({period,asOf});
    // 限制并发，任何一家读取失败都不能使其它门店显示为无数据。
    async function readNext(){
      while(queue.length&&!controller.signal.aborted){
        const shop=queue.shift()!;
        let view:B1View|null=null;
        try{
          const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]);
          const res=await fetch(diagnosisEndpoint(shop.id)+"?"+query,{cache:"no-store",signal});
          if(res.ok){
            const data=await res.json() as B1View;
            if(data.evidence.shopId===shop.id && data.evidence.period===period &&
              Date.parse(data.evidence.asOf)===Date.parse(asOf))view=data;
          }
        }catch{/* 失败的门店单独显示重试入口。 */}
        if(!controller.signal.aborted){
          if(view)loaded.current.add(shop.id);
          setViews(old=>new Map(old).set(shop.id,view));
        }
      }
    }
    void readNext();void readNext();
    return ()=>controller.abort();
  },[shops,start,period,asOf,retry]);

  const active=selected&&views.get(selected.id);
  if(selected&&active)return <>
    <div className={panel.storeTitle}><button type="button" className={panel.back} onClick={()=>{setSelected(undefined);onSourceChange(source);}}>
      <ArrowLeft size={15} aria-hidden/>所有门店
    </button><h3>{selected.name}</h3></div>
    {!active.evidence.traffic&&<p className={panel.cover}>本店尚未启用客流分析。</p>}
    <EvidencePanel view={active} windowInfo={null} initialSource={source} onSourceChange={onSourceChange}/>
  </>;

  return <section className={panel.panel} aria-label="各店经营依据">
    {windowView&&<EvidenceWindow view={windowView} traffic={source==="traffic"}/>}
    <h3 className={panel.listHeading}>{source==="traffic"?"各店客流":"所有门店"} · {shops.length} 家</h3>
    <ul className={panel.sources}>{current.map(shop=>{
      const view=views.get(shop.id);
      const [state,tone]=view?trafficState(view):view===null?["读取失败 · 重试","partial"]:["正在读取…","neutral"];
      return <li key={shop.id}><button type="button" disabled={view===undefined}
        onClick={()=>view?setSelected(shop):setRetry(n=>n+1)}>
        <span className={panel.icon}><Store size={17} aria-hidden/></span>
        <span className={panel.sourceText}><strong>{shop.name}</strong>{shop.address&&<small>{shop.address}</small>}</span>
        <span className={panel.state} data-tone={tone}>{state}</span><ChevronRight size={15} aria-hidden/>
      </button></li>;
    })}</ul>
    {shops.length>pageSize&&<div className={panel.pages}>
      <button type="button" disabled={!page} onClick={()=>setPage(n=>n-1)}>上一页</button>
      <span>{page+1} / {Math.ceil(shops.length/pageSize)}</span>
      <button type="button" disabled={start+pageSize>=shops.length} onClick={()=>setPage(n=>n+1)}>下一页</button>
    </div>}
    <p className={panel.notes}>{source==="traffic"?"仅统计实际记录的时段。":"选择门店可查看各项经营依据。"}缺失数据不按零计算。</p>
  </section>;
}
