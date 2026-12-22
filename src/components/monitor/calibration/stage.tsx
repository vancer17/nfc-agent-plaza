/** 定格与 SVG 编辑图层。命中、旋转和预览只在浏览器内完成，一次手势向草稿提交一次归一化几何。 */
"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent } from "react";
import { MousePointer2, Pentagon, RectangleHorizontal, Slash, Hand, Maximize, Minus, Plus, RotateCw, Undo2, Redo2, Trash2 } from "lucide-react";
import type { CalibrationFrame, Geometry, Point } from "@/domain/calibration";
import { layers, legends, locked, vertices, type Layer } from "./drawing";
import { fit, nudge, pick, project, type Projection, type View } from "./projection";
import { adjust, centerPoint, hitTest, type Hit } from "./hit-testing";
import { lineSide, type Issue } from "./door-geometry";
import { forbiddenSide } from "./door-workflow";
import { ForbiddenMask, guideLayout, GuideLabels } from "./forbidden-mask";
import styles from "./editor.module.css";
import canvas from "./stage.module.css";

/** 先选用途再选绘制方式，切换工具不改变既有点列。 */
export type Tool = "select" | "line" | "rect" | "polygon";

/** 单帧编辑上下文。外层决定图层权限、撤销历史与预检定位。 */
interface StageProps {
  tool?: Tool;
  setTool?: (tool: Tool) => void;
  chooseLayer?: (layer: Layer | null) => void;
  assist?: boolean;
  hidden?: string[];
  frame: CalibrationFrame;
  geometry: Geometry;
  active: Layer | null;
  change?: (points: Point[]) => void;
  undo?: () => void;
  redo?: () => void;
  sketching?: boolean;
  finish?: () => void;
  issues?: Issue[];
  focusIssue?: Issue | null;
  selectionEpoch?: number;
}

/** 按下时冻结目标和点序，切换图层或历史版本时取消未提交手势。 */
interface Gesture {
  pointer: number;
  start: Point;
  pan: Point | null;
  source: Point[] | null;
  hit: Hit | null;
  epoch: number;
  threshold: number;
}

/** 拖动中的局部预览，不写回持久化数据。 */
interface Preview {
  points: Point[];
  index: number;
}

const origin: View = { pan: [0, 0], zoom: 1, turns: 0 };

/** 区分同类区域，同一图层重绘无需重新指定事件目标。 */
function layerId(layer: Layer): string {
  return layer.kind + ("index" in layer ? layer.index : "");
}

/** 将窗口坐标换算到 SVG 内部 CSS 像素，后续用同一个矩阵拒绝留黑区域。 */
function local(event: PointerEvent<SVGSVGElement>): Point {
  const bounds = event.currentTarget.getBoundingClientRect();
  return [event.clientX - bounds.left, event.clientY - bounds.top];
}

/** 从真实的起止位置计算最终几何，按下与抬起之间没有移动事件时仍支持拖线和插点。 */
function preview(action: Gesture, at: Point, matrix: Projection, line: boolean, rect: boolean): Preview | null {
  const { hit, source, start } = action;
  const a = pick(matrix, start), b = pick(matrix, at);
  if (!source || !a || !b) return null;
  const moved = Math.hypot(at[0] - start[0], at[1] - start[1]) >= action.threshold;
  if (rect && !source.length) {
    if (!moved || a[0] === b[0] || a[1] === b[1]) return null;
    return { points: [a, [b[0], a[1]], b, [a[0], b[1]]], index: -1 };
  }
  if (!hit) return moved && line && !source.length ? { points: [a, b], index: 1 } : null;
  const insert = !line && hit.kind === "edge";
  if (!moved && !insert) return null;
  const points = adjust(source, hit, line, moved ? [b[0] - a[0], b[1] - a[1]] : [0, 0]);
  const index = hit.kind === "vertex" ? hit.index : insert ? hit.index + 1 : -1;
  return points === source ? null : { points, index };
}

