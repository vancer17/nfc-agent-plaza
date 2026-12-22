/** 仅在复核预检时定位单镜几何问题。画布编辑与草稿保存均不以检查结果为前提。 */
import type { Geometry, Point } from "@/domain/calibration";
import { layers, legends, vertices, type Layer } from "./drawing";
import { analysisHeight, analysisWidth, inFrame, maskCoverage, polygonProblem, side, type ShapeProblem } from "./polygon-validation";

/** 相对于有向门线的一侧。正负只描述几何，店内方向由用户选定。 */
export type Side = -1 | 1;
/** 局部校验反馈，边和顶点均为本图层的零基索引，预警不阻断整计划预检。 */
export interface Issue extends ShapeProblem {
  layer: Layer;
  warning?: boolean;
}

/** 点的非零侧别确定门内方向，压线或端点不全不能决定方向。 */
export function lineSide(line: Point[], p: Point): Side | 0 {
  return line.length === 2 ? side(line[0], line[1], p) : 0;
}

/** 顶点在任意一条边的法向上过窄时，没有空间稳定观察脚点。仅作提示，避免限制手绘透视区域。 */
function narrow(points: Point[], width: number, height: number): boolean {
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const dx = (b[0] - a[0]) * width, dy = (b[1] - a[1]) * height;
    let low = Infinity, high = -Infinity;
    for (const [x, y] of points) {
      const projection = dx * y * height - dy * x * width;
      low = Math.min(low, projection);
      high = Math.max(high, projection);
    }
    if (high - low < 9 * Math.hypot(dx, dy)) return true;
  }
  return false;
}

/** 对一个确认区记录两侧顶点，落在直线上的点不参与侧别判断。 */
function sides(line: Point[], points: Point[]): Record<Side, number[]> {
  const result: Record<Side, number[]> = { 1: [], [-1]: [] };
  for (const [i, point] of points.entries()) {
    const sign = lineSide(line, point);
    if (sign) result[sign].push(i);
  }
  return result;
}

/** 用另一区已有的明确侧别优先定位错误顶点，双侧均跨线时只标出穿线边。 */
function checkSides({ line, inside, outside }: NonNullable<Geometry["door"]>): Issue[] {
  const groups = { inside: sides(line, inside), outside: sides(line, outside) };
  const issues: Issue[] = [];
  for (const kind of ["inside", "outside"] as const) {
    const points = kind === "inside" ? inside : outside;
    const own = groups[kind], other = kind === "inside" ? groups.outside : groups.inside;
    if (!own[1].length && !own[-1].length) {
      issues.push({ layer: { kind }, message: legends[kind] + "压在门线上，请向一侧展开", vertices: [], edges: [] });
    } else if (own[1].length && own[-1].length) {
      const vertices = other[1].length && !other[-1].length ? own[1] :
        other[-1].length && !other[1].length ? own[-1] : [];
      const edges: number[] = [];
      for (const [i, p] of points.entries()) {
        const next = points[(i + 1) % points.length];
        if (lineSide(line, p) * lineSide(line, next) <= 0) edges.push(i);
      }
      issues.push({ layer: { kind }, vertices, edges, message: legends[kind] + "跨过门线或延长线，请调整高亮位置" });
    }
  }
  if (!issues.length && ((groups.inside[1].length && groups.outside[1].length) ||
      (groups.inside[-1].length && groups.outside[-1].length))) {
    issues.push({ layer: { kind: "outside" }, message: "门内与门外确认区位于同侧，请分别移至门线两侧",
      vertices: [], edges: [] });
  }
  return issues;
}

/** 逐图层检查草稿，保留全部可定位的问题。实际遮挡和整计划冲突以边缘预检为准。 */
export function inspectGeometry(geometry: Geometry, width: number, height: number): Issue[] {
  const issues: Issue[] = [];
  const { door } = geometry;
  if (door) {
    const [a, b] = door.line;
    if (door.line.length !== 2 || !door.line.every(inFrame) || (a[0] === b[0] && a[1] === b[1])) {
      issues.push({ layer: { kind: "line" }, message: "门线需要两个不同的画面内端点",
        vertices: door.line.length === 2 ? [0, 1] : [], edges: [] });
    } else {
      for (const kind of ["inside", "outside"] as const) {
        const problem = polygonProblem(door[kind]);
        if (problem) issues.push({ layer: { kind }, ...problem, message: legends[kind] + problem.message });
      }
      if (!issues.length) issues.push(...checkSides(door));
    }
  }
  for (const layer of layers(geometry)) {
    if (!("index" in layer)) continue;
    const problem = polygonProblem(vertices(geometry, layer)!);
    if (problem) issues.push({ layer, ...problem, message: legends[layer.kind] + " " + (layer.index + 1) + " " + problem.message });
  }
  if (issues.length || !(width > 0 && height > 0)) return issues;
  const coverage = geometry.exclude.length ? maskCoverage(geometry.exclude) : null;
  if (door) {
    const [a, b] = door.line;
    // 同时考虑原始画幅和分析画幅，缩放查看不会增加有效像素。
    const w = Math.min(width, analysisWidth), h = Math.min(height, analysisHeight);
    for (const kind of ["line", "inside", "outside"] as const) {
      const points = door[kind];
      const covered = coverage?.(points);
      if (covered === "full" || covered === "empty") {
        const reason = covered === "full" ? "可能完全被隐私遮挡，请移至可见范围" : "可能落在画面边界外，请向内调整";
        issues.push({ layer: { kind }, message: legends[kind] + reason, vertices: [], edges: [], warning: true });
        continue;
      }
      const short = kind === "line" ? Math.hypot((a[0] - b[0]) * w, (a[1] - b[1]) * h) < 12 : narrow(points, w, h);
      if (short) issues.push({ layer: { kind }, message: legends[kind] + "可用空间较窄，请确认脚点能连续出现",
        vertices: [], edges: [], warning: true });
      if (covered === "partial") issues.push({ layer: { kind }, message: legends[kind] + "部分被隐私遮挡，请核对可见范围",
        vertices: [], edges: [], warning: true });
    }
  }
  if (coverage) {
    for (const [index, zone] of geometry.zones.entries()) {
      if (coverage(zone.polygon) === "full") issues.push({ layer: { kind: "zones", index },
        message: "统计区 " + (index + 1) + " 可能完全被隐私遮挡，请核对可见范围", vertices: [], edges: [], warning: true });
    }
  }
  return issues;
}
