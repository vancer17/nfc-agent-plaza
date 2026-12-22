/** 标定草稿的图层选择、点编辑与差异摘要。最终几何判定由边缘端对整份计划执行。 */
import type { Draft, Geometry, Point } from "@/domain/calibration";

/** 编辑历史只包含几何和名称，不保留帧、口令或凭据。 */
export type Drawing = Pick<Draft, "geometry" | "names">;
/** 每条门线有三种工具，其他图层用数组位置定位当前编辑对象。 */
export type Layer = { kind: "line" | "outside" | "inside" } |
  { kind: "exclude" | "heat_exclude" | "position_regions" | "zones"; index: number };
/** 绘制层名称与单镜业务口径一一对应。 */
export const legends = {
  /** 仅穿过线段才可能产生进出事件。 */
  line: "门线",
  /** 进入动线的起点。 */
  outside: "门外确认区",
  /** 进入动线的终点。 */
  inside: "门内确认区",
  /** 独立统计到访和停留。 */
  zones: "统计区",
  /** 仅核准能可靠定位脚点的范围。 */
  position_regions: "位置核准区",
  /** 供分析与预览共同使用。 */
  exclude: "隐私遮挡",
  /** 仅排除热度，不遮蔽画面。 */
  heat_exclude: "热力排除",
};

/** 已批准的隐私遮挡在普通编辑模式下只能查看。 */
export function locked(layer: Layer, approved: Geometry): boolean {
  return layer.kind === "exclude" && layer.index < approved.exclude.length;
}

/** 解析当前图形的顶点，撤销后不存在的图形按未选择处理。 */
export function vertices(geometry: Geometry, layer: Layer): Point[] | undefined {
  if ("index" in layer) return layer.kind === "zones" ? geometry.zones[layer.index]?.polygon : geometry[layer.kind][layer.index];
  return geometry.door?.[layer.kind];
}

/** 只替换正在操作的图形，撤销历史与已批准的版本保持不变。 */
export function replace(drawing: Drawing, layer: Layer, points: Point[], approved: Geometry): Drawing {
  const { geometry } = drawing;
  if (locked(layer, approved) || !vertices(geometry, layer) || points.length > (layer.kind === "line" ? 2 : 64)) return drawing;
  if ("index" in layer) {
    if (layer.kind === "zones") {
      const zones = geometry.zones.slice();
      zones[layer.index] = { ...zones[layer.index], polygon: points };
      return { ...drawing, geometry: { ...geometry, zones } };
    }
    const polygons = geometry[layer.kind].slice();
    polygons[layer.index] = points;
    return { ...drawing, geometry: { ...geometry, [layer.kind]: polygons } };
  }
  if (!geometry.door) return drawing;
  return { ...drawing, geometry: { ...geometry, door: { ...geometry.door, [layer.kind]: points } } };
}

/** 枚举已有图层，未完成的图层也必须能在重开草稿后继续编辑。 */
export function layers(geometry: Geometry): Layer[] {
  const items: Layer[] = [];
  for (const kind of ["position_regions", "zones", "heat_exclude", "exclude"] as const) {
    for (let index = 0; index < geometry[kind].length; index++) items.push({ kind, index });
  }
  if (geometry.door) items.push({ kind: "outside" }, { kind: "inside" }, { kind: "line" });
  return items;
}

/** 根据当前通道生成稳定业务标识，用户改显示名不影响历史口径。跨通道冲突由整计划预检发现。 */
export function nextKey(channel: string, geometry: Geometry, kind: "door" | "zone"): string {
  const keys = new Set(geometry.zones.map(/** 收集已使用的分区标识。 */ (zone): string => zone.key));
  if (geometry.door) keys.add(geometry.door.key);
  const stem = kind + "-" + channel.slice(0, 36);
  let index = 1;
  while (keys.has(stem + "-" + index)) index++;
  return stem + "-" + index;
}

/** 展示实际点位或业务标识变更，名称仅用于帮助定位。 */
export function changes(before: Geometry, after: Geometry): string[] {
  const result: string[] = [];
  if (JSON.stringify(before.door) !== JSON.stringify(after.door)) {
    result.push(!before.door ? "新增门线及确认区" : !after.door ? "移除门线及确认区" : "调整门线或内外确认区");
  }
  for (const kind of ["zones", "position_regions", "exclude", "heat_exclude"] as const) {
    const left = before[kind], right = after[kind];
    if (JSON.stringify(left) === JSON.stringify(right)) continue;
    result.push(legends[kind] + (left.length === right.length ? "点位调整" : " " + left.length + " → " + right.length + " 个"));
  }
  return result;
}
