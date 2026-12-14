"use client";

import { useState } from "react";
import { Clapperboard, FilePenLine } from "lucide-react";
import { joinPlan, splitPlan, type PlanSection } from "./plan-sections";
import shared from "./studio.module.css";
import styles from "./generation.module.css";

function PlanCards({parts, onEdit}: {parts: PlanSection[]; onEdit?: (index: number, text: string) => void}) {
  const [editing, setEditing] = useState<number | null>(null);
  return <div className={styles.shots}>{parts.map((part, i) => {
    if (part.kind === "note") return part.text.trim() ? <details className={styles.template} key={i}>
      <summary>{i === 0 ? "素材与创作说明" : "全片提示"}</summary><p className={styles.planText}>{part.text}</p></details> : null;
    return <article className={styles.shot} aria-label={"镜头 " + part.number} key={i}>
      <div className={styles.sectionHeading}><h4>{part.heading.trim()}</h4>
        {onEdit && <button type="button" className={styles.editShot} onClick={() => setEditing(editing === i ? null : i)}>
          <FilePenLine size={13}/>{editing === i ? "收起" : "编辑镜头 " + part.number}</button>}</div>
      {onEdit && editing === i ? <label className={shared.field}>镜头 {part.number} 提示词
        <textarea rows={4} maxLength={20000} value={part.text} onChange={e => onEdit(i,e.target.value)}/></label> :
        <p className={styles.planText}>{part.text}</p>}
    </article>;
  })}</div>;
}

export function SavedPlan({plan}: {plan: string}) {
  const parts = splitPlan(plan);
  return <details className={styles.template}><summary>查看本次分镜</summary>
    {parts ? <PlanCards parts={parts}/> : <p className={styles.planText}>{plan}</p>}</details>;
}

export function ReviewPlan({initial, busy, onConfirm}: {initial: string; busy: boolean; onConfirm: (plan: string) => void}) {
  const [parts, setParts] = useState(() => splitPlan(initial));
  const [text, setText] = useState(initial);
  const [raw, setRaw] = useState(!parts);
  const plan = raw || !parts ? text : joinPlan(parts);
  const parsed = raw ? splitPlan(text) : parts;
  const valid = plan.length <= 20000 && !!plan.trim();
  function toggle() {
    if (raw) { setParts(parsed); setRaw(false); }
    else { setText(plan); setRaw(true); }
  }
  return <section className={styles.review} aria-label="分镜确认">
    <div className={styles.sectionHeading}><h3>导演分镜</h3>{parsed &&
      <button className={shared.button} type="button" onClick={toggle}><FilePenLine size={15}/>{raw ? "按镜头查看" : "编辑完整脚本"}</button>}</div>
    {raw || !parts ? <label className={shared.field}>分镜与拍摄提示
      <textarea rows={10} maxLength={20000} value={text} onChange={e => setText(e.target.value)}/></label> :
      <PlanCards parts={parts} onEdit={(index, value) => setParts(old => old && old.map((p,i) => i === index ? {...p, text:value} : p))}/>}
    {plan.length > 20000 && <p className={shared.error} role="alert">完整分镜最多 20000 字，请缩短后再生成。</p>}
    <button type="button" className={shared.primary} disabled={!valid || busy} onClick={() => onConfirm(plan)}>
      <Clapperboard size={16}/>确认分镜并生成</button>
  </section>;
}
