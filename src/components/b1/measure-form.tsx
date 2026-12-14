/** B1 经营者补数。原始两期数据、估算标志与版本随同一次确认提交。 */
"use client";

import {useState, type ChangeEvent, type FormEvent} from "react";
import {Questionnaire} from "@shadcn/react/questionnaire";
import {Download, Upload} from "lucide-react";
import type {B1MeasureInput} from "@/domain/b1/diagnosis";
import styles from "./diagnosis.module.css";

const measures = {
  staffing: [
    {label:"已完成订单", unit:"单", step:"1"},
    {label:"前厅实际投入工时", unit:"小时", step:"0.01"},
  ],
  cash: [
    {label:"销售收款（退款前）", unit:"元", step:"0.01"},
    {label:"已支付退款", unit:"元", step:"0.01"},
    {label:"其他现金流入", unit:"元", step:"0.01"},
    {label:"其他付款（不含退款）", unit:"元", step:"0.01"},
  ],
};
interface Props {
  kind: B1MeasureInput["kind"]; saved: B1MeasureInput|null; endpoint: string; disabled: boolean;
  submitLabel?:string; submit(input:B1MeasureInput):void; skip():void;
}
export function MeasureForm({kind,saved,endpoint,disabled,submit,skip,submitLabel="确认并分析"}:Props) {
  const fields = measures[kind];
  const initial = (values?:number[]) => fields.map((_,i) => values?.[i]?.toString() ?? "");
  const [previous,setPrevious] = useState(()=>initial(saved?.previous));
  const [current,setCurrent] = useState(()=>initial(saved?.current));
  const [scope,setScope] = useState(saved?.scope || (kind==="staffing"?"午市":"全店"));
  const [importing,setImporting] = useState(false);
  const [status,setStatus] = useState("");
  const busy = disabled || importing;
  const submitForm = (event:FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!event.currentTarget.reportValidity()) return;
    const form = new FormData(event.currentTarget);
    const quality = form.get("quality");
    if (quality !== "actual" && quality !== "estimated") return;
    submit({kind, previous:previous.map(Number), current:current.map(Number), scope:scope.trim(),
      estimated:quality==="estimated", revision:saved?.revision ?? 0});
  };
  async function importFile(event:ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0]; input.value = "";
    if (!file) return;
    setImporting(true); setStatus("正在读取报表…");
    try {
      const data = new FormData(); data.set("file",file); data.set("kind",kind);
      const response = await fetch(endpoint+"/import",{method:"POST",body:data,cache:"no-store"});
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "报表导入失败。");
      if (![body.current,body.previous].every(values=>Array.isArray(values) && values.length===fields.length &&
        values.every(value=>typeof value==="number" && Number.isFinite(value)))) throw new Error("报表列与当前分析问题不匹配。");
      setCurrent(body.current.map(String)); setPrevious(body.previous.map(String));
      if (typeof body.scope==="string" && body.scope.trim()) setScope(body.scope);
      setStatus("已读入报表，请核对两期数值后确认。");
    } catch (error) {setStatus(error instanceof Error?error.message:"读取失败，请重试。");}
    finally {setImporting(false);}
  }
  return <Questionnaire.Root onSubmit={submitForm} noValidate={false} className={styles.form}>
    <div className={styles.formTools}>
      <label className={styles.field}><span>统计范围</span>
        <input required maxLength={64} value={scope} placeholder={kind==="staffing"?"如工作日午市":"如全店各支付渠道"}
          disabled={busy} onChange={e=>setScope(e.target.value)}/>
      </label>
      <div className={styles.fileTools}>
        <a href={endpoint+"/import?kind="+kind} download><Download size={14} aria-hidden/>下载模板</a>
        <label className={styles.file}><Upload size={14} aria-hidden/>导入报表
          <input type="file" accept=".csv,.xlsx" disabled={busy} onChange={importFile}/>
        </label>
      </div>
    </div>
    {status && <p role="status" className={styles.hint}>{status}</p>}
    <div className={styles.entryTable}>
      <div className={styles.entryHead}><span>指标</span><span>上期同期</span><span>本期</span></div>
      {fields.map(({label,unit,step},i)=><div className={styles.entryLine} key={label}>
        <span>{label}<small>{unit}</small></span>
        {(["previous","current"] as const).map(side=>{
          const values = side==="previous" ? previous : current;
          const setter = side==="previous" ? setPrevious : setCurrent;
          return <input key={side} type="number" min="0" required step={step} inputMode={step==="1"?"numeric":"decimal"}
            aria-label={(side==="previous"?"上期同期":"本期")+label} disabled={busy} value={values[i]}
            onChange={e=>setter(values.map((v,j)=>i===j?e.target.value:v))}/>;
        })}
      </div>)}
    </div>
    <Questionnaire.Item name="quality" required>
      <Questionnaire.Title className={styles.smallTitle}>数值来源</Questionnaire.Title>
      <Questionnaire.Choices className={styles.choices}>
        {([["actual","按记录填报"],["estimated","商家估算"]] as const).map(([value,label])=>
          <Questionnaire.Choice key={value} value={value} defaultChecked={value===(saved?.estimated?"estimated":"actual")} disabled={busy} className={styles.choice}>
            <Questionnaire.ChoiceInput/><Questionnaire.ChoiceLabel>{label}</Questionnaire.ChoiceLabel>
          </Questionnaire.Choice>)}
      </Questionnaire.Choices><Questionnaire.Error className={styles.error}>请选择数值来源。</Questionnaire.Error>
    </Questionnaire.Item>
    <div className={styles.actions}><Questionnaire.Submit disabled={busy} className="b-button-primary">{submitLabel}</Questionnaire.Submit>
      <button type="button" disabled={busy} className={styles.textButton} onClick={skip}>跳过补充</button></div>
  </Questionnaire.Root>;
}
