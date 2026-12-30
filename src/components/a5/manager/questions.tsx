/** 小禾的常见问答。弹窗只编辑一组内容，点击完成后才合并到接待表单。 */
"use client";

import { useState, type ReactElement } from "react";
import { MessageCircle, Plus, Trash2 } from "lucide-react";
import { useModal } from "@/components/merchant-shell/use-modal";
import type { A5Profile } from "@/domain/a5/types";
import dialog from "@/components/merchant-shell/dialogs.module.css";
import field from "@/components/shops/stores.module.css";
import styles from "./manager.module.css";

/** 单条问答使用接待资料的字段定义。 */
type Question = A5Profile["faqs"][number];

/** 根据传入记录决定新增或编辑，取消与 Esc 均丢弃本次弹窗中的输入。 */
function QuestionEditor({ current, complete, cancel }: {
  current?: Question; complete: (faq: Question) => void; cancel: () => void;
}): ReactElement {
  const ref = useModal();
  const title = current ? "编辑问答" : "添加问答";
  const [question, setQuestion] = useState(current?.question ?? "");
  const [answer, setAnswer] = useState(current?.answer ?? "");
  return <dialog ref={ref} className={dialog.confirm} aria-label={title} onCancel={cancel}>
    <form onSubmit={/** 只提交成对填写的问答。 */ event => {
      event.preventDefault();
      if (question.trim() && answer.trim()) complete({ question: question.trim(), answer: answer.trim() });
    }}>
      <h2>{title}</h2>
      <div className={dialog.body}>
        <label className={field.field}>顾客的问题
          <input required maxLength={120} placeholder="例如，附近可以停车吗？" value={question}
            onChange={/** 暂存提问。 */ event => setQuestion(event.target.value)} />
        </label>
        <label className={field.field}>小禾的回答
          <textarea required rows={4} maxLength={500} placeholder="填写本店的实际情况" value={answer}
            onChange={/** 暂存回答。 */ event => setAnswer(event.target.value)} />
        </label>
      </div>
      <div className={dialog.foot}>
        <button type="button" className="b-button-secondary" onClick={cancel}>取消</button>
        <button type="submit" className="b-button-primary" disabled={!question.trim() || !answer.trim()}>完成</button>
      </div>
    </form>
  </dialog>;
}

/** 展示问题列表，保留商家录入顺序，新增问答始终追加到末尾。 */
export function Questions({ faqs, change }: {
  faqs: A5Profile["faqs"]; change: (faqs: A5Profile["faqs"]) => void;
}): ReactElement {
  const [index, setIndex] = useState<number>();
  return <section className={field.section}>
    <div className={styles.line}>
      <h2>常见问题</h2>
      <button type="button" className={field.textAction} disabled={faqs.length >= 30} aria-haspopup="dialog"
        onClick={/** 在末尾新建。 */ () => setIndex(faqs.length)}>
        <Plus size={16} aria-hidden="true" />添加问答
      </button>
    </div>
    {faqs.length === 0 && <p className={field.hint}>可补充停车、退换等顾客经常问到的问题。</p>}
    {faqs.map(/** 按问题定位本次要编辑或移除的记录。 */ (faq, i) =>
      <div className={styles.question} key={i}>
        <button type="button" aria-haspopup="dialog" onClick={/** 按现有位置编辑。 */ () => setIndex(i)}>
          <MessageCircle size={16} aria-hidden="true" />{faq.question}
        </button>
        <button type="button" className={field.iconBtn} aria-label={"删除问答 " + (i + 1)}
          onClick={/** 只从当前表单中移除该行。 */ () => change(faqs.toSpliced(i, 1))}>
          <Trash2 size={16} aria-hidden="true" />
        </button>
      </div>)}
    {index !== undefined && <QuestionEditor current={faqs[index]}
      cancel={/** 保持原列表。 */ () => setIndex(undefined)}
      complete={/** 替换原记录或在末尾插入新问答。 */ faq => {
        change(faqs.toSpliced(index, 1, faq));
        setIndex(undefined);
      }} />}
  </section>;
}
