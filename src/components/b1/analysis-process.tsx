/** B1 经营诊断的公开分析过程。进度独立于回答正文、资料明细和文件交付。 */
import { useMemo, useState, type ReactElement } from "react";
import { ChevronRight } from "lucide-react";
import type { HistoryExchange } from "@/domain/b1/history";
import { analysisSteps, usesStoreWindow } from "./analysis-progress";
import styles from "./chat.module.css";

/** 订阅状态与服务端保存的轮次分开，断线时不推断分析是否结束。 */
interface ProcessProps {
  turn: HistoryExchange;
  running: boolean;
  disconnected: boolean;
  waiting: boolean;
  windowLabel: string;
}

/** 用本轮实际经过的时间生成摘要。旧记录缺少计时时不推算耗时。 */
function processTitle({ turn, running, disconnected, waiting }: ProcessProps): string {
  if (disconnected) return "连接中断";
  if (running) return "正在思考";
  if (turn.errorCode === "user_stopped") return "已手动停止";
  if (turn.error || turn.errorCode) return "分析已中断";
  if (waiting) return "等待补充资料";
  if (turn.elapsedMs === undefined) return "分析过程";
  const seconds = Math.max(1, Math.round(turn.elapsedMs / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  const duration = [minutes && minutes + " 分", remainder && remainder + " 秒"].filter(Boolean).join(" ");
  return "已思考 " + duration;
}

/** 长分析只露出最近几项，避免进度占满手机屏幕。可在同一条时间线上回看更早的操作。 */
const recentLimit = 4;

/** 默认展开运行中的步骤，浏览器保留经营者手动开合的选择，运行结束时统一收起。 */
export function AnalysisProcess(props: ProcessProps): ReactElement | null {
  const { turn, running, disconnected, waiting, windowLabel } = props;
  const [showEarlier, setShowEarlier] = useState(false);
  const steps = useMemo(
    /** 正文逐字追加不影响已经核对过的进度。 */
    (): string[] => analysisSteps(turn.progress, running),
    [turn.progress, running],
  );
  const title = processTitle(props);
  if (!steps.length) {
    if (!running && !disconnected && !waiting && !turn.error && !turn.errorCode && turn.elapsedMs === undefined) return null;
    return <div className={styles.steps}>{title}</div>;
  }
  const offset = showEarlier ? 0 : Math.max(0, steps.length - recentLimit);
  return <details className={styles.steps} open={running} data-running={running}>
    <summary><span>{title}</span><ChevronRight size={15} aria-hidden/></summary>
    {offset > 0 && <button type="button" onClick={
      /** 展开后新步骤从尾部追加，不再移除之前的记录。 */
      (): void => setShowEarlier(true)
    }>显示更早的步骤</button>}
    <ol className={styles.progressTimeline}>{steps.slice(offset).map(
      /** 以原始位置保留相隔出现的同类工作，只强调当前动作。 */
      (step: string, index: number): ReactElement => {
        const active = running && offset + index === steps.length - 1 && step.startsWith("正在");
        return <li key={offset + index} data-active={active}>
          {active ? <span role="status">{step}</span> : step}
        </li>;
      },
    )}</ol>
    {!running && turn.evidenceScope === "store" && windowLabel && usesStoreWindow(turn.progress) &&
      <small>{windowLabel}</small>}
  </details>;
}
