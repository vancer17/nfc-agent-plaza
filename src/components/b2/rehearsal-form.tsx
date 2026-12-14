/** 预演只需评价即可起草，补充情况可选，模拟材料不写入真实顾客反馈。 */
"use client";

import { useState, type FormEvent } from "react";
import { ArrowRight, FlaskConical } from "lucide-react";
import type { B2CreateTaskInput } from "@/domain/b2/schema";
import styles from "./workspace.module.css";

type Scenario = Extract<B2CreateTaskInput, { mode: "rehearsal" }>["scenario"];

/** 样例仅向可编辑预演表单填入评价，不给门店编造已发生的事件。 */
const samples = [
  { label: "等待与服务", text: "东西味道不错，就是等了四十分钟，催了两次才上，希望下次能快一些。", score: 3 },
  { label: "规则与价格", text: "结账时才知道有一项额外费用，点单的时候没有解释清楚，感觉很不舒服。", score: 2 },
  { label: "好评中的建议", text: "整体体验不错，工作人员也热情。就是现场有点吵，想安静聊一会儿比较难。", score: 5 },
] as const;

/** 填入评价后一次创建并起草，用户可以稍后继续补充或修改。 */
export function RehearsalForm({ busy, onCreate }: {
  busy: boolean; onCreate: (scenario: Scenario) => Promise<void>;
}) {
  const [scenario, setScenario] = useState<Scenario>({
    text: "", score: null, verifiedFacts: "", authorizedActions: "", completedActions: "",
  });
  const [error, setError] = useState("");
  function field<K extends keyof Scenario>(key: K, value: Scenario[K]): void {
    setScenario(current => ({ ...current, [key]: value }));
  }
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault(); setError("");
    if (scenario.text.trim().length < 3) { setError("请先填写要练习回应的评价内容。"); return; }
    try { await onCreate(scenario); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "暂时无法创建预演。"); }
  }
  return <section className={styles.preflight} aria-label="新建场景预演">
    <div>
      <div className={styles.preflightIntro}>
        <span className={styles.preflightTag}><FlaskConical size={14} aria-hidden />场景预演</span>
        <h2>放入一条评价，直接试试回复</h2>
        <p>只填写评价即可生成回复。已有情况可以顺手补充，生成后也能直接编辑或调整说法。</p>
      </div>
      <form onSubmit={event => { void submit(event); }} className={styles.formGrid}>
        <label className={styles.field + " " + styles.formFull}>
          <span>模拟评价</span>
          <textarea value={scenario.text} maxLength={4000} rows={4} required minLength={3}
            placeholder="例如：顾客具体遇到了什么，表达了哪些不满或建议？"
            onChange={event => field("text", event.target.value)} disabled={busy} />
        </label>
        <div className={styles.formFull}>
          <div className={styles.sampleButtons} aria-label="可编辑的模拟评价示例">
            {samples.map(sample => <button key={sample.label} type="button" disabled={busy}
              onClick={() => setScenario({ ...scenario, text: sample.text, score: sample.score })}>
              填入示例：{sample.label}
            </button>)}
          </div>
        </div>
        <label className={styles.field}>
          <span>模拟评分</span>
          <select value={scenario.score ?? ""} onChange={event => field("score", event.target.value ? Number(event.target.value) : null)} disabled={busy}>
            <option value="">没有评分</option>{[1, 2, 3, 4, 5].map(score => <option value={score} key={score}>{score} 星</option>)}
          </select>
        </label>
        <div />
        <label className={styles.field + " " + styles.formFull}>
          <span>补充情况（可选）</span>
          <textarea value={scenario.verifiedFacts} onChange={event => field("verifiedFacts", event.target.value)}
            maxLength={4000} rows={2} disabled={busy} placeholder="例如：这条评价说的是中午的结账排队。没有补充也可以直接生成。" />
        </label>
        {error && <p className={styles.notice + " " + styles.error + " " + styles.formFull} role="alert">{error}</p>}
        <div className={styles.formActions + " " + styles.formFull}>
          <button className={styles.primary} type="submit" disabled={busy || scenario.text.trim().length < 3}>
            {busy ? "正在创建…" : "生成预演回复"}<ArrowRight size={15} aria-hidden />
          </button>
        </div>
      </form>
      <p className={styles.rehearsalNotice}>模拟评价仅保存在预演记录中，不计入真实反馈和经营统计。</p>
    </div>
  </section>;
}
