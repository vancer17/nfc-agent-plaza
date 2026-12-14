/** 将单轮正式报告与正文合并呈现，并复用已授权的预览和导出入口。 */
"use client";

import { useContext, useEffect, useRef, useState, type ComponentProps } from "react";
import { Download, ExternalLink, FileChartColumn, FileSpreadsheet, X } from "lucide-react";
import { ReportPreviewContext } from "./detail-pane";
import { Answer } from "./answer";
import styles from "./report-card.module.css";

interface Report {
  title:string; html:boolean; excel:boolean;
  paths?:string[]; fileName?:string; workbookPreview?:string;
}
function reportUrl(shopId:string,sessionId:string,turnId:string,answer:string) {
  const params=new URLSearchParams({sessionId,turnId});
  for(const match of answer.matchAll(/\]\(<?#artifact:([^) >\s]+)>?\)/g)){
    try {
      const path=decodeURIComponent(match[1]);
      if(/\.(html?|csv|xlsx)$/i.test(path) && path.length<=512 && params.toString().length<4500)params.append("ref",path);
    } catch { /* 损坏的历史引用可从已登记目录核对。 */ }
  }
  return "/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/chat/report?"+params;
}

export function AnswerWithReport({enableReport,...props}:ComponentProps<typeof Answer>&{enableReport:boolean}){
  const base=enableReport && props.sessionId && props.turnId?reportUrl(props.shopId,props.sessionId,props.turnId,props.text):"";
  const [data,setData]=useState<{url:string;report:Report|null;failed?:boolean}>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{
    if(!base)return;
    const controller=new AbortController();
    fetch(base,{signal:controller.signal,cache:"no-store"}).then(async res=>{
      if(!res.ok)throw new Error("report");
      const body=await res.json() as {report?:Report|null};
      if(!controller.signal.aborted)setData({url:base,report:body.report??null});
    }).catch(()=>{if(!controller.signal.aborted)setData({url:base,report:null,failed:true});});
    return ()=>controller.abort();
  },[base,retry]);
  const current=data?.url===base?data:undefined;
  return <><Answer {...props} reportPaths={base&&!current?undefined:current?.report?.paths??[]}/>
    {current?.failed&&<button type="button" className={styles.retry} onClick={()=>setRetry(n=>n+1)}>重新读取本轮报告</button>}
    {current?.report&&<ReportCard report={current.report} base={base}/>}</>;
}

function ReportCard({base,report}:{base:string;report:Report}) {
  const openPreview=useContext(ReportPreviewContext);
  const dialog=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false);
  const [downloads,setDownloads]=useState(false);
  useEffect(()=>{if(open && dialog.current && !dialog.current.open)dialog.current.showModal();},[open]);
  const fileName=report.fileName||report.title;
  const label=<><span className={styles.fileIcon}>{report.html?<FileChartColumn size={20}/>:<FileSpreadsheet size={20}/>}</span>
    <span className={styles.fileLabel}><strong title={fileName}>{fileName}</strong><small>{report.html?"HTML · 图文报告":"XLSX · 经营明细"}</small></span></>;
  return <section className={styles.card} aria-label="本轮经营报告">
    {report.html?<button type="button" className={styles.primary} aria-label={"查看图文报告："+fileName}
      onClick={()=>openPreview?openPreview({title:report.title,url:base,excel:report.excel}):setOpen(true)}>{label}</button>
      :<a className={styles.primary} href={report.workbookPreview??base+"&format=xlsx"} target={report.workbookPreview?"_blank":undefined}
        rel="noreferrer" download={report.workbookPreview?undefined:true} aria-label={(report.workbookPreview?"预览 ":"下载 ")+fileName}>{label}</a>}
    <button type="button" className={styles.exportButton} aria-label="报告下载选项" title="下载报告" aria-expanded={downloads} onClick={()=>setDownloads(!downloads)}><Download size={16} aria-hidden/></button>
    {downloads&&<div className={styles.exports}>{report.html&&<a href={base+"&format=pdf"} download>下载 PDF</a>}
        {report.excel&&<a href={base+"&format=xlsx"} download>下载 Excel 明细</a>}
        {report.html&&<a href={base+"&format=docx"} download>下载 Word</a>}</div>}
    {open&&<dialog ref={dialog} className={styles.preview} aria-label="图文报告预览" onClose={()=>setOpen(false)}>
      <header><strong>{report.title}</strong>
        <a href={base+"&format=html"} target="_blank" rel="noreferrer" aria-label="在新页面查看"><ExternalLink size={17}/></a>
        <button type="button" autoFocus aria-label="关闭报告预览" onClick={()=>dialog.current?.close()}><X size={19}/></button></header>
      <iframe title={report.title} src={base+"&format=html"} sandbox="allow-scripts" referrerPolicy="no-referrer"/></dialog>}
  </section>;
}