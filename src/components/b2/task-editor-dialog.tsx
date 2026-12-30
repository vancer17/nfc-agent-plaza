/** B2 单条评价的按需操作。原生模态框复用工作台的焦点管理，表单内容不进入 AI 写作请求。 */
"use client";

import { useId, useState, type ChangeEvent, type MouseEvent, type ReactElement, type ReactNode, type SyntheticEvent } from "react";
import { X } from "lucide-react";
import { useModal } from "@/components/merchant-shell/use-modal";
import type { B2HandlingStatus, B2Task } from "@/domain/b2/schema";
import styles from "./task-editor.module.css";

/** 商家明示的实际回复和跟进状态分开提交，由编辑器在保存队列里附上最新版本。 */
export type RecordAction =
  | { action: "mark_replied"; repliedDraft: string }
  | { action: "set_handling"; handlingStatus: B2HandlingStatus; handlingNote: string };

/** 只读菜单和历史无需确认按钮。发起写入后，提交与取消同时锁定至回执到达。 */
interface TaskDialogProps {
  title: string;
  children: ReactNode;
  locked?: boolean;
  error?: string;
  confirmLabel?: string;
  onConfirm?: () => void;
  onDismiss: () => void;
}

/** 通过共享的原生模态框生命周期管理 Esc 与焦点归还。 */
export function TaskDialog({
  title, children, locked, error, confirmLabel, onConfirm, onDismiss,
}: TaskDialogProps): ReactElement {
  const ref = useModal(), id = useId();
  return <dialog ref={ref} aria-labelledby={id} className={styles.dialog}
    onCancel={/** Esc 不得连带关闭详情或放弃在途写入。 */ (event: SyntheticEvent<HTMLDialogElement>): void => {
      event.preventDefault();
      event.stopPropagation();
      if (!locked) onDismiss();
    }}
    onClick={/** 在只读界面的遮罩上点击可返回。 */ (event: MouseEvent<HTMLDialogElement>): void => {
      if (event.target === ref.current && !onConfirm && !locked) onDismiss();
    }}>
    <header>
      <h2 id={id}>{title}</h2>
      <button type="button" disabled={locked} aria-label="关闭" onClick={onDismiss}><X size={18} aria-hidden="true" /></button>
    </header>
    <div className={styles.dialogBody}>
      {children}
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </div>
    {onConfirm && <footer>
      <button className={styles.secondary} type="button" onClick={onDismiss} disabled={locked}>取消</button>
      <button className={styles.primary} type="button" onClick={onConfirm} disabled={locked}>{confirmLabel}</button>
    </footer>}
  </dialog>;
}

/** 打开时保存当时看到的正文与备注，外部任务刷新不能替换正在填写的记录。 */
interface RecordDialogProps {
  kind: "actual" | "memo";
  task: B2Task;
  draft: string;
  locked: boolean;
  error?: string;
  onSave: (record: RecordAction) => void;
  onDismiss: () => void;
}

/** 商家只填写一段文字，备注状态由文字和明确勾选共同决定。 */
export function RecordDialog({ kind, task, draft, locked, error, onSave, onDismiss }: RecordDialogProps): ReactElement {
  const actual = kind === "actual";
  const [text, setText] = useState(actual ? draft : task.handlingNote);
  const [closed, setClosed] = useState(task.handlingStatus === "resolved");
  const [hint, setHint] = useState("");
  /** 实发必须有正文，关闭跟进必须有处理说明。取消勾选后按有无备注恢复处理状态。 */
  function submit(): void {
    const value = text.trim();
    if (!value && (actual || closed)) {
      setHint(actual ? "请填入已发出的回复。" : "请简单写下处理结果。");
      return;
    }
    if (actual) onSave({ action: "mark_replied", repliedDraft: value });
    else onSave({ action: "set_handling", handlingStatus: closed ? "resolved" : value ? "in_progress" : "pending",
      handlingNote: value });
  }
  return <TaskDialog title={actual ? "我已回复" : "跟进备注"} confirmLabel="保存" onConfirm={submit}
    error={hint || error} locked={locked} onDismiss={onDismiss}>
    <label>
      {actual && "发出的回复"}
      <textarea aria-label={actual ? "发出的回复" : "跟进备注"} value={text} rows={actual ? 5 : 3} maxLength={4000}
        disabled={locked} placeholder={actual ? "粘贴或填写已发出的内容" : "记一笔…"}
        onChange={/** 修改文字仅更新当前弹窗。 */ (event: ChangeEvent<HTMLTextAreaElement>): void => {
          setText(event.target.value);
          setHint("");
        }} />
    </label>
    {!actual && <label className={styles.check}>
      <input type="checkbox" checked={closed} disabled={locked}
        onChange={/** 明确标记或重新打开跟进。 */ (event: ChangeEvent<HTMLInputElement>): void => {
          setClosed(event.target.checked);
          setHint("");
        }} />这件事已处理好
    </label>}
  </TaskDialog>;
}
