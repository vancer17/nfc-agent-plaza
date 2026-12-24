/** 单镜客流标定与叠层共用的几何。所有保存的点均相对于有效画面，排除播放容器内的留黑。 */
import type { AnalysisDoor, AnalysisPoint } from "@/domain/monitor-analytics";

/** 视频实际内容在外层播放器内的位置，单位为 CSS 像素。 */
export interface PictureRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 与原生视频 object-fit: contain 对齐，首帧尺寸缺失和隐藏时不猜测画幅。 */
export function fitPicture(w: number, h: number, videoWidth: number, videoHeight: number): PictureRect | null {
  if (!(w > 0 && h > 0 && videoWidth > 0 && videoHeight > 0)) return null;
  const scale = Math.min(w / videoWidth, h / videoHeight);
  const width = videoWidth * scale, height = videoHeight * scale;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height };
}

/** 回投静帧上的鼠标或触屏位置；越界与未布局的元素均不生成标定点。 */
export function pickPoint(rect: PictureRect, x: number, y: number): AnalysisPoint | null {
  const u = (x - rect.left) / rect.width, v = (y - rect.top) / rect.height;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? [u, v] : null;
}

/** 沿门线法向在两侧各生成一块可调换或重画的确认区，在源像素空间计算间距。 */
export function doorFromLine(line: AnalysisDoor["line"], aspect: number): AnalysisDoor | null {
  const [a, b] = line;
  const dx = (b[0] - a[0]) * aspect, dy = b[1] - a[1];
  const length = Math.hypot(dx, dy);
  if (length < 0.03) return null;
  const depth = Math.min(0.16, length * 0.45);
  /** 靠边的门线自动收窄确认带，避免坐标越出画面。 */
  function band(sign: number): AnalysisPoint[] {
    const nx = sign * dy / (length * aspect), ny = -sign * dx / length;
    const start: AnalysisPoint = [a[0] + 0.08 * dx / aspect, a[1] + 0.08 * dy];
    const end: AnalysisPoint = [b[0] - 0.08 * dx / aspect, b[1] - 0.08 * dy];
    let limit = depth;
    for (const [x, y] of [start, end]) {
      if (nx) limit = Math.min(limit, ((nx > 0 ? 1 : 0) - x) / nx);
      if (ny) limit = Math.min(limit, ((ny > 0 ? 1 : 0) - y) / ny);
    }
    if (limit < 0.025) return [];
    /** 在距离门线少许的位置开始确认，门线附近留出防抖空间。 */
    function push([x, y]: AnalysisPoint, factor: number): AnalysisPoint {
      return [x + nx * limit * factor, y + ny * limit * factor];
    }
    return [push(start, 0.12), push(end, 0.12), push(end, 0.98), push(start, 0.98)];
  }
  const inside = band(1), outside = band(-1);
  return inside.length && outside.length ? { line, inside, outside } : null;
}
