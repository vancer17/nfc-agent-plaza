/** 分机位展示实际记录。变化仅用两周都完整记录的时段计算，不合并不同区域或出入口。 */
import {useState} from "react";
import type {B1Evidence} from "@/domain/b1/evidence";
import type {TrafficSeries} from "@/domain/b1/traffic";
import {formatPersonMinutes,trafficMessage,trafficQuality} from "@/domain/traffic-display";
import panel from "./evidence-panel.module.css";

const decimal = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:2});
const show = (n:number,unit="") => (n>0&&n<.01?"<0.01":decimal.format(n))+unit;
const flow = [
  {key:"entries",title:"进店人次"},
  {key:"exits",title:"离店人次"},
] as const;
const occupancy = [
  {key:"personMinutes",title:"累计停留"},
  {key:"meanPeople",title:"平均人数"},
  {key:"occupiedPercent",title:"有人率"},
] as const;
type Metric = (typeof flow[number] | typeof occupancy[number])["key"];

function value(metric:Metric,n:number|null,difference=false) {
  if (n===null) return "—";
  if (metric==="personMinutes") return formatPersonMinutes(n);
  if (metric==="occupiedPercent") return show(n,difference?" 个百分点":"%");
  return show(n,metric==="meanPeople"?" 人":"");
}

function change(pair:TrafficSeries["matched"],metric:Metric) {
  if (!pair) return null;
  const current=pair.current[metric], previous=pair.previous[metric];
  if (current===null || previous===null) return null;
  const diff=current-previous;
  return <small>{Math.abs(diff)<1e-8?"持平":(diff>0?"增加 ":"减少 ")+value(metric,Math.abs(diff),true)}</small>;
}

function comparable(s:TrafficSeries) {
  const pair=s.matched;
  if (!pair || trafficQuality(pair.current)!=="ok" || trafficQuality(pair.previous)!=="ok") return;
  if (s.area===null && (trafficQuality(s.current)!=="ok" || trafficQuality(s.previous)!=="ok")) return;
  return pair;
}

/** 仅在同名时加上机位，名称仍相同的行追加列表序号，不向页面传递内部键作名称。 */
function buildRows(series:TrafficSeries[]) {
  const counts=new Map<string,number>(),used=new Set<string>();
  for (const s of series) if (s.area!==null) counts.set(s.label,(counts.get(s.label)??0)+1);
  return series.map(s=>{
    const base=s.area===null?(s.cameraName||"出入口"):
      s.cameraName && counts.get(s.label)!>1?s.cameraName+" · "+s.label:s.label;
    let name=base;
    for (let n=2;used.has(name);n++) name=base+"（"+n+"）";
    used.add(name);
    return {name,series:s,pair:comparable(s)};
  });
}
type Row = ReturnType<typeof buildRows>[number];

function Results({rows,gate}:{rows:Row[];gate:boolean}) {
  const columns=gate?flow:occupancy;
  if (!rows.length) return null;
  return <table className={panel.traffic}>
    <caption>{gate?"出入口":"区域表现"}</caption>
    <thead><tr><th scope="col">{gate?"摄像头":"区域"}</th>
      {columns.map(c=><th key={c.key} scope="col">{c.title}</th>)}</tr></thead>
    <tbody>{rows.map(({series:s,name,pair})=>{
      const status=trafficQuality(s.current);
      return <tr key={name}><th scope="row">{name}</th>
        {status==="unreliable" || status==="empty" ?
          <td colSpan={columns.length} className={panel.unavailable}>{status==="empty"?"—":trafficMessage(status)}</td>:
          columns.map(c=><td key={c.key} data-period={c.title}>
            {value(c.key,s.current[c.key])}{change(pair,c.key)}
          </td>)}
      </tr>;
    })}</tbody>
  </table>;
}

function Trends({rows}:{rows:Row[]}) {
  const [selected,setSelected]=useState("");
  const available=rows.filter(({series:s})=>s.hours.length && s.current.validSeconds>0 && trafficQuality(s.current)!=="unreliable");
  const selectedRow=available.find(row=>row.name===selected)??available[0];
  if (!selectedRow) return null;
  const {series:s,name}=selectedRow;
  const columns=s.area===null?flow:occupancy.slice(1);
  return <details className={panel.trends}>
    <summary>查看分时趋势</summary>
    {available.length>1 && <select aria-label="分时对象" value={name} onChange={e=>setSelected(e.target.value)}>
      {available.map(row=><option key={row.name} value={row.name}>
        {row.name}{row.series.area===null?" · 出入口":""}
      </option>)}
    </select>}
    <table className={panel.table} aria-label={name+"分时趋势"}>
      {rows.length>1 && available.length===1 && <caption>{name}</caption>}
      <thead><tr><th scope="col">每天同一时段</th>
        {columns.map(c=><th key={c.key} scope="col">{c.title}</th>)}</tr></thead>
      <tbody>{s.hours.map(({hour,metrics:m})=>{
        const status=trafficQuality(m);
        const usable=status!=="unreliable"&&status!=="empty";
        return <tr key={hour}><th scope="row">{String(hour).padStart(2,"0")}:00 – {String(hour+1).padStart(2,"0")}:00</th>
          {columns.map(c=><td key={c.key} data-period={c.title}>{usable?value(c.key,m[c.key]):"—"}</td>)}
        </tr>;
      })}</tbody>
    </table>
  </details>;
}

export function TrafficEvidencePanel({evidence}:{evidence:B1Evidence}) {
  const {traffic}=evidence;
  if (!traffic) return <p className={panel.cover}>本店尚未启用客流分析。</p>;
  if (traffic.status==="unavailable") return <p className={panel.cover}>暂时无法读取门店客流，请稍后重试。</p>;
  const {series}=traffic;
  if (!series.some(s=>s.current.validSeconds>0)) {
    return <p className={panel.notes}>暂无客流数据。启用分析后每五分钟更新一次。</p>;
  }
  const rows=buildRows(series);
  const mixed=series.some(({area,current:m})=>area===null&&m.uncertain&&trafficQuality(m)!=="unreliable");
  const collecting=series.some(s=>trafficQuality(s.current)==="collecting");
  const interrupted=series.some(s=>s.current.interrupted);
  const comparison=rows.some(row=>row.pair);
  return <section className={panel.panel} aria-label="门店客流依据">
    <Results gate rows={rows.filter(({series:s})=>s.area===null)}/>
    <Results gate={false} rows={rows.filter(({series:s})=>s.area!==null)}/>
    {(mixed||interrupted||collecting)&&<p className={panel.warning}>
      {mixed&&"仅统计方向已确认的进出。"}
      {interrupted&&trafficMessage("partial")+"。"}
      {collecting&&trafficMessage("collecting")+"。"}
    </p>}
    <p className={panel.notes}>仅统计有记录的时段。{comparison?"变化仅比较两周均有完整记录的相同时段。":"暂无可比较的同期数据。"}</p>
    <Trends rows={rows}/>
  </section>;
}
