/** 单镜几何编辑工具。按当前步骤提供遮挡、门线或分区操作，不允许修改采集或分析开关。 */
import type { JSX } from "react";
import { ArrowRightLeft, Check, Eraser, LockKeyhole, Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import type { Geometry } from "@/domain/calibration";
import { legends, locked, nextKey, replace, vertices, type Drawing, type Layer } from "./drawing";
import type { Tool } from "./stage";
import styles from "./editor.module.css";

/** 与工具栏一致的步骤，不将界面状态写入计划。 */
export type Step = "mask" | "position" | "door" | "zone" | "review";
/** 已批准几何用于锁定遮挡，其余修改统一进入上层撤销栈。 */
interface ToolsProps {
  step: Step;
  channel: string;
  drawing: Drawing;
  approved: Geometry;
  active: Layer | null;
  choose: (layer: Layer | null, open?: boolean) => void;
  edit: (drawing: Drawing) => void;
  sketching: boolean;
  tool: Tool;
  assist: boolean;
  setAssist: (value: boolean) => void;
  hidden: string[];
  toggle: (key: string) => void;
}

/** 分组选择或新增一项，实际坐标由单镜画布编辑。 */
export function Tools({ step, channel, drawing, approved, active, choose, edit,
  tool, assist, setAssist, hidden, toggle, sketching }: ToolsProps): JSX.Element {
  const { geometry, names } = drawing;
  const { door } = geometry;
  const points = active && vertices(geometry, active);
  const key = active?.kind === "zones" ? geometry.zones[active.index]?.key :
    active && !("index" in active) ? door?.key : undefined;
  const readonly = active && locked(active, approved);

  /** 不把新图形的默认坐标伪装成已确认的业务区。 */
  function add(kind: "exclude" | "heat_exclude" | "position_regions" | "zones"): void {
    const index = geometry[kind].length;
    if (index >= 16) return;
    if (kind === "zones") {
      const item = { key: nextKey(channel, geometry, "zone"), polygon: [] };
      if (hidden.includes(item.key)) toggle(item.key);
      edit({ geometry: { ...geometry, zones: [...geometry.zones, item] }, names });
    } else edit({ geometry: { ...geometry, [kind]: [...geometry[kind], []] }, names });
    choose({ kind, index }, true);
  }

  /** 门线及两侧区域可按任意顺序绘制，首次落笔前建立一份共享业务键。 */
  function doorPart(kind: "line" | "inside" | "outside"): void {
    if (!door) edit({ geometry: { ...geometry, door: {
      key: nextKey(channel, geometry, "door"), line: [], inside: [], outside: [],
    } }, names });
    choose({ kind });
  }

  /** 门内外互换只改变业务含义。线、点序和其他图层保持原样。 */
  function swap(): void {
    if (!door) return;
    edit({ geometry: { ...geometry, door: { ...door, outside: door.inside, inside: door.outside } }, names });
    choose({ kind: "line" });
  }

  /** 只清空选中的单个对象。 */
  function redraw(): void {
    if (!active || readonly) return;
    edit(replace(drawing, active, [], approved));
    choose(active, active.kind !== "line");
  }

  /** 移除图形和对应展示名，历史已生效几何仍由发布服务管理。 */
  function remove(): void {
    if (!active || readonly) return;
    const next = { ...geometry };
    const labels = { ...names };
    if ("index" in active) {
      if (active.kind === "zones") next.zones = geometry.zones.filter(
        /** 保留其余统计区。 */ (_, i): boolean => i !== active.index);
      else next[active.kind] = geometry[active.kind].filter(
        /** 只删除选中的未锁定图形。 */ (_, i): boolean => i !== active.index);
    } else delete next.door;
    if (key) delete labels[key];
    edit({ geometry: next, names: labels });
    choose(null);
  }

  /** 当前选项的颜色和点数与画面内图形保持一致。 */
  function item(layer: Layer): JSX.Element {
    const path = vertices(geometry, layer)!;
    const label = layer.kind === "zones" && names[geometry.zones[layer.index].key] ||
      legends[layer.kind] + ("index" in layer ? " " + (layer.index + 1) : "");
    const zone = layer.kind === "zones" ? geometry.zones[layer.index].key : null;
    const visible = !zone || !hidden.includes(zone);
    return <div className={styles.row} key={layer.kind + ("index" in layer ? layer.index : "")}>
      <button type="button"
      className={styles.item} aria-pressed={!!points && path === points} aria-label={label}
      onClick={/** 切换编辑对象不影响已绘制顶点。 */ (): void => choose(layer)}>
      <i data-layer={layer.kind} />{label}
      <small>{locked(layer, approved) && <LockKeyhole size={13} />}
        {layer.kind === "exclude" && !locked(layer, approved) && "未生效 · "}
        {path.length}{layer.kind === "line" ? " / 2" : ""} 点</small>
      </button>
      {zone && <button type="button" aria-label={(visible ? "隐藏" : "显示") + label}
        onClick={/** 隐藏后暂停编辑，重新选中可在画布上显示。 */ (): void => {
          if (visible && points === path) choose(null);
          toggle(zone);
        }}>{visible ? <Eye size={15} /> : <EyeOff size={15} />}</button>}
    </div>;
  }

  /** 遮挡、热度排除与统计区的上限相互独立。 */
  function group(kind: "exclude" | "heat_exclude" | "position_regions" | "zones", button: string): JSX.Element {
    const rows = geometry[kind];
    return <div className={styles.group}>
      {rows.map(/** 当前图形位置来自草稿顺序。 */ (_, index): JSX.Element => item({ kind, index }))}
      <button type="button" className={styles.add} disabled={rows.length >= 16}
        onClick={/** 追加后自动选中画布工具。 */ (): void => add(kind)}><Plus size={16} />{button}</button>
    </div>;
  }

  return <>
    {step === "mask" && <>
      <h2>隐私遮挡 <small>{geometry.exclude.length} / 16</small></h2>
      <p>现有遮挡已锁定。新增遮挡仅作草稿预览，发布后生效，不改变原始录像。</p>
      {group("exclude", "追加遮挡")}
      <h2>热力排除 <small>{geometry.heat_exclude.length} / 16</small></h2>
      <p>仅从热力图排除桌面等区域，画面仍然可见。</p>
      {group("heat_exclude", "添加热力排除")}
    </>}
    {step === "position" && <>
      <h2>位置核准区 <small>{geometry.position_regions.length} / 16</small></h2>
      <p>圈出能够可靠定位行人脚点的范围。桌椅遮挡、脚点不可见的区域不应核准；移机后需重新绘制。</p>
      <p>未核准的位置不会用于区域人数、过线和热力统计；缺少位置证据显示为未知。</p>
      {group("position_regions", "添加位置核准区")}
    </>}
    {step === "door" && <>
      <p>分别绘制门线和两侧区域，箭头应指向店内。仅统计分区时可跳过门线。</p>
      <div className={styles.group}>
        {(["line", "outside", "inside"] as const).map(/** 只选择当前要画的业务对象。 */ (kind): JSX.Element => {
          const label = kind === "line" ? "进出门线" : legends[kind];
          const count = door?.[kind].length ?? 0;
          return <button key={kind} type="button" className={styles.item} aria-label={label}
            aria-pressed={active?.kind === kind}
            onClick={/** 使用同一门线的原有顶点继续编辑。 */ (): void => doorPart(kind)}>
            <i data-layer={kind} />{label}<small>{count ? count + " 点" : "待绘制"}</small>
          </button>;
        })}
      </div>
      <div className={styles.doorActions}>
        <label><input type="checkbox" checked={assist}
          onChange={/** 辅助开关只影响当前画布，不写入计划。 */ (event): void => setAssist(event.target.checked)} />绘制辅助</label>
        <button type="button" disabled={!door?.outside.length || !door.inside.length} onClick={swap}>
          <ArrowRightLeft size={15} />交换门内外</button>
      </div>
      {active?.kind === "line" && <p>沿门口拖出直线或点选两端。只有跨过实线的轨迹才参与计数。</p>}
      {(active?.kind === "inside" || active?.kind === "outside") &&
        <p>{!assist ? "自由绘制中，提交前请在复核中预检。" : tool === "select" ? "拖动时可预览两侧范围。" : door?.line.length === 2 ?
          "灰色斜纹侧不可落点。若需跨线编辑，可关闭绘制辅助。" : "可先画区域，再画门线。"}</p>}
    </>}
    {step === "zone" && <>
      <h2>统计区 <small>{geometry.zones.length} / 16</small></h2>
      <p>默认保留全视野。圈出等候区等业务区域，分别统计人数、到访与停留。</p>
      {group("zones", "添加统计区")}
    </>}
    {active && points && <div className={styles.options}>
      {active.kind !== "line" && <b>{legends[active.kind]} <small>　{points.length} / 64 点</small></b>}
      {readonly ? <p>已批准的隐私遮挡不能移动或删除。需要缩小时请联系现场负责人。</p> : <>
        {active.kind !== "line" && (tool === "rect" ? <p>拖出矩形对角，松开后可继续调整四个顶点。</p> : sketching ? <>
          <p>至少点选 3 点。点首点或双击可完成绘制。</p>
          <button type="button" disabled={points.length < 3} className={styles.primary}
            onClick={/** 结束绘制后允许在任意边插点。 */ (): void => choose(active)}>
            <Check size={16} />完成绘制</button>
        </> : <p>点击边界或加号插点。选中顶点后可拖动、用方向键微调或删除。{points.length === 3 && "三角形至少保留 3 点。"}
          {points.length >= 64 && "顶点已满，可先删点。"}
          </p>)}
        {key && <label>显示名称
          <input value={names[key] ?? ""} placeholder={active.kind === "zones" ? "例如等候区" : "例如正门"}
            maxLength={40} onChange={/** 仅改变草稿展示名，不重命名业务标识。 */ (event): void => {
              const labels = { ...names };
              if (event.target.value) labels[key] = event.target.value;
              else delete labels[key];
              edit({ geometry, names: labels });
            }} />
          <small>统计标识　{key}</small>
        </label>}
        <div className={styles.row}>
          <button type="button" disabled={!points.length} onClick={redraw}><Eraser size={15} />重画</button>
          <button type="button" className={styles.delete} onClick={remove}>
            <Trash2 size={15} />删除{"index" in active ? legends[active.kind] : "整条门线"}</button>
        </div>
      </>}
    </div>}
  </>;
}
