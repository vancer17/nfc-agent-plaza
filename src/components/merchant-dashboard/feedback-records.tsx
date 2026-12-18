/** 顾客反馈流和同一条记录的详情，使用提交时的对象及事实快照。 */
"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { ChevronRight, MessageSquareReply, Star, X } from "lucide-react";
import type { StoreFeedback } from "@/server/shops/activity";
import styles from "./dashboard.module.css";

type FeedbackRow = StoreFeedback & { displayTime: string };

/** 在摘要和详情中用相同的类型名称、评分及提交时间标识反馈。 */
function FeedbackMeta({ row }: { row: FeedbackRow }) {
  const internal = row.score < 3;
  return <div className={styles.meta}>
    <span className={styles.kind} data-internal={internal}>{internal ? "内部反馈" : "已确认草稿"}</span>
    <strong className={styles.score}><Star size={14} aria-hidden="true" />{row.score} 星</strong>
    <time dateTime={row.submitted}>{row.displayTime}</time>
  </div>;
}

/** 列表直接显示正文摘要，只在读者展开时挂载该次反馈的完整记录。 */
export function FeedbackRecords({ feedbacks, canReply = true }: { feedbacks: FeedbackRow[]; canReply?: boolean }) {
  const [selected, setSelected] = useState<FeedbackRow | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  function showDetails(row: FeedbackRow) {
    setSelected(row);
    dialog.current?.showModal();
  }

  return <>
    {feedbacks.map((row) => <article key={row.feedbackId} className={styles.record}>
      <FeedbackMeta row={row} />
      <p className={styles.excerpt}>{row.text}</p>
      <div className={styles.recordFoot}>
        <span>{row.shopName} · {row.pointLabel}</span>
        <div className={styles.recordActions}>
          {canReply && row.score < 3 && <Link className={styles.replyLink} href={"/agents/review-reply?" + new URLSearchParams({ shop: row.shopId, feedback: row.feedbackId })}>
            <MessageSquareReply size={14} aria-hidden="true" />起草回复
          </Link>}
          <button type="button" aria-haspopup="dialog" onClick={() => showDetails(row)}>
            查看详情<ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>)}
    <dialog ref={dialog} aria-label="反馈详情" className={styles.drawer} onClose={() => setSelected(null)}
      onClick={(event) => { if (event.target === event.currentTarget) dialog.current?.close(); }}>
      <div className={styles.drawerSheet}>
        <div className={styles.drawerHead}><h2>反馈详情</h2>
          <button className="b-icon-button" type="button" aria-label="关闭反馈详情"
            onClick={() => dialog.current?.close()}><X size={18} aria-hidden="true" /></button>
        </div>
        {selected && <div className={styles.drawerBody}>
          <FeedbackMeta row={selected} />
          <h3>{selected.score < 3 ? "顾客反馈原文" : "顾客确认的草稿"}</h3>
          <p className={styles.fullText}>{selected.text}</p>
          <h3>提交记录</h3>
          <dl>
            <dt>门店</dt><dd>{selected.shopName}</dd>
            <dt>点位</dt><dd>{selected.pointLabel}</dd>
            {selected.itemName && <><dt>评价对象</dt><dd>{selected.itemName}</dd></>}
            {selected.facts.length > 0 && <><dt>所选事实</dt><dd><ul>
              {selected.facts.map(fact => <li key={fact.id}>{fact.dimension && <span>{fact.dimension} · </span>}{fact.label}</li>)}
            </ul></dd></>}
          </dl>
          {canReply && selected.score < 3 && <Link className={styles.drawerReply} href={"/agents/review-reply?" + new URLSearchParams({ shop: selected.shopId, feedback: selected.feedbackId })}>
            <MessageSquareReply size={16} aria-hidden="true" />起草回复
          </Link>}
        </div>}
      </div>
    </dialog>
  </>;
}
