/** 顾客反馈流和同一条记录的详情，使用提交时的对象及事实快照。 */
"use client";

import { useState } from "react";
import Link from "next/link";
import { ChevronRight, MessageSquareReply, Star } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import type { StoreFeedback } from "@/server/shops/activity";
import styles from "./dashboard.module.css";

/** 反馈快照的时间由服务端按页面时区预先格式化。 */
type FeedbackRow = StoreFeedback & { displayTime: string };

/** 内部反馈才可起草回复，列表与详情共用原始反馈和门店标识。 */
function ReplyLink({ row, className }: { row: FeedbackRow; className: string }) {
  if (row.score >= 3) return null;
  return <Link className={className} href={"/agents/review-reply?" + new URLSearchParams({ shop: row.shopId, feedback: row.feedbackId })}>
    <MessageSquareReply size={15} aria-hidden="true" />起草回复
  </Link>;
}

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
export function FeedbackRecords({ feedbacks }: { feedbacks: FeedbackRow[] }) {
  const [selected, setSelected] = useState<FeedbackRow | null>(null);

  return <>
    {feedbacks.map(/** 列表只展示摘要及当前记录适用的操作。 */ (row) => <article key={row.feedbackId} className={styles.record}>
      <FeedbackMeta row={row} />
      <p className={styles.excerpt}>{row.text}</p>
      <div className={styles.recordFoot}>
        <span>{row.shopName} · {row.pointLabel}</span>
        <div className={styles.recordActions}>
          <ReplyLink row={row} className={styles.replyLink} />
          <button type="button" aria-haspopup="dialog" onClick={/** 将列表中的快照交给详情抽屉。 */ () => setSelected(row)}>
            查看详情<ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>)}
    {selected && <EditorDrawer title="反馈详情" closeLabel="关闭反馈详情"
      onDismiss={/** 关闭详情时解除当前选择。 */ () => setSelected(null)}>
      <div className={styles.drawerBody}>
        <FeedbackMeta row={selected} />
        <h3>{selected.score < 3 ? "顾客反馈原文" : "顾客确认的草稿"}</h3>
        <p className={styles.fullText}>{selected.text}</p>
        <h3>提交记录</h3>
        <dl>
          <dt>门店</dt><dd>{selected.shopName}</dd>
          <dt>点位</dt><dd>{selected.pointLabel}</dd>
          {selected.itemName && <><dt>评价项目</dt><dd>{selected.itemName}</dd></>}
          {selected.facts.length > 0 && <><dt>所选标签</dt><dd><ul>
            {selected.facts.map(/** 展示提交时的维度和选项原文。 */ fact =>
              <li key={fact.id}>{fact.dimension && <span>{fact.dimension} · </span>}{fact.label}</li>)}
          </ul></dd></>}
        </dl>
        <ReplyLink row={selected} className={styles.drawerReply} />
      </div>
    </EditorDrawer>}
  </>;
}
