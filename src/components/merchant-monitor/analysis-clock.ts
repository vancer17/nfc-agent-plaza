/** 复用单镜跟踪基线的 RTC 有符号时差，只在真实呈现时钟上匹配观测。 */
import type { AnalysisItem } from "@/domain/monitor-analytics";

/** 一帧完整观测与它在本页单调时钟上的最晚有效时刻。 */
interface Observation {
  item: AnalysisItem;
  until: number;
}

/** 短窗口内相减后转有符号 32 位，可越过 H.264 的 90 kHz RTP 回绕点。 */
function deltaMs(shown: number, stamp: number): number {
  return ((shown - stamp) | 0) / 90;
}

/** 只保存同一路、同一版配置的短期观测。低帧率实测框允许短暂保持，绝不外推。 */
export class PresentationClock {
  private epoch?: string;
  private retired = new Set<string>();
  private seq = -1;
  private samples: Observation[] = [];
  private newest?: number;

  /** 换检测进程或取流代次后拒绝旧连接的迟到包。 */
  accept(item: AnalysisItem, now: number, limit: number): boolean {
    if (this.retired.has(item.streamEpoch)) return false;
    if (this.epoch !== item.streamEpoch) {
      if (this.epoch) {
        this.retired.add(this.epoch);
        if (this.retired.size > 32) this.retired.delete(this.retired.values().next().value!);
      }
      this.epoch = item.streamEpoch;
      this.seq = -1;
      this.newest = undefined;
      this.clear();
    }
    if (item.status !== "ok") {
      this.clear();
      this.seq = Math.max(this.seq, item.seq);
      return true;
    }
    if (item.seq <= this.seq || (this.newest !== undefined && deltaMs(item.rtpTimestamp, this.newest) < 0)) return false;
    this.seq = item.seq;
    this.newest = item.rtpTimestamp;
    this.samples.unshift({ item, until: now + limit - item.ageMs });
    if (this.samples.length > 12) this.samples.length = 12;
    return true;
  }

  /** 空场和到期观测同样是时序边界；命中后永不回退到更早的非空框。 */
  match(shown: number, now: number, limit: number): Observation | undefined {
    for (let i = 0; i < this.samples.length; i++) {
      const sample = this.samples[i];
      const age = deltaMs(shown, sample.item.rtpTimestamp);
      if (age < 0) continue;
      this.samples.length = i + 1;
      if (age < limit && sample.until > now) return sample;
      this.samples.pop();
      break;
    }
    return undefined;
  }

  /** 断流、停帧或失去时钟时移除等待及已呈现的框，保留本代防倒退边界。 */
  clear(): void {
    this.samples = [];
  }
}
