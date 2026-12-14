/** 统一门店封面的显示和拖动算法。由父级给定画框，图片始终保持原比例。 */
"use client";

import { useRef, type KeyboardEvent, type PointerEvent } from "react";
import type { CoverView } from "@/domain/shops";
import styles from "./cover-frame.module.css";

export type CoverCrop = Extract<CoverView, { fit: "cover" }>;
export type ImageSize = { width: number; height: number };
interface FrameProps {
  src: string;
  alt: string;
  view?: CoverView;
  className?: string;
  loading?: "lazy" | "eager";
  onSize?: (size: ImageSize) => void;
  onError?: () => void;
  onCrop?: (crop: CoverCrop) => void;
}

type Drag = { id: number; left: number; top: number; start: CoverCrop };
const clamp = (value: number) => Math.max(0, Math.min(1, value));

/** 按画面溢出长度移动，水平或竖直贴边时避免除零。 */
export function moveCrop(crop: CoverCrop, image: ImageSize, box: ImageSize, dx: number, dy: number): CoverCrop {
  if (!image.width || !image.height || !box.width || !box.height) return crop;
  const scale = Math.max(box.width / image.width, box.height / image.height) * crop.zoom;
  const extraX = image.width * scale - box.width;
  const extraY = image.height * scale - box.height;
  return { ...crop, x: extraX > .1 ? clamp(crop.x - dx / extraX) : crop.x,
    y: extraY > .1 ? clamp(crop.y - dy / extraY) : crop.y };
}

export function CoverFrame({ src, alt, view, className, loading, onSize, onError, onCrop }: FrameProps) {
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<Drag | null>(null);
  const crop = view?.fit === "cover" ? view : undefined;
  const editing = Boolean(crop && onCrop);
  // 同一百分比同时用于铺满对齐与缩放原点，缩放后仍按最终余量定位。
  const position = crop ? `${crop.x * 100}% ${crop.y * 100}%` : "50% 50%";

  function move(frame: HTMLSpanElement, start: CoverCrop, dx: number, dy: number) {
    if (!image.current) return;
    const { naturalWidth: width, naturalHeight: height } = image.current;
    onCrop?.(moveCrop(start, { width, height }, frame.getBoundingClientRect(), dx, dy));
  }
  function startDrag(event: PointerEvent<HTMLSpanElement>) {
    if (!crop || event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, left: event.clientX, top: event.clientY, start: crop };
  }
  function moveDrag(event: PointerEvent<HTMLSpanElement>) {
    const handle = drag.current;
    if (handle?.id !== event.pointerId) return;
    move(event.currentTarget, handle.start, event.clientX - handle.left, event.clientY - handle.top);
  }
  function moveByKey(event: KeyboardEvent<HTMLSpanElement>) {
    if (!crop || !event.key.startsWith("Arrow")) return;
    event.preventDefault();
    const step = event.shiftKey ? 1 : 8;
    move(event.currentTarget, crop, event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0,
      event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0);
  }

  return <span className={[styles.frame, className].filter(Boolean).join(" ")} data-cover-frame=""
    data-fit={crop ? "cover" : "contain"} data-editing={editing || undefined}
    role={editing ? "group" : undefined} tabIndex={editing ? 0 : undefined}
    aria-label={editing ? "调整封面位置，使用方向键移动，按住 Shift 微调" : undefined}
    onPointerDown={editing ? startDrag : undefined} onPointerMove={editing ? moveDrag : undefined}
    onLostPointerCapture={() => { drag.current = null; }} onKeyDown={editing ? moveByKey : undefined}>
    {!crop && <span aria-hidden="true" className={styles.fill} style={{ backgroundImage: `url(${JSON.stringify(src)})` }} />}
    {/* eslint-disable-next-line @next/next/no-img-element -- 兼容草稿鉴权、公开照片和注册时的本地 blob。 */}
    <img ref={image} src={src} alt={alt} draggable={false} loading={loading} fetchPriority={loading === "eager" ? "high" : undefined}
      onLoad={event => onSize?.({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
      onError={onError} style={{ objectFit: crop ? "cover" : "contain", objectPosition: position,
        transformOrigin: position, transform: crop ? `scale(${crop.zoom})` : undefined }} />
  </span>;
}
