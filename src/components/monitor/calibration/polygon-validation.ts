/** 标定图形的连续坐标检查和遮挡估算。连续几何错误用于画布定位，栅格结果仅作预警。 */
import type { Point } from "@/domain/calibration";

/** 以零为基数，边 i 从顶点 i 指向下一个顶点，末边回到顶点 0。 */
export interface ShapeProblem {
  message: string;
  vertices: number[];
  edges: number[];
}

const epsilon = 1e-10; // 归一化平面上的叉积与共线容差。

/** 画幅边界上的点可用，画外和非有限值不参与几何计算。 */
export function inFrame([x, y]: Point): boolean {
  return x >= 0 && x <= 1 && y >= 0 && y <= 1;
}

/** 取有向直线 AB 相对点 P 的叉积符号，压线时返回 0。 */
export function side(a: Point, b: Point, p: Point): -1 | 0 | 1 {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  return cross > epsilon ? 1 : cross < -epsilon ? -1 : 0;
}

/** 在已经判为共线的前提下，判断第三个点是否落在闭线段上。 */
function between(a: Point, b: Point, p: Point): boolean {
  for (const axis of [0, 1]) {
    if (p[axis] < Math.min(a[axis], b[axis]) - epsilon || p[axis] > Math.max(a[axis], b[axis]) + epsilon) return false;
  }
  return true;
}

/** 非相邻边交叉、接触和共线重叠均视为相交。 */
function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
  const ac = side(a, b, c), ad = side(a, b, d), ca = side(c, d, a), cb = side(c, d, b);
  return (ac * ad < 0 && ca * cb < 0) ||
    (ac === 0 && between(a, b, c)) || (ad === 0 && between(a, b, d)) ||
    (ca === 0 && between(c, d, a)) || (cb === 0 && between(c, d, b));
}

/** 与边缘解码器和 calibration_plan._pixels 对齐，画布缩放和原图分辨率均不改变分析栅格。 */
export const analysisWidth = 544;
export const analysisHeight = 320;

/** 以最接近的偶数处理半像素，保持与边缘 np.rint 一致。 */
function pixel(position: number): number {
  const lower = Math.floor(position);
  return position - lower === .5 && lower % 2 === 0 ? lower : Math.round(position);
}

/** 右、下边界允许落在画幅外一像素，先裁短线段再按八连通路径描边，避免整条斜线偏移。 */
function stroke(image: Uint8Array, a: Point, b: Point): void {
  // 先裁下边界再裁右边界。过右下角时，第一次裁剪可能令两个端点都处于右边界外。
  for (const axis of [1, 0]) {
    const limit = axis ? analysisHeight : analysisWidth;
    if (a[axis] < limit && b[axis] < limit) continue;
    if (a[axis] >= limit && b[axis] >= limit) return;
    if (b[axis] >= limit) [a, b] = [b, a];
    const other = 1 - axis;
    a = [a[0], a[1]];
    a[other] += Math.trunc((b[other] - a[other]) / (a[axis] - b[axis]));
    a[axis]--;
  }
  if (a[0] > b[0]) [a, b] = [b, a];
  let [x, y] = a;
  const dx = b[0] - x, dy = Math.abs(b[1] - y), step = Math.sign(b[1] - y);
  let error = dx - dy;
  for (let i = Math.max(dx, dy); i >= 0; i--) {
    image[y * analysisWidth + x] = 1;
    const twice = 2 * error;
    if (twice > -dy) { error -= dy; x++; }
    if (twice < dx) { error += dx; y += step; }
  }
}

/** 将合法的有限门线或简单多边形写入二值图，凹区按扫描线交点的奇偶性填充。 */
function paint(image: Uint8Array, points: Point[]): void {
  const outline = points.map(/** 原始归一化顶点投影到分析画幅。 */ ([x, y]): Point =>
    [pixel(x * analysisWidth), pixel(y * analysisHeight)]);
  if (outline.length === 2) return stroke(image, outline[0], outline[1]);
  for (let i = 0; i < outline.length; i++) stroke(image, outline[i], outline[(i + 1) % outline.length]);
  const intersections: number[] = [];
  for (let y = 0; y < analysisHeight; y++) {
    intersections.length = 0;
    for (let i = 0; i < outline.length; i++) {
      const a = outline[i], b = outline[(i + 1) % outline.length];
      if ((a[1] > y) !== (b[1] > y)) intersections.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]));
    }
    intersections.sort(/** 从左至右配对同一扫描线上的交点。 */ (left, right): number => left - right);
    const offset = y * analysisWidth;
    for (let i = 0; i + 1 < intersections.length; i += 2) {
      const end = Math.min(analysisWidth, Math.floor(intersections[i + 1]) + 1);
      image.fill(1, offset + Math.ceil(intersections[i]), offset + end);
    }
  }
}

type Coverage = "none" | "partial" | "full" | "empty";

/** 合并全部有效隐私遮挡，一次检查复用同一幅二值图。画幅边缘的像素裁剪以 OpenCV 预检为准。 */
export function maskCoverage(masks: Point[][]): (points: Point[]) => Coverage {
  const denied = new Uint8Array(analysisWidth * analysisHeight);
  for (const mask of masks) paint(denied, mask);
  const area = new Uint8Array(denied.length);
  /** 分别检查当前图形的可见和被遮挡像素，避免将画幅外空图误判为遮挡。 */
  return (points: Point[]): Coverage => {
    paint(area.fill(0), points);
    let visible = false, blocked = false;
    for (let i = 0; i < area.length; i++) {
      if (!area[i]) continue;
      if (denied[i]) blocked = true;
      else visible = true;
      if (visible && blocked) return "partial";
    }
    return blocked ? "full" : visible ? "none" : "empty";
  };
}

/** 返回阻止本图形成为有效多边形的首个问题，允许沿边按原顺序插入共线点。 */
export function polygonProblem(points: Point[]): ShapeProblem | null {
  const n = points.length;
  if (n < 3 || n > 64) return { message: "需要 3 至 64 个顶点", vertices: [], edges: [] };
  for (let i = 0; i < n; i++) {
    const [x, y] = points[i];
    if (!inFrame(points[i])) return { message: "有顶点超出画面", vertices: [i], edges: [] };
    for (let j = 0; j < i; j++) {
      if (x === points[j][0] && y === points[j][1]) {
        return { message: "有重复顶点，请删除或移开其中一个", vertices: [j, i], edges: [] };
      }
    }
  }
  let area = 0;
  for (let i = 0; i < n; i++) {
    const previous = (i + n - 1) % n;
    const a = points[i], b = points[(i + 1) % n], c = points[previous];
    area += a[0] * b[1] - b[0] * a[1];
    if (!side(c, a, b) && !between(c, b, a)) {
      return { message: "边界折返，请调整拐点", vertices: [i], edges: [previous, i] };
    }
  }
  // 先定位折返点，避免把折返导致的相邻重叠笼统报为其他边自交。
  for (let i = 0; i < n; i++) {
    const a = points[i], b = points[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (intersects(a, b, points[j], points[(j + 1) % n])) {
        return { message: "边界自交，请调整高亮的两条边", vertices: [], edges: [i, j] };
      }
    }
  }
  return Math.abs(area) <= epsilon ? { message: "面积过小，请重新圈选", vertices: [], edges: [] } : null;
}
