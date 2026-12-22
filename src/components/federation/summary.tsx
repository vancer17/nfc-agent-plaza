/** B 端短期摘要。每条关系独立复核，掉线、换代和页面隐藏都由上层销毁本组件。 */
"use client";

import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { observation, type Observation, type Relation } from "@/domain/federation";
import { localTime, message, send } from "./client";
import styles from "./federation.module.css";

/** 不具备有效观测时绝不补零，各状态都提供单独说明。 */
const captions = {
  /** 已结算且覆盖整窗。 */
  complete: "完整观测",
  /** 只展示实测次数，不作推断。 */
  partial: "数据不完整",
  /** 应有计划但缺乏可读数据。 */
  missing: "缺测",
  /** 计划末秒尚未写入。 */
  pending: "结算中",
  /** 首个完整授权窗口尚未结束。 */
  waiting: "等待首个完整授权窗口",
  /** 超出正常结算预算。 */
  delayed: "数据延迟",
  /** 计划没有覆盖目标窗口。 */
  unplanned: "无分析计划",
  /** 无法核实当前窗口。 */
  unavailable: "暂不可用",
} as const;

/** 从 B 端本机获取最近窗口。手动刷新和显示许可续期共用一条串行在途请求。 */
export function Summary({ relation }: { relation: Relation }): JSX.Element {
  const [result, setReading] = useState<Observation | null>(null);
  const reading = result?.summary;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const trigger = useRef<() => void>(undefined);
  const { id, epoch, until } = relation;
  useEffect(/** 单次挂载严格限定一个授权和连接周期，窗口内只接受非降版修订。 */ () => {
    const controller = new AbortController();
    const { signal } = controller;
    let expire: number | undefined, next: number | undefined;
    let windowEnd = 0, revision = -1, running = false;
    /** 授时、复核和网络耗时都只能缩短显示许可。 */
    async function read(): Promise<void> {
      if (running || signal.aborted || document.hidden) return;
      running = true;
      setBusy(true);
      window.clearTimeout(next);
      const begin = performance.now();
      try {
        const { data, serverTime, expiresAt } = await send({ op: "summary", id, epoch }, observation, signal);
        if (signal.aborted || document.hidden) return;
        const fresh = data.summary;
        const lifetime = Math.min(expiresAt, until, data.leaseUntil, fresh.end + 300000, fresh.asOf + 15000)
          - serverTime - (performance.now() - begin);
        if (lifetime <= 0 || fresh.end > serverTime || fresh.end < windowEnd ||
            (windowEnd === fresh.end && fresh.revision < revision)) {
          setReading(null);
          setError("正在核实最新窗口…");
          return;
        }
        windowEnd = fresh.end;
        revision = fresh.revision;
        setReading(data);
        setError("");
        window.clearTimeout(expire);
        expire = window.setTimeout(/** 缺少后续复核时独立清除数值。 */ (): void => setReading(null), lifetime);
      } catch (err) {
        if (!signal.aborted) { setReading(null); setError(message(err)); }
      } finally {
        running = false;
        if (!signal.aborted) {
          setBusy(false);
          next = window.setTimeout(read, Math.max(500, 5000 - (performance.now() - begin)));
        }
      }
    }
    trigger.current = read;
    void read();
    /** 取消旧授权下的查询和所有刷新计时。 */
    return (): void => {
      controller.abort();
      trigger.current = undefined;
      window.clearTimeout(next);
      window.clearTimeout(expire);
    };
  }, [id, epoch, until]);
  return <div className={styles.metric}>
    <div className={styles.heading}>
      <h3>{reading?.state === "partial" ? "已观测进入人次（估算）" : "进入人次（估算）"}</h3>
      <button type="button" disabled={busy} onClick={/** 主动查询本机节点。 */ (): void => trigger.current?.()}>
        <RefreshCw size={14} />刷新
      </button>
    </div>
    {reading ? <>
      {reading.entries !== null && <div><strong>{reading.entries}</strong> 人次</div>}
      <div className={styles.row}>
        <span className={reading.state === "complete" ? styles.good : styles.warning}>{captions[reading.state]}</span>
        {reading.entries !== null && <span>有效观测 {reading.validMs / 1000} / 300 秒</span>}
      </div>
      {reading.state === "waiting" ? result?.firstWindowEnd &&
        <p>预计 {localTime(result.firstWindowEnd)}（北京时间）后可查看</p>
        : <p>{localTime(reading.start)} 至 {localTime(reading.end)}（北京时间）</p>}
      {reading.entries !== null && <small>重复通过可能多次计入，无法据此确定实际顾客人数。</small>}
      <small>{localTime(reading.asOf, true)} 更新{reading.entries !== null && " · 修订 " + reading.revision}</small>
    </> : <p>{error || "正在核实授权与观测结果…"}</p>}
  </div>;
}
