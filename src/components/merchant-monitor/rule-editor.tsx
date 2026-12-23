/**
 * 门店监控的单机位标定。编辑器只接收冻结帧，在本地预览未完成的几何图形。
 * 已校验的规则才交给父层保存，调试画面与编辑器共用同一原始画幅的 SVG 叠层。
 */
"use client";

import { useState, type MouseEvent, type PointerEvent } from "react";
import { ArrowDownUp, Check, Info, MousePointer2, Pencil, Pentagon, ScanLine, Trash2, Undo2, X } from "lucide-react";
import { isValidPolygon, monitorRuleSchema, RULE_LIMITS, type MonitorRule, type Point } from "@/domain/monitor-rules";
import { createAnonymousId } from "@/lib/anonymous-id";
import styles from "./rule-editor.module.css";

/** 冻结帧和已完成的规则由父层持有。未完成操作期间父层可暂停保存和发布。 */
interface EditorProps {
  image: string;
  rule: MonitorRule;
  onChange: (rule: MonitorRule) => void;
  onPendingChange?: (pending: boolean) => void;
}

/** 数字表示区域在当前规则中的序号，门线独立于区域。 */
type Selection = "line" | number | null;

/** 绘制与改名互斥，取消时不影响已完成的规则。 */
type Draft =
  | { kind: "line"; points: Point[] }
  | { kind: "zone"; points: Point[]; name: string }
  | { kind: "rename"; index: number; name: string };

/** 跟踪单次顶点移动，松手前仅更新预览。 */
type Drag = { pointerId: number; index: number; point: Point; startX: number; startY: number };

const lineColor = "#ffbe38";
const colors = ["#20dcde", "#a995ff", "#56e28c", "#ff83b8", "#70afff"];

/** 使用相同色序标记画面里的区域和侧栏条目。 */
export function zoneColor(index: number): string {
  return colors[index % colors.length];
}

/** 将归一化坐标映射到 SVG 原始画幅。 */
function pixel(point: Point, rule: MonitorRule): Point {
  return { x: point.x * rule.width, y: point.y * rule.height };
}

/** 将开放或闭合路径的顶点转成 SVG 坐标串。 */
function vertices(points: Point[], rule: MonitorRule): string {
  return points.map(
    /** 两轴按各自的画幅尺寸缩放。 */
    point => `${point.x * rule.width},${point.y * rule.height}`,
  ).join(" ");
}

/** 将指针位置映射回画幅内，拖出边界时顶点停在最近的边缘。 */
function position(event: MouseEvent, rect: DOMRect): Point {
  return {
    x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
  };
}

/** 在原始像素平面求垂线，避免非正方形画幅下归一化坐标扭曲进店方向。 */
function EntryLine({ rule, line, scale }: { rule: MonitorRule; line: NonNullable<MonitorRule["line"]>; scale: number }) {
  const a = pixel(line.a, rule), b = pixel(line.b, rule);
  const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2;
  const angle = Math.atan2(b.y - a.y, b.x - a.x) + (line.reverse ? Math.PI : 0);
  const dx = -Math.sin(angle) * scale, dy = Math.cos(angle) * scale;
  // 门线贴近边缘时保留完整箭头，文字移到箭尾一侧。
  const arrowX = Math.max(10 * scale, Math.min(rule.width - 10 * scale, x + 28 * dx)) - 28 * dx;
  const arrowY = Math.max(10 * scale, Math.min(rule.height - 10 * scale, y + 28 * dy)) - 28 * dy;
  const nearEdge = Math.min(x + 43 * dx, rule.width - x - 43 * dx, y + 43 * dy, rule.height - y - 43 * dy) < 16 * scale;
  const labelX = Math.max(24 * scale, Math.min(rule.width - 24 * scale, arrowX + (nearEdge ? -43 : 43) * dx));
  const labelY = Math.max(12 * scale, Math.min(rule.height - 12 * scale, arrowY + (nearEdge ? -43 : 43) * dy));

  return <g stroke={lineColor} strokeLinecap="round">
    <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} strokeWidth={3} vectorEffect="non-scaling-stroke" />
    <path aria-label="进店方向" transform={`translate(${arrowX} ${arrowY}) rotate(${angle * 180 / Math.PI}) scale(${scale})`}
      d="M0 -24V28 M-9 18L0 28L9 18" fill="none" strokeLinejoin="round" strokeWidth={4} />
    <text x={labelX} y={labelY} fill={lineColor}>进店</text>
  </g>;
}

