/** 统一门店封面和项目主图的显示和拖动算法。由父级给定画框，图片始终保持原比例。 */
"use client";

import { useRef, useState, type KeyboardEvent, type ReactElement, type SyntheticEvent, type PointerEvent } from "react";
import type { CoverView } from "@/domain/shops";
import styles from "./cover-frame.module.css";

/** 铺满模式的缩放与相对偏移。 */
export type CoverCrop = Extract<CoverView, { fit: "cover" }>;
/** 原图或可见画框的尺寸。 */
export type ImageSize = { width: number; height: number };
/** 只在绑定移动回调时显示辅助线并接收拖动。 */
interface FrameProps {
  src: string;
  alt: string;
  view?: CoverView;
  className?: string;
  cropLabel?: "封面" | "主图";
  loading?: "lazy" | "eager";
  onSize?: (size: ImageSize) => void;
  onError?: () => void;
  onCrop?: (crop: CoverCrop) => void;
}

/** 拖动开始时的指针和画面位置。 */
type Drag = { id: number; left: number; top: number; start: CoverCrop };
/** 限制拖动不露出空白。 */
const clamp = (value: number): number => Math.max(0, Math.min(1, value));

/** 按画面溢出长度移动，水平或竖直贴边时避免除零。 */
export function moveCrop(crop: CoverCrop, image: ImageSize, box: ImageSize, dx: number, dy: number): CoverCrop {
  if (!image.width || !image.height || !box.width || !box.height) return crop;
  const scale = Math.max(box.width / image.width, box.height / image.height) * crop.zoom;
  const extraX = image.width * scale - box.width;
  const extraY = image.height * scale - box.height;
  return { ...crop, x: extraX > .1 ? clamp(crop.x - dx / extraX) : crop.x,
    y: extraY > .1 ? clamp(crop.y - dy / extraY) : crop.y };
}

/** 以相同参数预览和编辑不同尺寸的画框。 */
export function CoverFrame({ src, alt, view, className, cropLabel = "封面", loading, onSize, onError, onCrop }: FrameProps): ReactElement {
  const [loadedSrc, setLoadedSrc] = useState<string>();
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<Drag | null>(null);
  const crop = view?.fit === "cover" ? view : undefined;
  const editing = Boolean(crop && onCrop);
  // 同一百分比同时用于铺满对齐与缩放原点，缩放后仍按最终余量定位。
  const position = crop ? `${crop.x * 100}% ${crop.y * 100}%` : "50% 50%";

  /** 懒加载图片完成后再补柔化背景，避免大量缩略图绕过浏览器懒加载。 */
  function loaded(event: SyntheticEvent<HTMLImageElement>): void {
    if (loading === "lazy") setLoadedSrc(src);
    onSize?.({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
  }

  /** 使用真实渲染区域换算移动量。 */
  function move(frame: HTMLSpanElement, start: CoverCrop, dx: number, dy: number): void {
    if (!image.current) return;
    const { naturalWidth: width, naturalHeight: height } = image.current;
    onCrop?.(moveCrop(start, { width, height }, frame.getBoundingClientRect(), dx, dy));
  }
  /** 同一时刻只捕获一个主指针。 */
  function startDrag(event: PointerEvent<HTMLSpanElement>): void {
    if (!crop || event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, left: event.clientX, top: event.clientY, start: crop };
  }
  /** 以按下处为原点，避免累计误差。 */
  function moveDrag(event: PointerEvent<HTMLSpanElement>): void {
    const handle = drag.current;
    if (handle?.id !== event.pointerId) return;
    move(event.currentTarget, handle.start, event.clientX - handle.left, event.clientY - handle.top);
  }
  /** 按住 Shift 可逐像素微调。 */
  function moveByKey(event: KeyboardEvent<HTMLSpanElement>): void {
    if (!crop || !event.key.startsWith("Arrow")) return;
    event.preventDefault();
    const step = event.shiftKey ? 1 : 8;
    move(event.currentTarget, crop, event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0,
      event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0);
  }

  return <span className={[styles.frame, className].filter(Boolean).join(" ")} data-cover-frame=""
    data-fit={crop ? "cover" : "contain"} data-editing={editing || undefined}
    role={editing ? "group" : undefined} tabIndex={editing ? 0 : undefined}
    aria-label={editing ? `调整${cropLabel}位置，使用方向键移动，按住 Shift 微调` : undefined}
    onPointerDown={editing ? startDrag : undefined} onPointerMove={editing ? moveDrag : undefined}
    onLostPointerCapture={/** 结束本次移动。 */ (): void => { drag.current = null; }} onKeyDown={editing ? moveByKey : undefined}>
    {!crop && (loading !== "lazy" || loadedSrc === src) &&
      <span aria-hidden="true" className={styles.fill} style={{ backgroundImage: `url(${JSON.stringify(src)})` }} />}
    {/* eslint-disable-next-line @next/next/no-img-element -- 兼容草稿鉴权、公开照片和注册时的本地 blob。 */}
    <img ref={image} src={src} alt={alt} draggable={false} loading={loading} fetchPriority={loading === "eager" ? "high" : undefined}
      onLoad={loaded}
      onError={onError} style={{ objectFit: crop ? "cover" : "contain", objectPosition: position,
        transformOrigin: position, transform: crop ? `scale(${crop.zoom})` : undefined }} />
  </span>;
}
