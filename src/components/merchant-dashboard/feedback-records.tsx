/** 顾客反馈流和同一条记录的详情，使用提交时的对象及事实快照。 */
"use client";

import { useEffect, useState, type ReactElement } from "react";
import Link from "next/link";
import { feedbackKind } from "@/domain/a1/feedback-kind";
import { useRouter } from "next/navigation";
import { ChevronRight, MessageSquareReply, Star } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import type { StoreFeedback } from "@/server/shops/activity";
import type { B2Status } from "@/domain/b2/schema";
import styles from "./dashboard.module.css";

/** 反馈快照的时间由服务端按页面时区预先格式化。 */
type FeedbackRow = StoreFeedback & { displayTime: string; replyStatus?: B2Status };

/** 入口指向同一条反馈，动作名称只反映实际任务状态。 */
const replyLabels = {
  /** 尚无可用草稿。 */
  pending: "起草回复",
  /** 自动起草等待处理。 */
  queued: "查看进度",
  /** 正在起草或改写。 */
  running: "查看进度",
  /** 上次起草未完成。 */
  failed: "重试起草",
  /** 包括需要商家单独核实的草稿。 */
  ready: "确认回复",
  /** 已采用但不意味着已发送。 */
  adopted: "查看回复",
  /** 已跳过的反馈仍可在历史中查看。 */
  skipped: "查看回复",
  /** 商家已登记人工回复。 */
  replied: "查看回复",
} satisfies Record<B2Status, string>;

/** 全部已提交反馈均可起草回复，列表与详情共用原始反馈和门店标识。 */
function ReplyLink({ row, className }: { row: FeedbackRow; className: string }): ReactElement {
  return <Link className={className} href={"/agents/review-reply?" + new URLSearchParams({ shop: row.shopId, feedback: row.feedbackId })}>
    <MessageSquareReply size={15} aria-hidden="true" />{replyLabels[row.replyStatus ?? "pending"]}
  </Link>;
}

/** 在摘要和详情中用相同的类型名称、评分及提交时间标识反馈。 */
function FeedbackMeta({ row }: { row: FeedbackRow }) {
  const internal = feedbackKind(row) === "original";
  return <div className={styles.meta}>
    <span className={styles.kind} data-internal={internal}>{internal ? "顾客原文" : "已确认草稿"}</span>
    <strong className={styles.score}><Star size={14} aria-hidden="true" />{row.score} 星</strong>
    <time dateTime={row.submitted}>{row.displayTime}</time>
  </div>;
}

/** 列表直接显示正文摘要，只在读者展开时挂载该次反馈的完整记录。 */
export function FeedbackRecords({ feedbacks }: { feedbacks: FeedbackRow[] }): ReactElement {
  const router = useRouter();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = feedbacks.find(/** 刷新进度后，详情与摘要继续使用同一记录。 */ row => row.feedbackId === selectedId);
  const generating = feedbacks.some(/** 仅在列表中确有起草任务时自动检查进展。 */ row =>
    row.replyStatus === "queued" || row.replyStatus === "running");
  useEffect(/** 排队或起草期间按需刷新，离开页面后停止。 */ () => {
    if (!generating) return;
    /** 按最近一次服务端结果调度下一次检查，隐藏标签页恢复时再读取。 */
    function refresh(): void {
      if (document.hidden) return;
      router.refresh();
      window.dispatchEvent(new Event("b2:tasks-changed"));
    }
    const timer = window.setTimeout(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return /** 避免切店后继续触发上一范围的刷新。 */ () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [generating, feedbacks, router]);

  return <>
    {feedbacks.map(/** 列表只展示摘要及当前记录适用的操作。 */ (row) => <article key={row.feedbackId} className={styles.record}>
      <FeedbackMeta row={row} />
      <p className={styles.excerpt}>{row.text}</p>
      <div className={styles.recordFoot}>
        <span>{row.shopName} · {row.pointLabel}</span>
        <div className={styles.recordActions}>
          <ReplyLink row={row} className={styles.replyLink} />
          <button type="button" aria-haspopup="dialog" onClick={/** 从列表打开对应详情。 */ () => setSelectedId(row.feedbackId)}>
            查看详情<ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>)}
    {selected && <EditorDrawer title="反馈详情" closeLabel="关闭反馈详情"
      onDismiss={/** 关闭详情时解除当前选择。 */ () => setSelectedId(null)}>
      <div className={styles.drawerBody}>
        <FeedbackMeta row={selected} />
        <h3>{feedbackKind(selected) === "original" ? "顾客反馈原文" : "顾客确认的草稿"}</h3>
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