/** 门线辅助图只表达真实进店法向和侧别检查所用的延长线。 */
function DoorGuides({ door, matrix, extend, arrow }: {
  door: NonNullable<Geometry["door"]>; matrix: Projection; extend: boolean; arrow: Point[];
}): JSX.Element | null {
  const marker = useId();
  if (door.line.length !== 2) return null;
  const [a, b] = door.line.map(/** 在屏幕上延长到画幅边缘并由 SVG 裁剪。 */ (p): Point => project(matrix, p));
  const dx = b[0] - a[0], dy = b[1] - a[1], length = Math.hypot(dx, dy);
  if (!length) return null;
  const factor = Math.hypot(...matrix.slice(0, 4)) / length;
  return <g pointerEvents="none" className={styles.arrow}>
    {extend && <path data-testid="door-extension" stroke="#ffd045" strokeDasharray="6 5" strokeWidth={1.5}
      d={`M${a}l${-dx * factor} ${-dy * factor} M${b}l${dx * factor} ${dy * factor}`} />}
    {!!arrow.length && <>
      <defs><marker id={marker} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="5" markerHeight="5" orient="auto">
        <path d="M0 0 L10 5 L0 10Z" fill="white" />
      </marker></defs>
      <polyline points={arrow.join(" ")} fill="none" stroke="white" strokeWidth={3}
        markerEnd={"url(#" + marker + ")"} aria-label="进店方向" />
    </>}
  </g>;
}

/** 仅在当前工作图层提供编辑目标，所有图层均可显示校验错误。 */
interface OutlineProps {
  layer: Layer;
  pixels: Point[];
  editing: boolean;
  sketching: boolean;
  selected: number;
  issues: Issue[];
  hover: Hit | null;
  matrix: Projection;
  select: (index: number) => void;
  insert?: (index: number) => void;
}

/** 绘制图形、错误位置与加点提示。点击边界任意位置均可插入，中点加号也可用键盘激活。 */
function Outline({ layer, pixels, editing, sketching, selected, issues, hover, matrix, select, insert }: OutlineProps): JSX.Element {
  const Shape = pixels.length < 3 ? "polyline" : "polygon";
  const badPoints = new Set<number>(), badEdges = new Set<number>();
  for (const item of issues) {
    if (layerId(layer) !== layerId(item.layer) || item.warning) continue;
    for (const i of item.vertices) badPoints.add(i);
    for (const i of item.edges) badEdges.add(i);
  }
  return <g data-layer={layer.kind} data-active={editing}>
    <Shape points={pixels.join(" ")} />
    {editing && sketching && pixels.length >= 3 && <line x1={pixels[0][0]} y1={pixels[0][1]}
      x2={pixels.at(-1)![0]} y2={pixels.at(-1)![1]} stroke="#162137" strokeWidth={2.5} strokeDasharray="5 5" />}
    {pixels.map(/** 每条边以起点编号，最后一个点的后继是第一个点。 */ ([x, y], i): JSX.Element => {
      const [u, v] = pixels[(i + 1) % pixels.length];
      const here = hover?.kind === "edge" && hover.index === i;
      const [cx, cy] = here ? project(matrix, hover.point) : [(x + u) / 2, (y + v) / 2];
      const long = Math.hypot(u - x, v - y) >= 58;
      return <g key={i}>
        {badEdges.has(i) && <line data-invalid-edge={i} x1={x} y1={y} x2={u} y2={v} className={canvas.invalid} />}
        {editing && insert && (here || long) && <g className={canvas.add} transform={`translate(${cx} ${cy})`}
          role="button" tabIndex={0} aria-label={legends[layer.kind] + "第 " + (i + 1) + " 条边加点"}
          data-edge-index={i} data-hover={here}
          onFocus={/** 切换到边时原顶点不再是键盘删除目标。 */ (): void => select(-1)}
          onKeyDown={/** 键盘在边中点插入，禁止冒泡至添加中心点的快捷键。 */ (event): void => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            insert(i);
          }}>
          <rect x="-8" y="-8" width="16" height="16" rx="8" />
          <path d="M-4 0H4 M0 -4V4" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />
        </g>}
        {(editing || badPoints.has(i)) && <circle tabIndex={editing ? 0 : undefined} cx={x} cy={y}
          r={selected === i || badPoints.has(i) ? 6.5 : 4.8}
          className={canvas.point} data-invalid={badPoints.has(i)} data-selected={selected === i}
          aria-label={legends[layer.kind] + "顶点 " + (i + 1)}
          onFocus={/** 仅工作图层响应键盘选择。 */ (): void => { if (editing) select(i); }} />}
      </g>;
    })}
  </g>;
}