/** 复用在编辑和调试画面，外层 SVG 的 viewBox 应覆盖完整原始画幅。 */
export function RuleOverlay({ rule }: { rule: MonitorRule }) {
  const scale = Math.min(rule.width / 600, rule.height / 340);
  return <g className={styles.overlay} fontSize={13 * scale} pointerEvents="none" textAnchor="middle" dominantBaseline="central">
    {rule.zones.map(
      /** 以顶点均值定位简短标签，完整名称保留在侧栏。 */
      (zone, index) => {
        let x = 0, y = 0;
        for (const point of zone.points) {
          x += point.x * rule.width / zone.points.length;
          y += point.y * rule.height / zone.points.length;
        }
        const label = zone.name.length > 9 ? zone.name.slice(0, 8) + "…" : zone.name;
        const margin = label.length * 6.5 * scale;
        const color = zoneColor(index);
        return <g key={zone.id}>
          <polygon points={vertices(zone.points, rule)} stroke={color} fill={color} fillOpacity={.2}
            strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          <text x={Math.max(margin, Math.min(rule.width - margin, x))}
            y={Math.max(12 * scale, Math.min(rule.height - 12 * scale, y))} fill="white">{label}</text>
        </g>;
      },
    )}
    {rule.line && <EntryLine rule={rule} line={rule.line} scale={scale} />}
  </g>;
}

/** 拖动只替换当前顶点，原规则可用于无损取消、校验失败回退及撤销。 */
function moved(rule: MonitorRule, selected: Selection, index: number, point: Point): MonitorRule {
  if (selected === "line" && rule.line) {
    return { ...rule, line: { ...rule.line, [index === 0 ? "a" : "b"]: point } };
  }
  if (typeof selected !== "number") return rule;
  const zones = rule.zones.slice();
  const points = zones[selected].points.slice();
  points[index] = point;
  zones[selected] = { ...zones[selected], points };
  return { ...rule, zones };
}

