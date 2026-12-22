/** 单镜绘制提示。斜纹只在真实画幅内绘制，文字在屏幕坐标中避开方向箭头、边线与其他标签。 */
import { useId, type JSX } from "react";
import type { Geometry, Point } from "@/domain/calibration";
import { project, type Projection } from "./projection";
import { forbiddenArea, polygonSide } from "./door-workflow";
import { contains, entranceArrow } from "./hit-testing";
import type { Side } from "./door-geometry";

/** 可叠加的文字位置。坐标和半宽都使用画布 CSS 像素。 */
interface Label {
  x: number;
  y: number;
  radius: number;
  text: "门内" | "门外" | "不可绘制区域";
}

/** 避免遮住箭头的主体和两端。使用标签外框与线段在各轴的投影做分离检查。 */
function crosses(label: Label, a: Point, b: Point, margin: number): boolean {
  const { x, y, radius } = label;
  const w = radius + margin, h = 12 + margin;
  if (Math.min(a[0], b[0]) > x + w || Math.max(a[0], b[0]) < x - w ||
      Math.min(a[1], b[1]) > y + h || Math.max(a[1], b[1]) < y - h) return false;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return Math.abs(dx * (y - a[1]) - dy * (x - a[0])) <= Math.abs(dx) * h + Math.abs(dy) * w;
}

/** 手绘区域标签优先贴近左上角，灰区文字优先放在已有区域外。过窄时把灰区提示移到工具栏。 */
export function guideLayout(geometry: Geometry, sign: Side | 0, matrix: Projection, size: Point): {
  labels: Label[]; area: Point[]; arrow: Point[];
} {
  const { door } = geometry;
  const labels: Label[] = [];
  if (!door) return { labels, area: [], arrow: [] };
  /** 原图投影只用于呈现，不调整已保存的坐标。 */
  function pixels(points: Point[]): Point[] {
    return points.map(/** 与点击拾取使用相同矩阵。 */ (point): Point => project(matrix, point));
  }
  const area = sign ? pixels(forbiddenArea(door.line, sign)) : [];
  const inside = polygonSide(door.line, door.inside);
  const arrow = inside && inside === -polygonSide(door.line, door.outside) ? entranceArrow(door.line, inside, matrix) : [];
  const inner = pixels(door.inside), outer = pixels(door.outside);
  const masks = geometry.exclude.map(pixels);

  /** 优先找可容纳完整标签的位置。细长区域允许贴边，但不覆盖其他标签或箭头。 */
  function place(points: Point[], text: Label["text"], radius: number): void {
    if (points.length < 3) return;
    const xs = points.map(/** 提取投影横坐标。 */ ([x]): number => x);
    const ys = points.map(/** 提取投影纵坐标。 */ ([, y]): number => y);
    const left = Math.max(0, Math.min(...xs)), right = Math.min(size[0], Math.max(...xs));
    const top = Math.max(0, Math.min(...ys)), bottom = Math.min(size[1], Math.max(...ys));
    if (right <= left || bottom <= top) return;
    const mask = points === area;
    const w = right - left, h = bottom - top;
    let fallback: Label | undefined;
    for (const v of [Math.min(.5, 22 / h), .5, .25, .75, .9]) {
      for (const u of [Math.min(.5, (radius + 12) / w), .75, .25, .5, .9]) {
        const x = left + w * u, y = top + h * v;
        const label = { text, x, y, radius };
        if (x - radius < 0 || x + radius > size[0] || y < 12 || y + 12 > size[1] ||
            !contains(points, [x, y]) || (arrow.length && crosses(label, arrow[0], arrow[1], 6)) ||
            labels.some(/** 保留标签间隙。 */ (other): boolean =>
              Math.abs(x - other.x) < radius + other.radius + 5 && Math.abs(y - other.y) < 30)) continue;
        if (masks.some(/** 隐私遮挡不承载文字。 */ (shape): boolean => contains(shape, [x, y]))) continue;
        if (!mask) fallback ??= label;
        if ([inner, outer, area].some(/** 避免将文字压在线框与顶点手柄上。 */ (shape): boolean =>
          shape.some(/** 闭合边也需要避让。 */ (p, i): boolean => crosses(label, p, shape[(i + 1) % shape.length], 5)))) continue;
        if (mask && (contains(inner, [x, y]) || contains(outer, [x, y]))) {
          fallback ??= label;
          continue;
        }
        labels.push(label);
        return;
      }
    }
    if (fallback) labels.push(fallback);
  }
  place(outer, "门外", 21);
  place(inner, "门内", 21);
  place(area, "不可绘制区域", 49);
  return { labels, area, arrow };
}

/** 顶层统一绘制标签，不拦截顶点、边框或区域内部的指针事件。 */
export function GuideLabels({ labels }: { labels: Label[] }): JSX.Element {
  return <g pointerEvents="none">
    {labels.map(/** 灰区和确认区采用相反的明暗对比。 */ ({ x, y, radius, text }): JSX.Element => {
      const mask = text === "不可绘制区域";
      return <g key={text} transform={`translate(${x} ${y})`}>
        <rect x={-radius} y="-11" width={2 * radius} height="22" rx="5" fill={mask ? "#f7f9fb" : "#0d1629"} />
        <text textAnchor="middle" y="4" fontSize={12} fontWeight={600}
          fill={mask ? "#334156" : text === "门内" ? "#3ae4aa" : "#49beff"}>{text}</text>
      </g>;
    })}
  </g>;
}

/** 斜纹只覆盖真实视频范围，不替代已批准的隐私遮挡。 */
export function ForbiddenMask({ area }: { area: Point[] }): JSX.Element {
  const id = useId();
  return <g data-testid="forbidden-area" pointerEvents="none">
    <defs>
      <pattern id={id} patternUnits="userSpaceOnUse" width={14} height={14}>
        <rect width="14" height="14" fill="#edf1f7" opacity=".35" />
        <path d="M0 14L14 0" stroke="#526073" opacity=".3" />
      </pattern>
    </defs>
    <polygon points={area.join(" ")} fill={"url(#" + id + ")"} />
  </g>;
}