/** 编辑动作只对当前帧生效。撤销、切层或图形被外部替换时禁止复用旧顶点。 */
export function Stage({
  frame, geometry, active, change, undo, redo, sketching = false, finish,
  tool = active?.kind === "line" ? "line" : "polygon", setTool, chooseLayer, assist = true, hidden = [], issues = [], focusIssue, selectionEpoch = 0,
}: StageProps): JSX.Element {
  const board = useRef<SVGSVGElement>(null);
  const [size, resize] = useState<Point>([0, 0]);
  const [view, setView] = useState<View>(origin);
  const [pan, setPan] = useState(false);
  const [selection, setSelection] = useState<{ index: number; epoch: number; source: Point[] } | null>(null);
  const [hover, setHover] = useState<{ hit: Hit; source: Point[] } | null>(null);
  const [moving, move] = useState<{ drawing: Preview; source: Point[]; epoch: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const focused = useRef<Issue | null>(null);
  const clip = useId();
  const matrix = fit(size, [frame.width, frame.height], view);
  const chosen = active && !locked(active, frame.geometry) ? vertices(geometry, active) ?? null : null;
  const visible = layers(geometry).filter(/** 隐藏只影响本次编辑视图。 */ (layer): boolean =>
    layer.kind !== "zones" || !hidden.includes(geometry.zones[layer.index].key));
  const selected = selection && selection.epoch === selectionEpoch && selection.source === chosen ? selection.index : -1;
  const line = active?.kind === "line";
  const rect = tool === "rect";
  const capacity = line ? 2 : 64;
  const mayDelete = !!chosen?.[selected] && !line && (sketching || chosen.length > 3);
  const mayInsert = chosen && !line && !sketching && chosen.length >= 3 && chosen.length < capacity && !pan;
  const draft = moving && moving.source === chosen && moving.epoch === selectionEpoch ? moving.drawing : null;
  const drawing = draft && active && !("index" in active) && geometry.door
    ? { ...geometry, door: { ...geometry.door, [active.kind]: draft.points } } : geometry;
  const { door } = geometry;
  const side = assist && (active?.kind === "outside" || active?.kind === "inside") ? active.kind : null;
  const drawingSide = side && (tool !== "select" || !!draft);
  const forbidden = drawingSide && door ? forbiddenSide(door, side, rect ? draft?.points : undefined) : 0;
  const { area, arrow, labels } = guideLayout(drawing, forbidden, matrix, size);
  const labelled = labels.some(/** 无法放入画面的标签需在工具栏显示。 */ (item): boolean => item.text === "不可绘制区域");
  const extend = !!drawingSide || (line && tool !== "select") ||
    issues.some(/** 分区错误不需要显示门线延伸。 */ (item): boolean => !item.warning && !("index" in item.layer));
  const highlight = !pan && hover?.source === chosen && !draft ? hover.hit : null;
  const [blocked, setBlocked] = useState<{ epoch: number } | null>(null);

  useEffect(/** 错侧提示只在短时间内可见，切换工具后不保留。 */ (): (() => void) | undefined => {
    if (blocked === null) return;
    const timer = window.setTimeout(/** 移除上一次点击提示。 */ (): void => setBlocked(null), 2000);
    return /** 卸载或新的操作取消旧提示。 */ (): void => window.clearTimeout(timer);
  }, [blocked]);

  useLayoutEffect(/** 仅重新投影，不回写任何草稿坐标。 */ (): (() => void) => {
    const svg = board.current!;
    /** 按 CSS 像素计算，浏览器已经处理物理像素比。 */
    function measure(): void {
      const rect = svg.getBoundingClientRect();
      resize([rect.width, rect.height]);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    measure();
    return /** 隐藏或换帧后释放旧尺寸监听。 */ (): void => observer.disconnect();
  }, []);

  useLayoutEffect(/** 仅在用户请求定位时对准首个问题点，后续拖动不可自动改动视口。 */ (): (() => void) | undefined => {
    if (!focusIssue) { focused.current = null; return; }
    if (focused.current === focusIssue || !chosen || !active || layerId(active) !== layerId(focusIssue.layer)) return;
    const index = focusIssue.vertices[0] ?? focusIssue.edges[0];
    if (!chosen[index] || !size[0] || !size[1]) return;
    const id = requestAnimationFrame(/** 等待画面与图层布局完成，避免选到旧顶点。 */ (): void => {
      focused.current = focusIssue;
      setSelection({ index, source: chosen, epoch: selectionEpoch });
      setPan(false);
      setView(centerPoint(fit(size, [frame.width, frame.height], view), view, chosen[index]));
      board.current?.focus({ preventScroll: true });
    });
    return /** 新请求或换帧取消尚未定位的旧目标。 */ (): void => cancelAnimationFrame(id);
  }, [focusIssue, active, chosen, frame, selectionEpoch, size, view]);

  /** 将选择绑定到具体的点列，图形消失或被替换时删除按钮自动失效。 */
  function select(index: number, source = chosen): void {
    setSelection(source && source[index] ? { index, source, epoch: selectionEpoch } : null);
  }
  /** 每次手势最多提交一份点列。 */
  function commit(points: Point[], index: number): void {
    if (!change || !chosen || points.length > capacity) return;
    // 旧稿中的错误点不阻碍逐个修正。删除与未改动的顶点不参与本次约束。
    if (door && side && points.length >= chosen.length) {
      const sign = forbiddenSide(door, side, rect ? points : undefined);
      if (sign && points.some(/** 边插点会改变索引，用未改变的点引用识别旧点。 */ (p): boolean =>
        !chosen.includes(p) && lineSide(door.line, p) === sign)) {
        setBlocked({ epoch: selectionEpoch });
        return;
      }
    }
    setBlocked(null);
    select(index, points);
    change(points);
    if (rect && !chosen.length) finish?.();
  }
  /** 未选中时不能回退为删除尾点，已完成多边形保留最少三个点。 */
  function remove(): void {
    if (!chosen || !mayDelete) return;
    const after = chosen.slice();
    after.splice(selected, 1);
    commit(after, -1);
    board.current?.focus({ preventScroll: true });
  }
  /** 键盘插点使用边中点，首尾闭合边和普通边按同样次序插入。 */
  function insert(index: number): void {
    if (!chosen || !mayInsert) return;
    const [x, y] = chosen[index], [u, v] = chosen[(index + 1) % chosen.length];
    commit(adjust(chosen, { kind: "edge", index, point: [(x + u) / 2, (y + v) / 2] }, false, [0, 0]), index + 1);
    board.current?.focus({ preventScroll: true });
  }
  /** 绘制中点中首点或按 Enter 收笔，不重复追加首点。 */
  function close(): void {
    select(-1);
    finish?.();
  }
  /** 只在有效画面内拾取，平移手势不命中任何图形。 */
  function down(event: PointerEvent<SVGSVGElement>): void {
    if (gesture.current || event.button > 1) return;
    const start = local(event), hand = pan || event.button === 1, touch = event.pointerType === "touch";
    if (!hand && !pick(matrix, start)) { select(-1); return; }
    const hit = !hand && chosen ? hitTest(matrix, chosen, start, line ? "line" : sketching ? "drawing" : "polygon", touch) : null;
    if (!hand && !hit && tool === "select" && chooseLayer) {
      // 已选对象优先，空处点击取消选择。图层重叠时可在列表中明确切换。
      const next = visible.slice().reverse().find(/** 按从前到后的顺序选择画面中的对象。 */ (target): boolean =>
        !!hitTest(matrix, vertices(geometry, target)!, start, target.kind === "line" ? "line" : "polygon", touch));
      chooseLayer(next ?? null);
      return;
    }
    if (!hand && !chosen) return;
    // 由画布统一接收键盘焦点，避免浏览器在拖动后再次聚焦原来的 SVG 手柄。
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    setHover(null);
    if (!hand) select(hit?.kind === "vertex" ? hit.index : -1);
    gesture.current = { pointer: event.pointerId, start, hit, source: chosen, epoch: selectionEpoch, threshold: touch ? 5 : 2,
      pan: hand ? project(matrix, [.5, .5]) : null };
  }
  /** 仅更新本地预览。没有按下时在最近边显示插点标记。 */
  function drag(event: PointerEvent<SVGSVGElement>): void {
    const action = gesture.current;
    const at = local(event);
    if (!action) {
      if (event.pointerType !== "touch" && chosen && (mayInsert || line) && !pan) {
        const hit = hitTest(matrix, chosen, at, line ? "line" : "polygon", false);
        setHover(hit ? { hit, source: chosen } : null);
      }
      return;
    }
    if (event.pointerId !== action.pointer) return;
    if (action.pan) {
      setView({ ...view, pan: [action.pan[0] - size[0] / 2 + at[0] - action.start[0],
        action.pan[1] - size[1] / 2 + at[1] - action.start[1]] });
    } else if (chosen && action.source === chosen && action.epoch === selectionEpoch) {
      const next = preview(action, at, matrix, line, rect);
      move(next ? { drawing: next, source: chosen, epoch: selectionEpoch } : null);
    }
  }
  /** 失去捕获或系统手势中断时丢弃预览，不干扰另一指针。 */
  function cancel(event: PointerEvent<SVGSVGElement>): void {
    if (event.pointerId === gesture.current?.pointer) { gesture.current = null; move(null); }
  }
  /** 已完成图形点击空白只取消选择，新的矩形必须明确拖出。 */
  function up(event: PointerEvent<SVGSVGElement>): void {
    const action = gesture.current;
    if (!action || event.pointerId !== action.pointer) return;
    cancel(event);
    if (action.pan || !chosen || action.source !== chosen || action.epoch !== selectionEpoch) return;
    const at = local(event), point = pick(matrix, at);
    if (!point) return;
    const next = preview(action, at, matrix, line, rect);
    if (next) { commit(next.points, next.index); return; }
    if (action.hit) {
      if (sketching && chosen.length >= 3 && action.hit.kind === "vertex" && action.hit.index === 0) close();
      return;
    }
    if (((line && tool === "line") || sketching) && chosen.length < capacity) commit([...chosen, point], chosen.length);
  }
  /** 仅画布焦点接收快捷键，键盘删除必须明确选中点。 */
  function key(event: KeyboardEvent<SVGSVGElement>): void {
    if (event.key === "Escape") {
      gesture.current = null;
      move(null);
      setHover(null);
      select(-1);
      return;
    }
    if (gesture.current) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      select(-1);
      if (event.shiftKey) redo?.();
      else undo?.();
      return;
    }
    if (!chosen || event.metaKey || event.ctrlKey || event.altKey) return;
    const { key } = event;
    if (key === "Enter") {
      event.preventDefault();
      if (sketching && chosen.length >= 3) close();
      else if ((sketching || (line && tool === "line")) && chosen.length < capacity)
        commit([...chosen, pick(matrix, [size[0] / 2, size[1] / 2]) ?? [.5, .5]], chosen.length);
      return;
    }
    if (key === "Delete" || key === "Backspace") { event.preventDefault(); remove(); return; }
    if (!chosen[selected]) return;
    const step = event.shiftKey ? 10 : 1;
    const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
    const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
    if (!dx && !dy) return;
    const after = chosen.slice();
    after[selected] = nudge(matrix, after[selected], dx, dy);
    event.preventDefault();
    commit(after, selected);
  }
  /** 缩放只改变显示视口，回到原比例时复位平移。 */
  function zoom(factor: number): void {
    const zoom = Math.max(1, Math.min(8, view.zoom * factor));
    setView({ ...view, zoom, pan: zoom === 1 ? [0, 0] : view.pan });
    if (zoom === 1) setPan(false);
  }

  return <>
    <div className={styles.stage}>
      <svg ref={board} tabIndex={0} role="application" aria-label="标定画布"
        data-hand={pan} data-draw={!!chosen} data-sketching={sketching} data-slide={(line && highlight?.kind === "edge") || highlight?.kind === "face"}
        onDoubleClick={/** 第二次点在刚落下的顶点上时不会重复追加。 */ (): void => {
          if (sketching && chosen && chosen.length >= 3) close();
        }}
        className={canvas.board} onPointerDown={down} onPointerMove={drag} onPointerUp={up}
        onPointerLeave={/** 移出画布时移除临时加号。 */ (): void => setHover(null)}
        onPointerCancel={cancel} onLostPointerCapture={cancel} onKeyDown={key}>
        <image data-testid="calibration-frame" href={"data:image/jpeg;base64," + frame.jpeg} width="1" height="1"
          preserveAspectRatio="none" transform={"matrix(" + matrix.join(" ") + ")"} />
        <defs><clipPath id={clip}><rect width={1} height={1} transform={"matrix(" + matrix.join(" ") + ")"} /></clipPath></defs>
        {!!area.length && <ForbiddenMask area={area} />}
        {visible.map(/** 图层原始点和临时拖动点使用同一屏幕变换。 */ (layer): JSX.Element => {
          const id = layerId(layer), editing = !!active && !!chosen && id === layerId(active);
          const points = editing && draft ? draft.points : vertices(drawing, layer)!;
          const pixels = points.map(/** 所有手柄大小固定为 CSS 像素。 */ (point): Point => project(matrix, point));
          return <Outline key={id} layer={layer} pixels={pixels} editing={editing} issues={draft ? [] : issues}
            selected={editing ? draft?.index ?? selected : -1} select={select} hover={highlight} matrix={matrix}
            sketching={sketching} insert={mayInsert && !draft ? insert : undefined} />;
        })}
        {drawing.door && <g clipPath={"url(#" + clip + ")"}>
          <DoorGuides door={drawing.door} matrix={matrix} extend={extend}
            arrow={arrow} />
          <GuideLabels labels={labels} />
        </g>}
      </svg>
      {side && blocked?.epoch === selectionEpoch && <span className={canvas.blocked} role="status">
        此处不可绘制，请在另一侧落点或关闭绘制辅助
      </span>}
    </div>
    <div className={canvas.controls}>
      {!!forbidden && !labelled && <p className={canvas.narrow}>灰色斜纹为不可绘制区域</p>}
      <div className={styles.toolbar + " " + canvas.tools}>
        {setTool && <div className={canvas.shapes} role="group" aria-label="绘制工具">
          {([
            ["select", "选择", MousePointer2], ["line", "直线", Slash],
            ["rect", "矩形", RectangleHorizontal], ["polygon", "多边形", Pentagon],
          ] as const).map(/** 禁止切换形状工具时静默覆盖已有图形。 */ ([id, label, Icon]): JSX.Element =>
            <button type="button" key={id} title={label} aria-label={label} aria-pressed={tool === id && !pan}
              disabled={(!chosen && (id !== "select" || !chooseLayer)) || (id === "line" && !line) || (id === "rect" && (line || !!chosen?.length)) ||
                (id === "polygon" && line)}
              onClick={/** 退出平移并取消旧手势。 */ (): void => { setPan(false); setTool(id); }}>
              <Icon /><span>{label}</span>
            </button>)}
        </div>}
          <button type="button" title="撤销" aria-label="撤销" disabled={!undo}
            onClick={/** 历史变动后清空顶点选择。 */ (): void => { select(-1); undo?.(); }}><Undo2 /></button>
          <button type="button" title="重做" aria-label="重做" disabled={!redo}
            onClick={/** 重做后不继承上次选点。 */ (): void => { select(-1); redo?.(); }}><Redo2 /></button>
        {!!chosen && !line && <button type="button" aria-label="删除顶点" className={canvas.remove}
          title={chosen.length === 3 && !sketching ? "多边形至少保留 3 个顶点" : "删除选中的顶点"}
          disabled={!mayDelete} onClick={remove}><Trash2 /><span>删除顶点</span></button>}
        <span className={styles.grow} />
        <button type="button" aria-label="缩小" title="缩小" disabled={view.zoom <= 1}
          onClick={/** 缩小一级。 */ (): void => zoom(.5)}><Minus /></button>
        <span className={canvas.percent}>{Math.round(view.zoom * 100)}%</span>
        <button type="button" aria-label="放大" title="放大" disabled={view.zoom >= 8}
          onClick={/** 放大一级。 */ (): void => zoom(2)}><Plus /></button>
        <button type="button" title="平移画面" aria-label="平移画面" aria-pressed={pan} disabled={view.zoom === 1}
          onClick={/** 放大后允许触控平移。 */ (): void => setPan(!pan)}><Hand /></button>
        <button type="button" title="顺时针旋转" aria-label="顺时针旋转"
          onClick={/** 只旋转视图。 */ (): void => setView({ ...view, turns: (view.turns + 1) % 4, pan: [0, 0] })}><RotateCw /></button>
        <button type="button" title="适应画面" aria-label="适应画面"
          onClick={/** 还原原始视图。 */ (): void => { setPan(false); setView(origin); }}><Maximize /></button>
      </div>
    </div>
  </>;
}
