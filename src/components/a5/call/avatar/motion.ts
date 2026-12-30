/**
 * 小禾动作时间轴。逐帧合成手势、视线与音量，三维和二维画师共享姿态。
 */
import { createGaze } from "./gaze";
import type { Painter } from "./frame";

/** 来自实际回复和播放状态的表演动作。 */
export type Gesture = "hello" | "listen" | "recommend" | "nod" | "price" | "finish";

type Cue = { key: Gesture; start: number; until: number };

/** 在指定的秒数范围内计算平滑的动作强度。 */
function pulse(elapsed: number, start: number, duration: number): number {
  const u = (elapsed - start) / duration;
  return u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u) ** 2;
}

/** 打断时让上一动作自然淡出，避免切换姿态产生跳变。 */
function performanceAt(events: Cue[], now: number) {
  let wave = 0,
    lift = 0,
    tip = 0,
    nod = 0,
    spread = 0,
    smile = 0;
  for (const { key, start, until } of events) {
    const d = now - start;
    const mix = Math.min(1, Math.max(0, 1 - (now - until) / 0.23));
    if (!mix) continue;
    /** 单个动作的起落强度。 */
    const beat = (a: number, b: number): number => mix * pulse(d, a, b);
    if (key === "hello") {
      wave += beat(0, 1.37) * (1.47 + 0.31 * Math.sin(15 * d));
      lift += 0.11 * beat(0, 1.25);
      tip += 0.082 * beat(0, 1.42);
    } else if (key === "recommend") {
      tip += -0.112 * beat(0, 1.05) + 0.055 * beat(0.83, 1.03);
      nod += -0.077 * beat(0, 0.94) + 0.08 * beat(0.76, 0.6);
      lift += 0.087 * beat(0.69, 1.13);
      spread += 0.54 * beat(0.69, 1.39);
    } else if (key === "nod") {
      nod += 0.173 * beat(0, 0.52) - 0.057 * beat(0.4, 0.54);
      tip += 0.054 * beat(0.19, 0.79);
      lift += -0.074 * beat(0, 0.53) + 0.068 * beat(0.41, 0.69);
    } else if (key === "price") {
      lift += 0.103 * beat(0, 0.81) - 0.019 * beat(0.73, 0.38);
      tip += -0.053 * beat(0.03, 1.03);
      spread += 0.426 * beat(0, 0.98);
    } else if (key === "finish") {
      smile += beat(0.03, 0.79);
      nod += 0.1 * beat(0, 0.6);
      lift += -0.046 * beat(0, 0.49) + 0.086 * beat(0.39, 0.95);
      tip += 0.055 * beat(0.12, 1.4);
    }
  }
  return { wave, lift, tip, nod, spread, smile };
}

/** 把角色画师连接到音频采样、视线和动画时钟。 */
export function makeHost(canvas: HTMLCanvasElement, shadow: HTMLElement, painter: Painter, audio: () => number) {
  const startTime = performance.now();
  /** 当前动作时间，以秒计。 */
  const clock = (): number => (performance.now() - startTime) * 0.001;
  const gaze = createGaze();
  const media = matchMedia("(prefers-reduced-motion: reduce)");
  let events: Cue[] = [],
    nextBlink = 2.1,
    blink = -1,
    energy = 0;
  let last = 0,
    raf = 0,
    active = true,
    disposed = false;
  /** 接收实际对话动作，淡出上一动作。 */
  function act(key: Gesture): void {
    if (disposed || !active || media.matches) return;
    const now = clock();
    for (const item of events) item.until = Math.min(now, item.until);
    if (key !== "listen") events.push({ key, start: now, until: Infinity });
  }
  let pendingSize = 0;
  /** 将尺寸更新推迟到绘制之前，避免空白帧。 */
  function resize(): void {
    const size = Math.round(
      canvas.clientWidth * Math.min(2, window.devicePixelRatio || 1),
    );
    if (size > 0) pendingSize = size;
  }
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();
  /** 按帧率上限推进时间，结合音量包络和视线计算角色姿态。 */
  function draw(time: number): void {
    if (!active) return;
    raf = requestAnimationFrame(draw);
    const reduce = media.matches;
    const dt = time - last;
    const fps = reduce ? 15 : painter.kind === "2d" ? 30 : 36;
    if (dt < 1000 / fps - 0.5) return;
    const [lookX, lookY, attention] = gaze.step(time, dt);
    last = time;
    const t = (time - startTime) * 0.001;
    const m = reduce ? 0 : 1;
    if (t > nextBlink) {
      blink = t;
      nextBlink = t + 3.1 + Math.random() * 2.6;
    }
    if (events.length)
      events = events.filter(
        ({ start, until }) => t - start < 2.09 && t - until < 0.23,
      );
    const { wave, lift, tip, nod, spread, smile } = performanceAt(events, t);
    const eyelid =
      1 - m * Math.max(0.94 * pulse(t, blink, 0.191), Math.min(1, smile * 2));
    const c = audio();
    energy +=
      (c - energy) * (1 - Math.exp(-Math.min(dt, 75) / (c > energy ? 31 : 66)));
    const e = Math.min(1, energy),
      breath = Math.sin(t * 2.28);
    const sway = 1 - attention * 0.8;
    const bob = m * (0.052 * breath + 0.008 * Math.sin(4.56 * t) + lift);
    const stretch =
      1 + m * (0.012 * Math.sin(t * 2.28 - 0.4) + 0.012 * e + 0.075 * lift);
    if (pendingSize && canvas.width !== pendingSize)
      painter.resize(pendingSize);
    painter.paint({
      t,
      m,
      bob,
      stretch,
      eyelid,
      reach: 0.153 * m * Math.min(1, wave / 1.4),
      grin: !reduce && smile > 0.34,
      aperture: Math.max(0, (e - 0.092) / 0.908),
      turn: m * (sway * 0.083 * Math.sin(t * 0.88) + 0.16 * lookX),
      tilt:
        m * (sway * 0.03 * Math.sin(1.27 * t) + 0.1 * lookY + 0.023 * e + nod),
      roll: m * (0.038 * Math.cos(t * 1.38) + tip),
      foliage: m * (0.066 * Math.sin(2.28 * t - 0.84) - 1.43 * tip),
      leafLeft: 0.04 + m * 0.067 * Math.cos(t * 2.35),
      leafRight: 0.07 + m * 0.086 * Math.sin(t * 2.35),
      left: 0.54 - 0.109 * m * breath - 0.12 * e - m * spread,
      right:
        -0.46 +
        0.16 * m * Math.sin(2.28 * t + 0.3) +
        0.2 * e +
        m * (wave + spread),
    });
    shadow.style.transform = "translateX(-50%) scale(" + (1 - 1.61 * bob) + ")";
  }
  /** 在页面隐藏时暂停绘制并清理当前动作。 */
  function play(b: boolean): void {
    if (disposed || b === active) return;
    active = b;
    if (b) {
      resize();
      raf = requestAnimationFrame(draw);
    } else {
      cancelAnimationFrame(raf);
      gaze.reset();
      events = [];
      energy = 0;
    }
  }
  raf = requestAnimationFrame(draw);
  return {
    kind: painter.kind,
    act,
    play,
    follow: gaze.follow,
    /** 离开通话区域时开始渐缓回正。 */
    release: (): void => gaze.release(performance.now()),
    /** 断开尺寸监听并释放绘制资源。 */
    dispose(): void {
      if (disposed) return;
      play(false);
      disposed = true;
      ro.disconnect();
      painter.dispose?.();
    },
  };
}
