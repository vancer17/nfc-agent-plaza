/** 商户与顾客共用的照片浏览画框。每次换图重新初始化手势，缩放不改变照片取景。 */
"use client";

import { useEffect, useRef, useState, type PointerEvent, type ReactElement } from "react";
import { ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from "lucide-react";
import styles from "./photos.module.css";

/** 图片来源由调用方按当前会话的可见范围生成，组件只接收当前详情图。 */
interface ViewportProps {
  src: string;
  alt: string;
  index: number;
  count: number;
  onMove: (step: number) => void;
}

/** 画框中心为原点的指针坐标或平移距离，单位为 CSS 像素。 */
type Point = { x: number; y: number };
/** 基于完整展示的缩放倍率和平移。 */
type Transform = Point & { scale: number };
/** 一次单指操作的起点与时间，第二根手指加入后即作废。 */
type Press = Point & { time: number };

const reset: Transform = { x: 0, y: 0, scale: 1 };

/** 取两指间距以计算相对缩放，也用于识别连续两次轻触。 */
function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** 以手势焦点为锚点缩放，按完整图片的实际显示尺寸限制平移边界。 */
function transformImage(image: HTMLImageElement, view: Transform, scale: number, from: Point, to: Point): Transform {
  const zoom = Math.min(3, Math.max(1, scale));
  if (Math.round(zoom * 100) === 100) return reset;
  const { clientWidth: w, clientHeight: h, naturalWidth: width, naturalHeight: height } = image;
  const fit = width && height ? Math.min(w / width, h / height) : 0;
  /** 对没有溢出的轴保持居中，避免推离可见区域。 */
  function shift(offset: number, start: number, end: number, size: number, box: number): number {
    const limit = Math.max(0, (size * fit * zoom - box) / 2);
    return Math.max(-limit, Math.min(limit, end + (offset - start) * zoom / view.scale));
  }
  return { scale: zoom, x: shift(view.x, from.x, to.x, width, w), y: shift(view.y, from.y, to.y, height, h) };
}

/** 完整展示时横滑翻页，放大后单指平移。双指缩放与双击还原不触发翻页。 */
export function PhotoViewport({ src, alt, count, index, onMove }: ViewportProps): ReactElement {
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const press = useRef<Press | null>(null);
  const lastTap = useRef<Press | null>(null);
  const [source, setSource] = useState(src);
  const [view, setView] = useState(reset);
  const [failed, setFailed] = useState(false);
  const zoom = Math.round(view.scale * 100);
  // 仅重置画面，保留翻页按钮的键盘焦点和读屏播报节点。
  if (source !== src) {
    setSource(src);
    setView(reset);
    setFailed(false);
  }

  useEffect(
    /** 旋转设备时重新约束画框，防止沿用横屏的溢出距离。 */
    (): (() => void) => {
      const points = pointers.current;
      /** 尺寸变化使进行中的手势坐标失效。 */
      function resize(): void {
        points.clear();
        press.current = lastTap.current = null;
        setView(reset);
      }
      points.clear();
      press.current = lastTap.current = null;
      window.addEventListener("resize", resize);
      return /** 卸载或换图时取消监听。 */ (): void => window.removeEventListener("resize", resize);
    }, [src],
  );

  /** 从页面坐标换算画框相对坐标。 */
  function point(event: PointerEvent<HTMLDivElement>): Point {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left - rect.width / 2, y: event.clientY - rect.top - rect.height / 2 };
  }

  /** 双指移动可在同一渲染周期产生多次事件，每次以相邻触点的比例累积缩放。 */
  function adjust(scale: number, from: Point = reset, to: Point = from): void {
    const photo = image.current;
    if (!photo) return;
    const ratio = scale / view.scale;
    setView(/** 连续平移时保留前一次位移。 */ (prev): Transform =>
      transformImage(photo, prev, prev.scale * ratio, from, to));
  }

  /** 同一时间只跟踪两个有效触点。 */
  function start(event: PointerEvent<HTMLDivElement>): void {
    const points = pointers.current;
    if (event.button !== 0 || points.size >= 2) return;
    const at = point(event);
    event.currentTarget.setPointerCapture(event.pointerId);
    points.set(event.pointerId, at);
    if (points.size === 1) press.current = { ...at, time: event.timeStamp };
    else press.current = lastTap.current = null;
  }

  /** 同一手势按相邻两帧的距离和中点变化连续缩放和平移。 */
  function move(event: PointerEvent<HTMLDivElement>): void {
    const points = pointers.current;
    const prev = points.get(event.pointerId);
    if (!prev) return;
    const next = point(event);
    points.set(event.pointerId, next);
    if (points.size === 1) {
      if (view.scale > 1) adjust(view.scale, prev, next);
      return;
    }
    for (const [id, other] of points) {
      if (id === event.pointerId) continue;
      const ratio = distance(next, other) / Math.max(1, distance(prev, other));
      adjust(view.scale * ratio, { x: (prev.x + other.x) / 2, y: (prev.y + other.y) / 2 },
        { x: (next.x + other.x) / 2, y: (next.y + other.y) / 2 });
    }
  }

  /** 只有从头到尾都为单指的操作可以翻页或触发双击。 */
  function end(event: PointerEvent<HTMLDivElement>): void {
    if (!pointers.current.delete(event.pointerId)) return;
    const first = press.current;
    press.current = null;
    if (!first) return;
    const at = point(event);
    const dx = at.x - first.x;
    const last = lastTap.current;
    lastTap.current = null;
    if (view.scale === 1 && count > 1 && Math.abs(dx) > Math.max(36, 1.4 * Math.abs(at.y - first.y))) {
      onMove(dx < 0 ? 1 : -1);
    } else if (distance(at, first) < 10 && event.timeStamp - first.time < 350) {
      if (last && event.timeStamp - last.time < 350 && distance(last, at) < 32) adjust(view.scale > 1 ? 1 : 2, at);
      else lastTap.current = { ...at, time: event.timeStamp };
    }
  }

  /** 系统手势接管时放弃翻页和双击判定。 */
  function cancel(event: PointerEvent<HTMLDivElement>): void {
    if (pointers.current.delete(event.pointerId)) press.current = lastTap.current = null;
  }

  return <>
    <div className={styles.photoViewport} data-zoom={zoom}
      onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={cancel} onLostPointerCapture={cancel}>
      {failed ? <p role="alert">照片暂时无法显示</p> :
        /* eslint-disable-next-line @next/next/no-img-element -- 仅加载当前会话可读的完整详情图。 */
        <img key={src} ref={image} src={src} alt={alt} draggable={false}
          onError={/** 加载失败仍可继续浏览其他照片。 */ (): void => setFailed(true)}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }} />}
    </div>
    <div className={styles.controls}>
      {count > 1 && <div className={styles.pager}>
        <button type="button" aria-label="上一张" onClick={/** 浏览前一张。 */ (): void => onMove(-1)}><ChevronLeft size={20} /></button>
        <span aria-live="polite">{index + 1} / {count}</span>
        <button type="button" aria-label="下一张" onClick={/** 浏览后一张。 */ (): void => onMove(1)}><ChevronRight size={20} /></button>
      </div>}
      {!failed && <div className={styles.zoom} role="group" aria-label="图片缩放">
        <button type="button" aria-label="缩小图片" disabled={view.scale === 1}
          onClick={/** 缩小至多半倍。 */ (): void => adjust(view.scale - .5)}><ZoomOut size={17} /></button>
        <button type="button" aria-label="还原图片" onClick={/** 一键回到全图。 */ (): void => setView(reset)}>{zoom}%</button>
        <button type="button" aria-label="放大图片" disabled={view.scale === 3}
          onClick={/** 放大至多半倍。 */ (): void => adjust(view.scale + .5)}><ZoomIn size={17} /></button>
      </div>}
    </div>
  </>;
}
