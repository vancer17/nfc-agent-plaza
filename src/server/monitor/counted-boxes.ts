/** 边缘快照转换为监控台可画的框。跟踪器内部的低分关联结果不对浏览器展示。 */
import type { AnalysisBox } from "@/domain/monitor-analytics";

type WorkerBox = AnalysisBox & { counted?: boolean };

/** 旧引擎对同一帧的所有轨迹使用统一分数门槛，分数最高的 current 个就是参与统计的集合。
 * 兼容部署期间仍在运行的引擎，不在 Web 另设阈值。缺测和有效空场的含义由 summary 区分。
 */
export function countedBoxes(boxes: WorkerBox[], current?: number, states = false): AnalysisBox[] | undefined {
  if (current === undefined) return [];
  const limit = Math.min(current, 200);
  const explicit = boxes.some(box => box.counted !== undefined);
  if (boxes.some(box => box.state && !box.counted)) return undefined;
  if (explicit && boxes.some(box => box.counted === undefined)) return undefined;
  const selected = explicit ? boxes.filter(box => box.counted)
    : boxes.toSorted((a, b) => b.score - a.score).slice(0, limit);
  // 观测相互矛盾时撤下该机位数据，不能用重复轨迹凑人数。
  if (selected.length !== limit || new Set(selected.map(box => box.trackId)).size !== limit) return undefined;
  // 旧页面的严格解析器只接受原有字段，新页面可区分实测框和遮挡保持框。
  return selected.map(({ trackId, xyxy, score, state }) =>
    states && state ? { trackId, xyxy, score, state } : { trackId, xyxy, score });
}
