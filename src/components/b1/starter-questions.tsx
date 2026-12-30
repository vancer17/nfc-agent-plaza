/** B1 空白诊断的推荐问题。仅请求当前门店与周期的选题，提交仍由当前输入框处理。 */
"use client";

import { useEffect, useRef, useState, type ReactElement } from "react";
import { RefreshCw } from "lucide-react";
import { starterResponseSchema } from "@/domain/b1/chat-copy";
import type { B1Period } from "@/domain/b1/evidence";
import { watchChatCopy } from "./chat-copy";
import styles from "./chat.module.css";

/** 入口地址含授权范围，处理方与周期均由当前诊断提供。 */
interface Props {
  endpoint: string;
  period: B1Period;
  asOf: string;
  processorId: string;
  formId: string;
  disabled: boolean;
}

/** 在用户操作期间暂存新一批问题，不替换指针或焦点下的按钮。 */
interface Batch {
  questions: string[];
  start: number;
  incoming?: string[];
}

const visibleCount = 3;

/** 同一标签页再次新建或主动换一批时轮换起点，仅记序号，不保存问题内容。 */
function nextBatch(key: string, questions: string[], start?: number): Batch {
  let offset = start;
  if (offset === undefined) {
    try { offset = Number(sessionStorage.getItem(key)); } catch { offset = 0; }
  }
  const position = Number.isSafeInteger(offset) && offset >= 0 ? offset % questions.length : 0;
  const step = questions.length > visibleCount ? visibleCount : 1;
  try { sessionStorage.setItem(key, String((position + step) % questions.length)); } catch { /* 本页仍能手动轮换。 */ }
  return { questions, start: position };
}

/** 空白页面先显示当前可用问题，后台完成后只在尚未操作时自动更新。 */
export function StarterQuestions({ endpoint, period, asOf, processorId, formId, disabled }: Props): ReactElement {
  const [batch, setBatch] = useState<Batch>();
  const engaged = useRef(false);
  const rotation = "b1:starters:" + endpoint + ":" + period;
  useEffect(
    /** 只发送推荐所需的时间窗口和处理方，不读出草稿、附件或历史问题。 */
    (): (() => void) => {
      let initial: Batch | undefined;
      return watchChatCopy(
        /** 备选内容在生成期间保持不变，避免每次检查都换掉按钮。 */
        async (signal: AbortSignal): Promise<boolean> => {
          const response = await fetch(endpoint, {
            method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ period, asOf, processorId }), signal,
          });
          if (!response.ok) return false;
          const { questions, pending } = starterResponseSchema.parse(await response.json());
          if (signal.aborted) return false;
          if (!initial) {
            initial = nextBatch(rotation, questions);
            setBatch(initial);
          } else if (!pending && questions.join("\n") !== initial.questions.join("\n")) {
            const input = document.getElementById(formId)?.querySelector("textarea");
            if (engaged.current || input?.value || input?.matches(":focus")) {
              setBatch(
                /** 新题等经营者主动换一批再展示。 */
                (shown: Batch | undefined): Batch | undefined => shown && { ...shown, incoming: questions },
              );
            } else setBatch(nextBatch(rotation, questions, initial.start));
          }
          return pending;
        }, true,
      );
    }, [endpoint, period, asOf, processorId, formId, rotation],
  );

  /** 鼠标、触摸和键盘操作都要保证即将提交的就是屏幕上看到的题目。 */
  function hold(): void { engaged.current = true; }
  const visible = batch ? batch.questions.concat(batch.questions).slice(batch.start, batch.start + visibleCount) : [];
  return <div className={styles.starters} role="group" aria-label="推荐问题" onFocus={hold} onPointerEnter={hold}>
    <div className={styles.questionStrip} key={visible[0]}>
      {visible.map(
        /** 原生表单提交保留已选附件和上传中的保护。 */
        (prompt: string): ReactElement =>
          <button key={prompt} form={formId} type="submit" name="prompt" value={prompt} disabled={disabled}>{prompt}</button>,
      )}
    </div>
    {batch && (batch.incoming || batch.questions.length > visibleCount) &&
      <button className={styles.rotate} type="button" disabled={disabled} aria-label="换一批推荐问题" title="换一批" onClick={
        /** 优先换成已就绪的新题，后续仅在本地轮换。 */
        (): void => {
          hold();
          setBatch(nextBatch(rotation, batch.incoming ?? batch.questions, batch.incoming ? 0 : batch.start + visibleCount));
        }
      }><RefreshCw size={15} aria-hidden/></button>}
  </div>;
}
