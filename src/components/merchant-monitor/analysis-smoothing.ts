/** 只处理已经按视频时钟对齐的框，坐标始终保持归一化，不回写原始观测。 */
import type { AnalysisBox, AnalysisItem } from "@/domain/monitor-analytics";

type Sample = Pick<AnalysisItem, "streamEpoch" | "seq" | "rtpTimestamp" | "reduced" | "boxes">;

/** 按上一帧框宽高衡量中心位移。静坐时抑制边缘抖动，快走时直接跟随实测位置。 */
function smooth(box: AnalysisBox, previous?: AnalysisBox): AnalysisBox {
  if (!previous) return box;
  const a = previous.xyxy, b = box.xyxy;
  // 遮挡期间只固定服务端仍计数的轨迹，恢复实测时立即对准新位置。
  if (box.state === "held") return { ...box, xyxy: a };
  if (previous.state === "held") return box;
  const dx = Math.abs(b[0] + b[2] - a[0] - a[2]) / (2 * (a[2] - a[0]));
  const dy = Math.abs(b[1] + b[3] - a[1] - a[3]) / (2 * (a[3] - a[1]));
  const alpha = Math.min(1, .35 + 1.8 * Math.max(0, Math.max(dx, dy) - .04));
  if (alpha === 1) return box;
  const mix = (i: number) => a[i] + alpha * (b[i] - a[i]);
  return { ...box, xyxy: [mix(0), mix(1), mix(2), mix(3)] };
}

/** 每个播放格独立持有上一批显示坐标。只从本次观测生成结果，不补框、不计数。 */
export class BoxSmoother {
  private last?: Sample & { rate: number };

  /** 同一观测在分屏、全屏等重绘时复用首次结果，不重复平滑。 */
  update(item: Sample, fps: number): AnalysisBox[] {
    const { streamEpoch, seq, rtpTimestamp } = item;
    const rate = item.reduced ? 2 : fps;
    const last = this.last;
    if (!item.boxes.length) {
      this.clear();
      return item.boxes;
    }
    let boxes = item.boxes;
    if (last && last.streamEpoch === streamEpoch && last.rate === rate) {
      if (last.seq === seq) return last.boxes;
      // 与分析引擎使用相同的断档阈值，90 kHz RTP 时间允许无符号回绕。
      const dt = ((rtpTimestamp - last.rtpTimestamp) >>> 0) / 90000;
      if (seq === last.seq + 1 && dt > 0 && dt <= 1.6 / rate + .02) {
        const previous = new Map(last.boxes.map(box => [box.trackId, box]));
        boxes = boxes.map(box => smooth(box, previous.get(box.trackId)));
      }
    }
    this.last = { streamEpoch, seq, rtpTimestamp, rate, boxes };
    return boxes;
  }

  /** 断流、切换机位或空场后不再沿用上一批坐标。 */
  clear(): void {
    this.last = undefined;
  }
}
