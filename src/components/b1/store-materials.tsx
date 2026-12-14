"use client";

import {StorePinPreview} from "@/components/shops/store-pin-preview";
import type {ShopMapPin} from "@/domain/shops";
import Link from "next/link";
import {ChartNoAxesCombined, Database, Coins, ExternalLink, MapPin, UsersRound} from "lucide-react";
import type {B1Goal,B1LocationInput,B1Period,B1View} from "@/domain/b1/diagnosis";
import {formatDiagnosisWindow} from "@/domain/b1/evidence";
import {MeasuredTable} from "./evidence-panel";
import styles from "./diagnosis.module.css";
import panel from "./evidence-panel.module.css";

export type MaterialTopic=Exclude<B1Goal,"overview">;
const topics=[
  {id:"staffing",label:"订单与排班",Icon:UsersRound}, {id:"cash",label:"收款与支出",Icon:Coins},
  {id:"location",label:"门店位置",Icon:MapPin},
] as const;
const dateTime=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});

const day=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit"});
function shortWindow(window:B1View["evidence"]["current"]){
  const from=new Date(window.start),to=new Date(window.end);
  if(to<=from)return formatDiagnosisWindow(window);
  const midnight=(date:Date)=>(date.getTime()+8*3600_000)%86_400_000===0;
  if(midnight(from)&&midnight(to))return day.format(from)+" – "+day.format(new Date(to.getTime()-1));
  return day.format(from)+" – "+dateTime.format(to);
}

export function WindowInfo({view,loadedAt,shopName}:{view:B1View;loadedAt:string;shopName?:string}){
  const {current,previous}=view.evidence;
  return <section className={panel.window} aria-label="经营资料的统计范围">
    <h3>{shopName||current.label}</h3>
    <dl><dt>本期</dt><dd>{shortWindow(current)}</dd><dt>对照期</dt><dd>{shortWindow(previous)}</dd></dl>
    <details><summary>统计范围与读取时间</summary>
      <p>本期 {formatDiagnosisWindow(current)}<br/>对照期 {formatDiagnosisWindow(previous)}</p>
      <p>北京时间 · 当前门店记录读取于 {dateTime.format(new Date(loadedAt))}。历史报告保留生成时的数值。</p>
    </details>
  </section>;
}

/** 经营者按明确的历史窗口维护填报值；实际订单、收付及临时位置保留各自原有口径。 */
export function StoreMaterials({shopId,shopName,mapPin,registeredAddress,view,location,busy,edit,forget,selectWindow,newWindow,showEvidence}:{
  shopId?:string; shopName?:string; mapPin?:ShopMapPin; registeredAddress?:string; view:B1View; location:B1LocationInput|null; busy:boolean; edit:(topic:MaterialTopic)=>void;
  forget:()=>void; showEvidence:()=>void; selectWindow:(period:B1Period,asOf:string)=>void; newWindow:()=>void;
}){
  return <>
    <button type="button" className={styles.dataLink} onClick={showEvidence}><Database size={15}/>查看本期经营依据</button>
    <div className={styles.quick}>{topics.map(({id,label,Icon})=><button type="button" key={id} onClick={()=>edit(id)} disabled={busy}>
      <Icon size={16} aria-hidden/>{label}</button>)}</div>
    {(["staffing","cash"] as const).map(kind=>view.inputs[kind] && view.tables[kind]?.length>0 &&
      <MeasuredTable key={kind} input={view.inputs[kind]!} rows={view.tables[kind]} disabled={busy} onEdit={()=>edit(kind)}/>)}
    {!!view.chatMeasures?.length && <section className={styles.measured} aria-label="对话中保存的经营数据">
      <div className={styles.tableHead}><div><h3>对话中保存的经营数据</h3><p>当前对照期 · 商户补充</p></div></div>
      <table><thead><tr><th>范围 / 指标</th><th>上期</th><th>本期</th></tr></thead>
        <tbody>{view.chatMeasures.map(row=><tr key={JSON.stringify([row.scope,row.label,row.unit,row.estimated])}>
          <th scope="row">{row.label}<small>{row.scope} · {row.unit} · {row.estimated?"商家估算":"按记录填报"}</small></th>
          <td>{row.previous===null?"未填":row.previous.toLocaleString("zh-CN")}</td><td>{row.current===null?"未填":row.current.toLocaleString("zh-CN")}</td>
        </tr>)}</tbody></table></section>}
    {(mapPin || registeredAddress) && <section className={styles.savedPlace}><MapPin size={17} aria-hidden/><span>{mapPin?.label||registeredAddress}<small>{mapPin?"已保存门店入口 · 用于位置调查":"已登记地址 · 尚未标注入口"}</small></span><Link href={shopId?"/merchant/stores/"+encodeURIComponent(shopId):"/merchant/stores"} className={styles.textButton}>门店管理</Link></section>}
    {mapPin && <StorePinPreview shopId={shopId} pin={mapPin} name={shopName||mapPin.label}/>}
    {location && <section id="b1-location" className={styles.savedPlace}>
      <MapPin size={17} aria-hidden/><span>{location.label}<small>{location.save?"已保存的门店私有位置":"仅用于本次分析"}</small></span>
      <button type="button" className={styles.textButton} disabled={busy} onClick={()=>edit("location")}>更正位置</button>
      <button type="button" className={styles.textButton} disabled={busy} onClick={forget}>{location.save?"清除保存位置":"移除本次位置"}</button>
    </section>}
    {!!view.savedWindows?.length && <details className={styles.panel}>
      <summary className={styles.disclosure}>已保存的对照期 <span>{view.savedWindows.length} 个</span></summary>
      <ul className={styles.history}>{view.savedWindows.map(item=>{
        const current=item.period===view.evidence.period && item.asOf===view.evidence.asOf;
        return <li key={item.period+item.asOf}><button type="button" disabled={busy} aria-current={current?"true":undefined}
          onClick={()=>selectWindow(item.period,item.asOf)}>{dateTime.format(new Date(item.asOf))} · {item.period==="week"?"当周同期":"上个整周"}
          <small>{item.kinds.map(k=>k==="staffing"?"订单与排班":k==="chat"?"经营补数":"经营收付").join("、")}{current?" · 当前":""}</small>
        </button></li>;
      })}</ul></details>}
    <div className={styles.auxActions}>
      <button type="button" disabled={busy} onClick={newWindow}><ChartNoAxesCombined size={15}/>按最新数据新建诊断</button>
      <Link href="/agents/operation-diagnosis/benchmark-demo" target="_blank" rel="noreferrer">同商圈分位演示 · 固定模拟样本<ExternalLink size={14}/></Link>
    </div>
  </>;
}
