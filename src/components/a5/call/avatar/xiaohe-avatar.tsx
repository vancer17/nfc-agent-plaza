/**
 * 小禾独立画布。切换轻量版、WebGL 上下文丢失只替换绘制层，保留通话和声音。
 */
"use client";

import { useEffect, useImperativeHandle, useRef, type ReactElement, type Ref } from "react";
import { Sprout } from "lucide-react";
import { makeHost, type Gesture } from "./motion";
import { makeFlatHost } from "./portrait";
import type { Painter } from "./frame";
import styles from "./avatar.module.css";

/** 通话组件按语音、播放位置和指针变化控制小禾。 */
export interface AvatarControl {
  act: (key: Gesture) => void;
  follow: (x: number, y: number) => void;
  release: () => void;
}

interface AvatarProps {
  lite?: boolean;
  ref?: Ref<AvatarControl>;
  energy?: () => number;
}

/** 预览时没有播放音量。 */
function silent(): number {
  return 0;
}

/** 角色按父级正方形缩放。仅在设备能用 WebGL 时加载三维模型。 */
export function XiaoheAvatar({ lite, ref, energy = silent }: AvatarProps): ReactElement {
  const box = useRef<HTMLSpanElement>(null);
  const shadow = useRef<HTMLSpanElement>(null);
  const host = useRef<ReturnType<typeof makeHost> | null>(null);

  useImperativeHandle(ref, () => ({
    /** 响应实际播放的语音。 */
    act(key: Gesture): void {
      host.current?.act(key);
    },
    /** 以角色半径归一化指针坐标，不限于按钮范围。 */
    follow(x: number, y: number): void {
      const rect = box.current?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return;
      host.current?.follow((x - rect.left) * 2 / rect.width - 1, (y - rect.top) * 2 / rect.height - 1);
    },
    /** 在离开整个通话区后缓慢回正。 */
    release(): void {
      host.current?.release();
    },
  }), []);

  useEffect(() => {
    const area = box.current;
    const drop = shadow.current;
    if (!area || !drop) return;
    let disposed = false;
    let canvas = document.createElement("canvas");

    /** 仅在页面可见时绘制。 */
    function visibility(): void {
      host.current?.play(!document.hidden);
    }
    /** 新画布就绪后替换占位图或失效的 WebGL 画布。 */
    function start(painter: Painter): void {
      if (!area || !drop) return;
      area.replaceChildren(canvas);
      area.dataset.renderer = painter.kind;
      host.current = makeHost(canvas, drop, painter, energy);
      visibility();
    }
    /** 显存不足、模型加载失败或用户选择轻量版时，使用新画布绘制二维角色。 */
    function fallback(): void {
      if (disposed) return;
      canvas.removeEventListener("webglcontextlost", fallback);
      host.current?.dispose();
      host.current = null;
      canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (context && typeof Path2D === "function") start(makeFlatHost(canvas));
      else area?.replaceChildren();
    }
    /** 加载较大的三维依赖时允许用户先接通通话。 */
    async function load(): Promise<void> {
      const context = lite ? null : canvas.getContext("webgl2", {
        antialias: true, alpha: true, powerPreference: "low-power",
      });
      if (!context) return fallback();
      const { makeModel } = await import("./model");
      if (disposed) return;
      start(makeModel(canvas, context));
      canvas.addEventListener("webglcontextlost", fallback, { once: true });
    }
    load().catch(fallback);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", visibility);
      canvas.removeEventListener("webglcontextlost", fallback);
      host.current?.dispose();
      host.current = null;
      canvas.remove();
    };
  }, [lite, energy]);

  return (
    <span className={styles.avatar} aria-hidden="true">
      <span className={styles.shadow} ref={shadow} />
      <span className={styles.canvas} ref={box} />
      <Sprout className={styles.sprout} />
    </span>
  );
}
