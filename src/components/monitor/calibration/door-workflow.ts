/** 手绘门口规则的可选辅助。只推导当前一笔的可画半平面，不生成或改写任何业务区域。 */
import type { Geometry, Point } from "@/domain/calibration";
import { lineSide, type Side } from "./door-geometry";

/** 单镜的进出规则。 */
type Door = NonNullable<Geometry["door"]>;

/** 压线点不参与方向判定。已落笔的点跨线时，无法推断唯一侧别。 */
function commonSide(line: Point[], points: Point[]): Side | 0 {
  let result: Side | 0 = 0;
  for (const point of points) {
    const sign = lineSide(line, point);
    if (result && sign && result !== sign) return 0;
    if (sign) result = sign;
  }
  return result;
}

/** 画方向箭头时只采用完整的多边形。 */
export function polygonSide(line: Point[], points: Point[]): Side | 0 {
  return points.length < 3 ? 0 : commonSide(line, points);
}

/** 对侧已有明确区域时以它为准。否则以本侧第一个不压线的点为准，旧稿含冲突时保持自由编辑。 */
export function forbiddenSide(door: Door, kind: "inside" | "outside", candidate: Point[] = []): Side | 0 {
  const other = kind === "inside" ? door.outside : door.inside;
  const opposite = commonSide(door.line, other);
  const own = commonSide(door.line, door[kind]);
  if (opposite) return opposite === own ? 0 : opposite;
  if (other.some(/** 跨线的对侧没有唯一方向。 */ (p): boolean => !!lineSide(door.line, p))) return 0;
  // 矩形首角可能恰落在斜门线上，应以第一个离线的角判断是否有其余角越界。
  const anchor = !door[kind].length && candidate.find(/** 压线点对两侧都合法。 */ (p): boolean => !!lineSide(door.line, p));
  const first = own || (anchor ? lineSide(door.line, anchor) : 0);
  return first === 1 ? -1 : first === -1 ? 1 : 0;
}

/** 原图与禁画半平面的交集。只裁灰色辅助层，不裁用户的图形。 */
export function forbiddenArea(line: Point[], sign: Side): Point[] {
  const corners: Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
  const area: Point[] = [];
  if (line.length !== 2) return area;
  const [a, b] = line;
  /** 使用与 lineSide 相同方向的叉积，保留连续值计算边界交点。 */
  function cross([x, y]: Point): number {
    return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
  }
  for (const [i, p] of corners.entries()) {
    const q = corners[(i + 1) % 4];
    const before = lineSide(line, p), after = lineSide(line, q);
    if (!before || before === sign) area.push(p);
    if (before * after < 0) {
      const t = cross(p) / (cross(p) - cross(q));
      area.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
    }
  }
  return area;
}
