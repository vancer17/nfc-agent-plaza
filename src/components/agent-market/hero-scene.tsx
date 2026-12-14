/**
 * AI 超市 Hero 的 NFC 折页。两张能力卡随鼠标在固定折页内展开。
 */
"use client";

import Image from "next/image";
import { useEffect, useRef } from "react";
import styles from "./hero-scene.module.css";

/** 所有图层共用同一画布；数组顺序对应从底图到折页遮挡的绘制顺序。 */
const LAYERS = ["base", "rear", "front", "foreground"] as const;
const IMAGE_SIZES = "(max-width: 699px) min(62vw, 14rem), min(27.5rem, calc(42.24vw - 0.88rem))";
const MOTION_QUERY = "(any-hover: hover) and (any-pointer: fine) and (prefers-reduced-motion: no-preference)";

/** 把一条轴上的指针位置换算为以画面中点为零的有界比例。 */
function pointerOffset(position: number, start: number, size: number): number {
  return Math.max(-1, Math.min(1, ((position - start) * 2) / size - 1));
}

/** 展示完整静态折页，并在精细指针移向右上方时沿卡片下缘轻微展开。 */
export function HeroScene() {
  const sceneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;

    const allowed = window.matchMedia(MOTION_QUERY);
    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    let nextFrame: number | null = null;
    let pointerX = 0;
    let pointerY = 0;

    /** 移出时平滑归位，失去焦点、切换偏好和卸载时立即恢复静态构图。 */
    const reset = (smooth: boolean): void => {
      if (nextFrame !== null) window.cancelAnimationFrame(nextFrame);
      nextFrame = null;
      if (smooth && allowed.matches) scene.dataset.motion = "returning";
      else delete scene.dataset.motion;
      scene.style.removeProperty("--fold-open");
    };

    /** 每帧取最后一组坐标；右上展开，左下收拢。 */
    const followPointer = (event: PointerEvent): void => {
      if (event.pointerType !== "mouse" || !allowed.matches) {
        reset(false);
        return;
      }
      pointerX = event.clientX;
      pointerY = event.clientY;
      if (nextFrame !== null) return;
      nextFrame = window.requestAnimationFrame(() => {
        nextFrame = null;
        const bounds = scene.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        const x = pointerOffset(pointerX, bounds.left, bounds.width);
        const y = pointerOffset(pointerY, bounds.top, bounds.height);
        scene.dataset.motion = "tracking";
        scene.style.setProperty("--fold-open", String((x - y) / 2));
      });
    };

    scene.addEventListener("pointerenter", followPointer, options);
    scene.addEventListener("pointermove", followPointer, options);
    scene.addEventListener("pointerleave", (event) => reset(event.pointerType === "mouse"), options);
    scene.addEventListener("pointercancel", () => reset(false), options);
    window.addEventListener("blur", () => reset(false), options);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) reset(false);
    }, options);
    allowed.addEventListener("change", () => reset(false), options);

    return () => {
      listeners.abort();
      reset(false);
    };
  }, []);

  return (
    <div
      ref={sceneRef}
      className={`b-hero-art ${styles.scene}`}
      data-hero-scene=""
      aria-hidden="true"
    >
      {LAYERS.map((layer) => (
        <Image
          key={layer}
          src={`/images/nfc-fold-${layer}.webp`}
          data-hero-layer={layer}
          alt=""
          fill
          draggable={false}
          sizes={IMAGE_SIZES}
          loading="eager"
          fetchPriority={layer === "base" ? "high" : undefined}
          className={styles.layer}
        />
      ))}
    </div>
  );
}
