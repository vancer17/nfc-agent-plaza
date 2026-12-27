/** 手动批量起草进度。列表跨页轮询门店的所有活动批次，结束后只补读一次最终结果。 */
"use client";

import { useCallback, useRef, useState, type ReactElement } from "react";
import { X } from "lucide-react";
import type { B2BatchProgress } from "@/domain/b2/schema";
import { B2ApiError, b2Request } from "./api";
import styles from "./workspace.module.css";

/** 取消后已经完成的草稿仍可审核，未完成的记录由商家决定是否再起草。 */
export function inProgress(batch: B2BatchProgress): boolean {
  return batch.queued + batch.running > 0;
}

/** 用批次编号关联状态，允许同一门店分多页起草，切换门店后不保留上一家店的操作。 */
export function useBatchProgress(shopId: string) {
  const [batches, setBatches] = useState<B2BatchProgress[]>([]);
  const pending = useRef(new Set<string>());
  const inline = useRef(new Set<string>());

  /** 行内起草由评价本身显示进度，不重复展示批次结果或轮询已结束的单条任务。 */
  function trackInline(batchId: string): void {
    inline.current.add(batchId);
  }

  const forget = useCallback((batchId: string): void => {
    pending.current.delete(batchId);
    setBatches(current => current.filter(entry => entry.batchId !== batchId));
  }, []);

  const remember = useCallback((next: B2BatchProgress): void => {
    if (inProgress(next)) pending.current.add(next.batchId);
    else pending.current.delete(next.batchId);
    setBatches(current => [next, ...current.filter(entry => entry.batchId !== next.batchId &&
      (!inProgress(next) || inProgress(entry) || entry.retryItems?.length))]);
  }, []);

  /** 其他设备接管失败项时，下一次加载同步可重试的最新版本，避免一直重复提交冲突项。 */
  function recheck(batchId: string): void {
    pending.current.add(batchId);
  }

  const sync = useCallback((all: B2BatchProgress[], signal: AbortSignal): void => {
    const active = all.filter(batch => !inline.current.has(batch.batchId));
    inline.current = new Set(all.filter(batch => inline.current.has(batch.batchId)).map(batch => batch.batchId));
    const incoming = new Set(active.map(entry => entry.batchId));
    if (incoming.size) {
      for (const id of incoming) pending.current.add(id);
      setBatches(current => [...active, ...current.filter(batch => !incoming.has(batch.batchId))]);
    }
    for (const batchId of pending.current) {
      if (incoming.has(batchId)) continue;
      const params = new URLSearchParams({ shop: shopId, batch: batchId });
      void b2Request<{ progress: B2BatchProgress }>("/api/b2/batch?" + params, { signal }).then(({ progress }) => {
        if (!signal.aborted && pending.current.has(batchId)) remember(progress);
      }).catch(failure => {
        // 断网时保留进度并在下次列表轮询重试，已失效的批次停止追踪。
        if (!signal.aborted && failure instanceof B2ApiError && [403, 404].includes(failure.status)) forget(batchId);
      });
    }
  }, [shopId, remember, forget]);
  return { batches, remember, forget, recheck, sync, trackInline };
}

interface ProgressProps {
  batch: B2BatchProgress;
  disabled: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onClose: () => void;
}

/** 进度属于本批次，不随当前页的筛选和审核结果变化。 */
export function BatchProgress({ batch, disabled, onCancel, onRetry, onClose }: ProgressProps): ReactElement {
  const { total, queued, running, ready, cancelled, failed, retryItems } = batch;
  const active = inProgress(batch);
  const finished = total - queued - running;
  return <div className={styles.batch}>
    <div className={styles.batchResult} role="status">
      {active ? <>
        <span>批量起草 {finished}/{total}</span>
        <progress value={finished} max={total} aria-label="批量起草进度" />
      </> : <span>已生成 {ready} 条草稿</span>}
      {failed > 0 && <span className={styles.failed}>{failed} 条失败</span>}
      {cancelled > 0 && <span>{cancelled} 条已取消</span>}
    </div>
    {active ? <button type="button" className={styles.textButton} disabled={disabled} onClick={onCancel}>取消起草</button> : <>
      {Boolean(retryItems?.length) && <button type="button" className={styles.textButton} disabled={disabled}
        onClick={onRetry}>重试失败项 ({retryItems?.length})</button>}
      <button type="button" className={styles.closeBatch} disabled={disabled} aria-label="关闭起草结果" onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </>}
  </div>;
}
