/** 经营依据按来源、两期指标与原始记录逐层呈现，日期绑定所选会话的窗口。 */
"use client";

import Link from "next/link";
import {useLayoutEffect,useRef,useState,type ReactNode} from "react";
import {ArrowLeft,ArrowUpRight,ChevronRight,ChartNoAxesColumn,ClipboardList,MessageSquareText,MousePointer2,UsersRound} from "lucide-react";
import type {FieldEvidence} from "@/domain/b1/history";
import {FieldEvidenceList} from "./field-evidence";
import type {B1MeasureInput,B1Row,B1View} from "@/domain/b1/diagnosis";
import {evidenceSources} from "@/domain/b1/evidence-sources";
import panel from "./evidence-panel.module.css";
import styles from "./diagnosis.module.css";

const icons={merchant:ClipboardList,visits:MousePointer2,feedback:MessageSquareText,members:UsersRound,funnel:ChartNoAxesColumn};
type Location = {source:string;metric?:string}|null;

export function EvidencePanel({view,windowInfo,fieldEvidence=[],focus}:{view:B1View;windowInfo:ReactNode;fieldEvidence?:FieldEvidence[];focus?:FieldEvidence}) {
  const [location,setLocation]=useState<Location>(null);
  const root=useRef<HTMLElement>(null);
  const restoreFocus=useRef<string|null>(null);
  const sources=evidenceSources(view);
  const source=sources.find(s=>s.id===location?.source);
  const metric=source?.metrics.find(m=>m.id===location?.metric);
  function navigate(next:Location,backTo?:string){
    restoreFocus.current=backTo??"";
    setLocation(next);
  }
  useLayoutEffect(()=>{
    const target=restoreFocus.current;
    if(target===null||!root.current)return;
    const first=root.current.querySelector<HTMLElement>("[data-level-heading]");
    const trigger=target?Array.from(root.current.querySelectorAll<HTMLElement>("[data-evidence-key]")).find(n=>n.dataset.evidenceKey===target):null;
    const node=trigger??first;
    // 层级导航只滚动资料面板，保持会话位置与草稿焦点独立。
    if(node){if(!trigger)root.current.parentElement?.scrollTo?.(0,0);node.focus({preventScroll:!trigger});}
    restoreFocus.current=null;
  },[location]);
  return <section ref={root} id="b1-data" className={panel.panel} aria-label="经营依据明细">
    {!source?<>
      {windowInfo}
      <FieldEvidenceList items={fieldEvidence} focus={focus}/>
      <h3 tabIndex={-1} data-level-heading className={panel.listHeading}>数据来源</h3>
      <ul className={panel.sources}>{sources.map(item=>{
        const Icon=icons[item.id as keyof typeof icons];
        return <li key={item.id}><button type="button" data-evidence-key={item.id} onClick={()=>navigate({source:item.id})}>
          <span className={panel.icon}><Icon size={17} aria-hidden/></span>
          <span className={panel.sourceText}><strong>{item.label}</strong><small>{item.note}</small></span>
          <span className={panel.state} data-tone={item.tone}>{item.state}</span><ChevronRight size={15} aria-hidden/>
        </button></li>;
      })}</ul>
      {view.evidence.coverage.length>0 && <details className={panel.notes}><summary>其他采集说明</summary>
        {view.evidence.coverage.map(note=><p key={note}>{note}</p>)}</details>}
    </>:<>
      <button type="button" className={panel.back} onClick={()=>metric?navigate({source:source.id},metric.id):navigate(null,source.id)}>
        <ArrowLeft size={15} aria-hidden/>{metric?source.label:"全部来源"}
      </button>
      <h3 data-level-heading tabIndex={-1} className={panel.heading}>{metric?.label??source.label}</h3>
      {metric?<>
        <div className={panel.periodValues}><div><span>对照期</span><strong>{metric.previous}</strong></div>
          <div><span>本期</span><strong>{metric.current}</strong></div></div>
        <dl className={panel.fields}>
          <dt>数据来源</dt><dd>{metric.origin}</dd>
          <dt>统计口径</dt><dd>{metric.definition}</dd>
          {metric.reference && <><dt>核对信息</dt><dd>{metric.reference}</dd></>}
          <dt>覆盖说明</dt><dd>{source.coverage}</dd>
        </dl>
        {metric.href && <div className={panel.links}><Link href={metric.href} target="_blank" rel="noreferrer">本期原始记录 <ArrowUpRight size={14}/></Link>
          <Link href={metric.href+"&comparison=previous"} target="_blank" rel="noreferrer">对照期原始记录 <ArrowUpRight size={14}/></Link></div>}
      </>:<>
        <p className={panel.cover}>{source.coverage}</p>
        {source.metrics.length>0?<table className={panel.table}><caption className={styles.srOnly}>{source.label}两期指标</caption>
          <thead><tr><th scope="col">指标</th><th scope="col">对照期</th><th scope="col">本期</th></tr></thead>
          <tbody>{source.metrics.map(row=><tr key={row.id}>
            <th scope="row"><button type="button" data-evidence-key={row.id} onClick={()=>navigate({source:source.id,metric:row.id})}>
              {row.label}<ChevronRight size={12} aria-hidden/>{row.detail&&<small>{row.detail}</small>}</button></th>
            <td data-period="对照期">{row.previous}</td><td data-period="本期">{row.current}</td></tr>)}</tbody>
        </table>:<p className={panel.empty}>{source.note}</p>}
        {source.links && source.links.length>0 && <details className={panel.notes}><summary>查看未完成任务的最后步骤</summary>
          <div className={panel.links}>{source.links.map(link=><Link key={link.href} href={link.href} target="_blank" rel="noreferrer">
            {link.label}<ArrowUpRight size={14}/></Link>)}</div></details>}
      </>}
    </>}
  </section>;
}

const numeric = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:2});
export function MeasuredTable({rows,input,onEdit,disabled}:{rows:B1Row[];input:B1MeasureInput;onEdit():void;disabled:boolean}) {
  const format=(value:number|null)=>value===null?"—":(input.estimated?"约 ":"")+numeric.format(value);
  return <section className={styles.measured} id={"b1-"+input.kind}>
    <div className={styles.tableHead}><div><h3>{input.kind==="staffing"?"订单与人力投入":"现金收付明细"}</h3>
      <p>{input.scope} · {input.estimated?"商家估算":"按经营者记录填报"}</p></div>
      <button type="button" className={styles.textButton} disabled={disabled} onClick={onEdit}>更正数据</button></div>
    <table><thead><tr><th>指标</th><th>上期同期</th><th>本期</th><th>变化量</th></tr></thead>
      <tbody>{rows.map(row=><tr key={row.label}><th scope="row">{row.label}<small>{row.unit}</small></th>
        <td>{format(row.previous)}</td><td>{format(row.current)}</td>
        <td>{row.current===null||row.previous===null?"—":format(Math.round((row.current-row.previous)*100)/100)}</td></tr>)}</tbody></table>
  </section>;
}
