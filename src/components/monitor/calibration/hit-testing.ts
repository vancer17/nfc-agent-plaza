/** 单镜顶点与边的屏幕拾取。距离单位为 CSS 像素，提交仍使用完整原图的归一化坐标。 */
import type { Point } from "@/domain/calibration";
import { pick, project, type Projection, type View } from "./projection";

/** 索引指向命中的顶点或边的起点，point 为实际顶点或指针在该边的投影。 */
export interface Hit {
  kind: "vertex" | "edge" | "face";
  index: number;
  point: Point;
}

/** 命中优先级为顶点、最近有限边、内部、空白。绘制中的区域需允许点击未来的闭合边继续加点。 */
export function hitTest(
  matrix: Projection, points: Point[], at: Point, mode: "line" | "polygon" | "drawing", touch: boolean,
): Hit | null {
  const point = pick(matrix, at);
  if (!point) return null;
  let best: Hit | null = null, radius = touch ? 21 : 10;
  const pixels = points.map(/** 触摸和鼠标均按实际显示位置拾取。 */ (p): Point => project(matrix, p));
  for (const [index, [x, y]] of pixels.entries()) {
    const distance = Math.hypot(x - at[0], y - at[1]);
    if (distance >= radius) continue;
    best = { kind: "vertex", index, point: points[index] };
    radius = distance;
  }
  if (best || mode === "drawing" || points.length < (mode === "line" ? 2 : 3)) return best;
  for (let index = 0; index < (mode === "line" ? 1 : pixels.length); index++) {
    const next = (index + 1) % points.length;
    const [x, y] = pixels[index], dx = pixels[next][0] - x, dy = pixels[next][1] - y;
    const length2 = dx * dx + dy * dy;
    if (!length2) continue;
    const t = ((at[0] - x) * dx + (at[1] - y) * dy) / length2;
    if (t <= 0 || t >= 1) continue;
    const distance = Math.hypot(x + dx * t - at[0], y + dy * t - at[1]);
    if (distance >= radius) continue;
    // 插值原始点可避免缩放后插入共线顶点时发生偏移。
    const [u, v] = points[index];
    best = { kind: "edge", index, point: [u + (points[next][0] - u) * t, v + (points[next][1] - v) * t] };
    radius = distance;
  }
  if (best || mode === "line") return best;
  return contains(pixels, at) ? { kind: "face", point, index: -1 } : null;
}

/** 水平射线与多边形边界相交奇数次则为内部，半开区间避免重复计算顶点。 */
export function contains(pixels: Point[], at: Point): boolean {
  let inside = false;
  for (const [i, [x, y]] of pixels.entries()) {
    const [u, v] = pixels[(i + 1) % pixels.length];
    if ((y > at[1]) !== (v > at[1]) && at[0] < x + (u - x) * (at[1] - y) / (v - y)) inside = !inside;
  }
  return inside;
}

/** 以按下时的命中结果为基准。拖动顶点保持抓取偏移，整条门线平移时两端受到同一边界约束。 */
export function adjust(points: Point[], hit: Hit, line: boolean, [du, dv]: Point): Point[] {
  if ((line && hit.kind === "edge") || hit.kind === "face") {
    /** 每一轴都按整个图形可移动的距离钳制，避免贴边时改变形状。 */
    function clamp(axis: number, value: number): number {
      const values = points.map(/** 提取横向或纵向坐标。 */ (point): number => point[axis]);
      return Math.max(-Math.min(...values), Math.min(value, 1 - Math.max(...values)));
    }
    const x = clamp(0, du), y = clamp(1, dv);
    return points.map(/** 整条线段或整个多边形应用同一偏移。 */ ([u, v]): Point => [u + x, v + y]);
  }
  const point: Point = [Math.max(0, Math.min(1, hit.point[0] + du)), Math.max(0, Math.min(1, hit.point[1] + dv))];
  const updated = points.slice();
  if (hit.kind === "edge") {
    if (points.length >= 64) return points;
    updated.splice(hit.index + 1, 0, point);
  } else updated[hit.index] = point;
  return updated;
}

/** 在当前屏幕中生成穿过门线中点的进店箭头，保持与真实显示线段垂直。矩阵只含旋转和平移缩放。 */
export function entranceArrow(line: Point[], side: number, matrix: Projection): Point[] {
  if (line.length !== 2 || !side) return [];
  const [a, b] = line.map(/** 箭头长度随显示尺寸变化，不参与几何提交。 */ (p): Point => project(matrix, p));
  const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
  if (!length) return [];
  const size = Math.max(17, Math.min(58, .16 * length)) * side / length;
  const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2;
  return [[x + dy * size, y - dx * size], [x - dy * size, y + dx * size]];
}

/** 定位问题顶点时沿用当前旋转方向，使该点尽量靠近视口中心。 */
export function centerPoint(matrix: Projection, view: View, point: Point): View {
  const [cx, cy] = project(matrix, [.5, .5]), [x, y] = project(matrix, point);
  const zoom = Math.max(2, view.zoom);
  return { ...view, zoom, pan: [(cx - x) * zoom / view.zoom, (cy - y) * zoom / view.zoom] };
}
