/** 单镜标定画布使用 CSS 像素。归一化原图、位图显示及顶点拾取共用同一仿射矩阵。 */
import type { Point } from "@/domain/calibration";

/** 旋转按顺时针四分之一圈计，平移以显示区域中心为原点。 */
export interface View {
  zoom: number;
  turns: number;
  pan: Point;
}

/** 与 SVG matrix() 一致的两行三列仿射变换。 */
export type Projection = [number, number, number, number, number, number];

/** 先按源画幅等比完整显示，再以画面中心旋转及缩放。平移上限保证不丢失图像。 */
export function fit([width, height]: Point, [w, h]: Point, view: View): Projection {
  const quarter = view.turns % 4;
  const cos = [1, 0, -1, 0][quarter], sin = [0, 1, 0, -1][quarter];
  const scale = Math.min(width / (sin ? h : w), height / (sin ? w : h)) * view.zoom;
  const a = cos * w * scale, b = sin * w * scale, c = -sin * h * scale, d = cos * h * scale;
  /** 放大后才能移动溢出方向，边界处仍完整覆盖可见范围。 */
  function offset(move: number, span: number): number {
    return Math.sign(move) * Math.min(Math.abs(move), Math.max(0, span / 2));
  }
  return [
    a, b, c, d,
    (width - a - c) / 2 + offset(view.pan[0], Math.abs(a + c) - width),
    (height - b - d) / 2 + offset(view.pan[1], Math.abs(b + d) - height),
  ];
}

/** 将原图归一化顶点投影到屏幕，标注手柄始终保留相同的 CSS 像素尺寸。 */
export function project([a, b, c, d, e, f]: Projection, [u, v]: Point): Point {
  return [a * u + c * v + e, b * u + d * v + f];
}

/** 将鼠标或触屏坐标还原到分析画幅，留边、无穷值和空视口都不产生顶点。 */
export function pick([a, b, c, d, e, f]: Projection, [x, y]: Point): Point | null {
  const det = a * d - b * c;
  const u = (d * (x - e) - c * (y - f)) / det;
  const v = (a * (y - f) - b * (x - e)) / det;
  if (!(u >= -1e-12 && u <= 1 + 1e-12 && v >= -1e-12 && v <= 1 + 1e-12)) return null;
  return [Math.max(0, Math.min(1, u)), Math.max(0, Math.min(1, v))];
}

/** 按屏幕方向以分析像素微调，旋转后的箭头键仍与操作者所见一致。 */
export function nudge([a, b, c, d]: Projection, [u, v]: Point, dx: number, dy: number): Point {
  return [
    Math.max(0, Math.min(1, u + (Math.sign(a) * dx + Math.sign(b) * dy) / 544)),
    Math.max(0, Math.min(1, v + (Math.sign(c) * dx + Math.sign(d) * dy) / 320)),
  ];
}
