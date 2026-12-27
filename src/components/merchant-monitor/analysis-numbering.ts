/** 每台机位单独维护的画面序号，只保留当前这批已计数的匿名轨迹。 */
import type { AnalysisBox } from "@/domain/monitor-analytics";

/** 初次出现的行人按框的水平中心排列，中心相同时按上沿、轨迹编号打破平局。 */
function leftToRight(a: AnalysisBox, b: AnalysisBox): number {
  return (a.xyxy[0] + a.xyxy[2]) - (b.xyxy[0] + b.xyxy[2]) ||
    a.xyxy[1] - b.xyxy[1] || a.trackId - b.trackId;
}

/** 序号与轨迹的对应关系只在同一机位的同一代分析中有效。 */
export class DisplayNumbers {
  private order: number[] = [];

  /** 只在新观测对齐后分配序号。弱实测和暂时遮挡的轨迹同样占位。 */
  assign(boxes: readonly AnalysisBox[]): Map<number, number> {
    const arrivals = new Map(boxes.map(box => [box.trackId, box]));
    const next = new Array<number>(arrivals.size);
    const displaced: number[] = [];
    for (const [i, id] of this.order.entries()) {
      if (!arrivals.delete(id)) continue;
      if (i < next.length) next[i] = id;
      else displaced.push(id);
    }
    // 仅人数减少时才移动超出范围的末号，其余空位按新轨迹从左至右补入。
    const newcomers = [...arrivals.values()].sort(leftToRight);
    let index = 0;
    for (let i = 0; i < next.length; i++) next[i] ??= displaced.pop() ?? newcomers[index++].trackId;
    this.order = next;
    return new Map(next.map((id, i) => [id, i + 1]));
  }

  /** 断流或跟踪器换代后，即便编号重用，也重新按画面位置排序。 */
  clear(): void {
    this.order = [];
  }
}