/** 仅将已完成且合法的操作加入本机位撤销记录，绘制中的点可以逐个撤销。 */
export function RuleEditor({ rule, image, onChange, onPendingChange }: EditorProps) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, select] = useState<Selection>(null);
  const [history, setHistory] = useState<MonitorRule[]>([]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [cursor, setCursor] = useState<Point | null>(null);
  const [error, setError] = useState("");
  const drawing = draft?.kind === "rename" ? null : draft;
  const preview = drag ? moved(rule, selected, drag.index, drag.point) : rule;
  const handles = selected === "line" && preview.line ? [preview.line.a, preview.line.b]
    : typeof selected === "number" ? preview.zones[selected]?.points : null;
  const color = selected === "line" || drawing?.kind === "line" ? lineColor
    : zoneColor(typeof selected === "number" ? selected : rule.zones.length);
  const size = Math.min(rule.width / 600, rule.height / 340);

  /** 选择图形时清理上一次操作提示。 */
  function choose(target: Selection): void {
    select(target);
    setError("");
  }

  /** 通知父层一次状态切换，逐点绘制及拖动过程不触发父层更新。 */
  function begin(next: Draft | null): void {
    setDraft(next);
    setCursor(null);
    choose(null);
    onPendingChange?.(next !== null);
  }

  /** 新区域总是有不冲突的初始名称，允许之后再改名。 */
  function startZone(): void {
    const names = new Set(rule.zones.map(
      /** 仅名称参与去重，序号可以在删除后复用。 */
      zone => zone.name,
    ));
    let index = 1;
    while (names.has(`区域 ${index}`)) index++;
    begin({ kind: "zone", points: [], name: `区域 ${index}` });
  }

  /** 复用服务端的几何、命名与数量约束，失败时保留绘制中的点。 */
  function commit(next: MonitorRule, target: Selection): void {
    const result = monitorRuleSchema.safeParse(next);
    if (!result.success) {
      if (target === "line") setError("门线两端不能重合，请重新选择端点。");
      else if (typeof target === "number" && !isValidPolygon(next.zones[target].points)) {
        setError("区域不能自交、折返或面积为零，请调整顶点。");
      } else setError("请填写有效的区域名称，名称不能重复。");
      return;
    }
    setHistory([...history.slice(-39), rule]);
    if (draft) begin(null);
    choose(target);
    onChange(result.data);
  }

  /** 改名保留区域标识，新建区域只在闭合时生成标识。 */
  function finishZone(): void {
    if (!draft || draft.kind === "line") return;
    const zones = rule.zones.slice();
    if (draft.kind === "rename") {
      zones[draft.index] = { ...zones[draft.index], name: draft.name };
      commit({ ...rule, zones }, draft.index);
    } else if (draft.points.length >= 3) {
      zones.push({ id: createAnonymousId(), name: draft.name, points: draft.points });
      commit({ ...rule, zones }, zones.length - 1);
    }
  }

  /** 命中起点可闭合区域，门线在第二次点击后即生效。 */
  function addPoint(event: MouseEvent<SVGSVGElement>): void {
    if (!drawing) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const point = position(event, rect);
    const { points } = drawing;
    if (drawing.kind === "line" && points.length) {
      commit({ ...rule, line: { a: points[0], b: point, reverse: false } }, "line");
      return;
    }
    if (points.length >= 3 && Math.hypot((point.x - points[0].x) * rect.width, (point.y - points[0].y) * rect.height) <= 10) {
      finishZone();
      return;
    }
    if (points.length >= RULE_LIMITS.points) {
      setError(`最多可选 ${RULE_LIMITS.points} 个顶点，请闭合区域。`);
      return;
    }
    setError("");
    setDraft({ ...drawing, points: [...points, point] });
  }

  /** 只跟踪已捕获的指针，预览跟随鼠标或触控笔。 */
  function move(event: PointerEvent<SVGSVGElement>): void {
    if (drag && event.pointerId === drag.pointerId) {
      setDrag({ ...drag, point: position(event, event.currentTarget.getBoundingClientRect()) });
    } else if (drawing?.points.length && event.pointerType !== "touch") {
      setCursor(position(event, event.currentTarget.getBoundingClientRect()));
    }
  }

  /** 仅在松手时校验并提交一次，非法结果直接回到拖动前的位置。 */
  function drop(event: PointerEvent<SVGSVGElement>): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    setDrag(null);
    if (event.clientX === drag.startX && event.clientY === drag.startY) return;
    const point = position(event, event.currentTarget.getBoundingClientRect());
    commit(moved(rule, selected, drag.index, point), selected);
  }

  /** 绘制中只撤销本次选点，其他时候恢复上一个完整规则。 */
  function undo(): void {
    setError("");
    if (drawing) {
      setDraft({ ...drawing, points: drawing.points.slice(0, -1) });
    } else if (!draft && history.length) {
      choose(null);
      setHistory(history.slice(0, -1));
      onChange(history[history.length - 1]);
    }
  }

  const hint = drawing?.kind === "line" ? (drawing.points.length ? "点击终点，箭头指向进店一侧。" : "依次点击门线的起点和终点。")
    : drawing ? `已选 ${drawing.points.length} 点，${drawing.points.length < 3 ? "至少需要 3 个顶点。" : "点击起点或完成区域以闭合。"}`
    : selected !== null ? "拖动圆点调整位置。" : rule.line || rule.zones.length
      ? "点击图形或列表中的名称进行编辑。" : "选择绘制门线或区域，再在画面上选点。";

  return <section className={styles.editor} aria-label="规则绘制">
    <div className={styles.layout}>
      <div className={styles.main}>
        <div className={styles.tools}>
          <button type="button" disabled={!!draft} aria-pressed={drawing?.kind === "line"}
            onClick={/** 暂存新线，选定终点前保留原门线。 */ () => begin({ kind: "line", points: [] })}>
            <ScanLine size={16} />{rule.line ? "重画门线" : "绘制门线"}
          </button>
          <button type="button" disabled={!!draft || rule.zones.length >= RULE_LIMITS.zones}
            aria-pressed={drawing?.kind === "zone"} onClick={startZone}>
            <Pentagon size={16} />绘制区域
          </button>
          <button type="button" disabled={drawing ? !drawing.points.length : !!draft || !history.length}
            onClick={undo}><Undo2 size={16} />撤销</button>
        </div>
        <svg className={styles.canvas} aria-label="标定画面" data-drawing={!!drawing} data-editing={!!handles}
          viewBox={`0 0 ${rule.width} ${rule.height}`} style={{ maxWidth: `${60 * rule.width / rule.height}dvh` }}
          onClick={addPoint} onPointerMove={move} onPointerUp={drop}
          onPointerCancel={/** 系统手势打断拖动时丢弃预览。 */ () => setDrag(null)}
          onPointerLeave={/** 移出画幅后去掉辅助虚线。 */ () => setCursor(null)}>
          <image width={rule.width} height={rule.height} href={image} preserveAspectRatio="none"
            onClick={/** 点击空白画面退出顶点拖动。 */ () => !draft && choose(null)} />
          <RuleOverlay rule={preview} />
          {!draft && <g className={styles.targets}>
            {rule.zones.map(
              /** 命中任一区域即可调整其顶点，重叠时也可以从列表选择。 */
              (zone, index) => <polygon key={zone.id} points={vertices(zone.points, rule)}
                fill="transparent" onClick={/** 选中画面内的区域。 */ () => choose(index)} />,
            )}
            {rule.line && <polyline points={vertices([rule.line.a, rule.line.b], rule)} fill="none"
              stroke="transparent" strokeWidth={18} vectorEffect="non-scaling-stroke"
              onClick={/** 显示可拖动的门线两端。 */ () => choose("line")} />}
          </g>}
          {drawing && <g fill={color} stroke={color} pointerEvents="none">
            <polyline points={vertices(drawing.points, rule)} strokeWidth={2} fill="none" vectorEffect="non-scaling-stroke" />
            {cursor && drawing.points.length > 0 && <polyline
              points={vertices([drawing.points[drawing.points.length - 1], cursor], rule)}
              strokeWidth={2} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />}
            {drawing.points.map(
              /** 起点用更大的圆点标出，方便触控闭合。 */
              (point, index) => <circle key={index} cx={point.x * rule.width} cy={point.y * rule.height}
                r={(index === 0 ? 6 : 4) * size} stroke="white" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />,
            )}
          </g>}
          {!draft && handles?.map(
            /** 透明触控圆扩大拖动范围，不遮挡原画。 */
            (point, index) => <g key={index} transform={`translate(${point.x * rule.width} ${point.y * rule.height})`}>
              <circle r={5 * size} stroke={color} fill="white" strokeWidth={2} vectorEffect="non-scaling-stroke" />
              <circle r={5 * size} fill="transparent" stroke="transparent" strokeWidth={18}
                vectorEffect="non-scaling-stroke" className={styles.handle} aria-label={`拖动顶点 ${index + 1}`}
                onPointerDown={
                  /** 捕获指针，移出画面后仍能可靠松手。 */
                  event => {
                    if (drag || event.button !== 0) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDrag({ pointerId: event.pointerId, index, point, startX: event.clientX, startY: event.clientY });
                  }
                } />
            </g>,
          )}
        </svg>
        <div className={styles.feedback}>
          {error ? <span role="alert">{error}</span> : <span role="status"><MousePointer2 size={14} />{hint}</span>}
          {drawing && <div className={styles.actions}>
            <button type="button" onClick={/** 放弃未完成的选点。 */ () => begin(null)}>取消绘制</button>
            {drawing.kind === "zone" && <button type="button" className={styles.primary}
              disabled={drawing.points.length < 3} onClick={finishZone}>完成区域</button>}
          </div>}
        </div>
      </div>
      <aside className={styles.sidebar}>
        <div className={styles.block}>
          <h3><ScanLine size={16} />进店门线</h3>
          {rule.line ? <div className={styles.row} data-selected={selected === "line"}>
            <button type="button" disabled={!!draft} aria-pressed={selected === "line"}
              onClick={/** 从列表选中进店门线。 */ () => choose("line")}>
              <i style={{ background: lineColor }} />门线
            </button>
            <button type="button" disabled={!!draft} onClick={
              /** 仅反转方向，不交换两端点。 */
              () => rule.line && commit({ ...rule, line: { ...rule.line, reverse: !rule.line.reverse } }, "line")
            }><ArrowDownUp size={14} />反转方向</button>
            <button type="button" disabled={!!draft} className={styles.remove} aria-label="删除门线"
              onClick={/** 删除门线并保留所有区域。 */ () => commit({ ...rule, line: null }, null)}><Trash2 size={15} /></button>
          </div> : <p>在入口处画一条线，让箭头指向店内。</p>}
        </div>
        <div className={styles.block}>
          <h3><Pentagon size={16} />统计区域 <small>{rule.zones.length} / {RULE_LIMITS.zones}</small></h3>
          {draft && draft.kind !== "line" && <div className={styles.name}>
            <input aria-label="区域名称" maxLength={RULE_LIMITS.name} value={draft.name} placeholder="区域名称"
              onChange={/** 确认前只修改本地名称。 */ event => setDraft({ ...draft, name: event.target.value })}
              onKeyDown={
                /** 回车确认改名，输入法候选词确认时留在输入框。 */
                event => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  if (draft.kind === "rename") finishZone();
                }
              } />
            {draft.kind === "rename" && <>
              <button type="button" onClick={finishZone} aria-label="确认名称"><Check size={16} /></button>
              <button type="button" onClick={/** 恢复原名。 */ () => begin(null)} aria-label="取消改名"><X size={16} /></button>
            </>}
          </div>}
          {rule.zones.length ? <div className={styles.zones}>
            {rule.zones.map(
              /** 每一项可独立选取、改名和删除，重叠区域不依赖画面上的命中顺序。 */
              (zone, index) => <div key={zone.id} className={styles.row} data-selected={selected === index}>
                <button type="button" disabled={!!draft} aria-pressed={selected === index}
                  onClick={/** 从名称定位到区域顶点。 */ () => choose(index)}>
                  <i style={{ background: zoneColor(index) }} /><span title={zone.name}>{zone.name}</span>
                </button>
                <button type="button" disabled={!!draft} aria-label={`重命名${zone.name}`}
                  onClick={/** 用原名初始化输入。 */ () => begin({ kind: "rename", index, name: zone.name })}><Pencil size={15} /></button>
                <button type="button" disabled={!!draft} aria-label={`删除${zone.name}`} className={styles.remove}
                  onClick={
                    /** 按稳定标识移除单个区域。 */
                    () => commit({ ...rule, zones: rule.zones.filter(/** 保留其余区域。 */ item => item.id !== zone.id) }, null)
                  }>
                  <Trash2 size={15} />
                </button>
              </div>,
            )}
          </div> : !drawing && <p>沿货架或通道边界依次选点，闭合成一个区域。</p>}
          <p className={styles.note}><Info size={14} />重叠部分会在各区域分别统计。</p>
        </div>
      </aside>
    </div>
  </section>;
}
