/** 会话中导入的评价样本，展示覆盖范围并允许回到每条记录的原文。 */
"use client";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { ReviewEvidence, ReviewPage } from "@/domain/b1/reviews";
import styles from "./review-evidence.module.css";

interface Filters {q:string;source:string;from:string;to:string}
const all:Filters={q:"",source:"",from:"",to:""};

export function ReviewEvidenceView({item}:{item:ReviewEvidence}) {
  const [open,setOpen]=useState(false);
  const [draft,setDraft]=useState<Filters>(all),[applied,setApplied]=useState<Filters>(all);
  const [results,setResults]=useState<ReviewPage|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const sourceList=useId();
  const request=useRef<AbortController|null>(null);
  useEffect(()=>()=>request.current?.abort(),[]);
  async function search(filters:Filters,page:number) {
    request.current?.abort();
    const controller=new AbortController();request.current=controller;
    setApplied(filters);setBusy(true);setError("");setResults(null);
    try {
      const url=new URL(item.url,window.location.origin);
      for (const [key,value] of Object.entries(filters)) if(value) url.searchParams.set(key,value);
      url.searchParams.set("page",String(page));
      const response=await fetch(url,{signal:controller.signal,cache:"no-store"});
      const body=await response.json();
      if (!response.ok) throw new Error(body.error||"暂时无法读取评价。");
      if (!controller.signal.aborted) setResults(body as ReviewPage);
    } catch(e) {
      if (!controller.signal.aborted) setError(e instanceof Error?e.message:"评价读取失败。");
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  function submit(event:FormEvent) {event.preventDefault();void search(draft,1);}
  const set=(key:keyof Filters,value:string)=>setDraft(prev=>({...prev,[key]:value}));
  const exclusions=[item.duplicates&&("合并 "+item.duplicates+" 行重复编号"),item.draft&&("排除 "+item.draft+" 条草稿"),
    item.otherStore&&("排除 "+item.otherStore+" 行其他或无法匹配门店的记录"),item.omitted&&("排除 "+item.omitted+" 行无正文及有效评分的记录")].filter(Boolean);
  return <div className={styles.view}>
    <p className={styles.file}>{item.fileName}</p>
    <p>{item.shopName} · 商家导入{item.namedStore?"":"（表内未标注店名）"}</p>
    <dl className={styles.metrics}><div><dt>评价记录</dt><dd>{item.total}</dd></div>
      <div><dt>含原文</dt><dd>{item.written}</dd></div>
      <div><dt>仅星级</dt><dd>{item.total-item.written}</dd></div></dl>
    <p className={styles.meta}>{item.start?("有日期的记录覆盖 "+item.start+(item.end!==item.start?" 至 "+item.end:"")):"表内没有可识别的评价日期"}
      {item.dated>0 && item.dated<item.total?" · "+(item.total-item.dated)+" 条日期未知":""}</p>
    <p className={styles.meta}>{item.sources.map(s=>s.name+" "+s.count+" 条").join(" · ")}{item.additionalSources>0?" · 另有 "+item.additionalSources+" 个来源":""}</p>
    {!!exclusions.length&&<p className={styles.meta}>{exclusions.join("，")}</p>}
    {item.anonymousRows>0&&<p className={styles.meta}>{item.anonymousRows} 行缺少平台评价编号，按文件行计入。</p>}
    <button type="button" className={styles.link} aria-expanded={open} onClick={()=>{
      if (!open && !results && !busy) void search(applied,1);
      setOpen(!open);
    }}>{open?"收起评价原文":"查看或检索原文"}</button>
    {open&&<section aria-label="评价原文" className={styles.records}>
      <form onSubmit={submit} className={styles.form}>
        <label>查找原文或评价引用<input maxLength={240} value={draft.q} onChange={e=>set("q",e.target.value)} placeholder="例如 导航，或粘贴回答中的评价引用"/></label>
        {item.additionalSources>0?<label>来源<input maxLength={80} list={sourceList} value={draft.source} placeholder="输入来源，留空表示全部" onChange={e=>set("source",e.target.value)} />
          <datalist id={sourceList}>{item.sources.map(s=><option key={s.name} value={s.name}/>)}</datalist></label>
          :item.sources.length>1&&<label>来源<select value={draft.source} onChange={e=>set("source",e.target.value)}><option value="">全部来源</option>
          {item.sources.map(s=><option key={s.name} value={s.name}>{s.name}</option>)}</select></label>}
        <div className={styles.range}><label>开始日期<input type="date" value={draft.from} onChange={e=>set("from",e.target.value)} /></label>
          <label>结束日期<input type="date" min={draft.from||undefined} value={draft.to} onChange={e=>set("to",e.target.value)} /></label></div>
        <button type="submit" className={styles.link} disabled={busy}>查询记录</button>
      </form>
      {busy&&<p role="status">正在读取评价…</p>}{error&&<p role="alert">{error}</p>}
      {results&&<><p className={styles.meta}>匹配 {results.total} 条记录</p>
        <ul>{results.rows.map(row=><li key={row.ref}>
          <span>{row.source} · {row.channel} · {row.date??"日期未知"}{row.stars!==null?" · "+row.stars+" 星":""}</span>
          <p>{row.text||"这条记录只有星级"}</p><code>{row.ref}</code></li>)}</ul>
        {results.total>results.pageSize&&<nav aria-label="评价原文分页">
          <button type="button" disabled={results.page===1} onClick={()=>void search(applied,results.page-1)}>上一页</button>
          <span>{results.page} / {Math.ceil(results.total/results.pageSize)}</span>
          <button type="button" disabled={results.page*results.pageSize>=results.total} onClick={()=>void search(applied,results.page+1)}>下一页</button>
        </nav>}</>}
    </section>}
  </div>;
}
