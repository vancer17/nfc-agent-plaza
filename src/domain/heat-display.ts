/**
 * 监控热度显示。仅处理匿名汇总网格，不修改原始人秒、通行次数或视野规则。
 * 在分析坐标内完成双尺度平滑，再投影到画幅，页面缩放不改变热区位置。
 */
import type { HeatMetric, HeatRange, HeatResponse } from "./monitor";

/** 当前相对强度的基准。有效历史优先，冷启动只比较本窗活跃网格，极小数值不过度着色。 */
function upperLimit(data: HeatResponse, metric: HeatMetric): number {
  const floor = metric === "dwell" ? 10 : 4;
  if (data.reference) return Math.max(floor, data.reference);
  const denied = new Set(data.blocked);
  const active = Float32Array.from(data.values).filter(
    /** 排除无观测贡献和被遮挡的网格。 */
    (value, index) => value > 0 && !denied.has(index),
  );
  if (!active.length) return floor;
  active.sort();
  return Math.max(floor, active[Math.ceil(active.length * 0.98) - 1]);
}

/** 只在同一机位、指标和滚动窗口内逐步调整活跃格的显示上限。缺测或空场重置。 */
export function rollingLimit(data: HeatResponse, metric: HeatMetric, previous?: number): number | undefined {
  if (data.status !== "ok" || data.reference !== null) return undefined;
  const current = upperLimit(data, metric);
  return previous === undefined ? current : 0.8 * previous + 0.2 * current;
}

/** 仅允许在有效的四邻域内交换强度，遇到画面边缘和排除区停止扩散。 */
function diffuse(values: Float32Array, width: number, denied: Uint8Array, rounds: number): Float32Array {
  let source = values.slice(),
    target = new Float32Array(values.length);
  for (let n = 0; n < rounds; n++) {
    for (let i = 0; i < source.length; i++) {
      if (denied[i]) continue;
      const center = source[i],
        x = i % width;
      let change = 0;
      if (x && !denied[i - 1]) change += source[i - 1] - center;
      if (x < width - 1 && !denied[i + 1]) change += source[i + 1] - center;
      if (i >= width && !denied[i - width]) change += source[i - width] - center;
      if (i + width < source.length && !denied[i + width]) change += source[i + width] - center;
      target[i] = center + 0.18 * change;
    }
    [source, target] = [target, source];
  }
  return source;
}

/** 结合附近活跃格与细尺度证据，增强相邻区域的连续性，缺少支持时限制高热桥接。 */
export function heatIntensity(data: HeatResponse, metric: HeatMetric, range: HeatRange): Float32Array {
  const { width, height, values, blocked } = data;
  const result = new Float32Array(width * height);
  if (data.status !== "ok") return result;
  const denied = new Uint8Array(result.length);
  const raw = Float32Array.from(values);
  for (const i of blocked) {
    denied[i] = 1;
    raw[i] = 0;
  }
  const top = upperLimit(data, metric);
  const support = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    raw[i] = Math.min(1, raw[i] / top);
    support[i] = raw[i] >= 0.08 ? 1 : 0;
  }
  const moving = metric === "passages";
  // 每轮的单轴方差约 0.36 格²，经过次数采用较窄尺度以保留通道走向。
  const fine = diffuse(raw, width, denied, moving ? 1 : 2);
  const wide = diffuse(raw, width, denied, moving ? 6 : 10);
  const density = diffuse(support, width, denied, 5);
  for (let i = 0; i < result.length; i++) {
    if (denied[i]) continue;
    const core = 0.72 * fine[i] + 0.28 * raw[i];
    const blend = range === "fine" ? 0 : range === "wide" ? 0.86 : Math.min(0.64, density[i] * 0.78);
    const base = core * (1 - blend) + wide[i] * blend;
    // 宽底色保留，局部孤峰仍可见，空白低谷不能仅靠相邻热点提升为红色。
    // 仅在相邻活跃格支持下补偿双尺度平滑的峰值损失，孤点不跟随局部峰值重新归一化。
    const gain = 1 + Math.min(0.5, density[i] * 0.85);
    const value = Math.min(0.14 + core * 1.5, gain * Math.max(base, core * 0.86));
    result[i] = Math.min(1, Math.pow(value, 0.64));
  }
  return result;
}

/** 从统计格中心做双线性取样。整格遮挡与多边形裁剪分开执行。 */
function sample(field: Float32Array, width: number, x: number, y: number): number {
  const ix = Math.floor(x),
    iy = Math.floor(y),
    dx = x - ix,
    dy = y - iy;
  const a = iy * width + ix,
    b = a + width;
  return (
    (field[a] * (1 - dx) + field[a + 1] * dx) * (1 - dy) + (field[b] * (1 - dx) + field[b + 1] * dx) * dy
  );
}

/** 从低热蓝绿到高热红色，透明度随信号平滑变化，图层整体透明度由组件控制。 */
const colors = [
  [36, 133, 150],
  [68, 200, 183],
  [243, 233, 156],
  [255, 182, 36],
  [255, 100, 38],
  [233, 35, 63],
];

/** 仅在数据或尺度变化时重绘。先排除被阻隔网格，再在成图上按隐私多边形裁切。 */
export function paintHeat(
  canvas: HTMLCanvasElement,
  data: HeatResponse,
  metric: HeatMetric,
  range: HeatRange,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { width, height } = canvas;
  const field = heatIntensity(data, metric, range);
  const denied = new Set(data.blocked);
  const pixels = ctx.createImageData(width, height);
  for (let y = 0; y < height; y++) {
    const row = ((y + 0.5) * data.height) / height;
    const sy = Math.min(data.height - 1.00001, Math.max(0, row - 0.5));
    for (let x = 0; x < width; x++) {
      const col = ((x + 0.5) * data.width) / width;
      if (denied.has(Math.floor(row) * data.width + Math.floor(col))) continue;
      const sx = Math.min(data.width - 1.00001, Math.max(0, col - 0.5));
      const t = sample(field, data.width, sx, sy);
      if (t <= 0.025) continue;
      const offset = (y * width + x) * 4;
      const ramp = t * (colors.length - 1),
        low = Math.min(colors.length - 2, Math.floor(ramp));
      for (let c = 0; c < 3; c++) {
        pixels.data[offset + c] = colors[low][c] + (colors[low + 1][c] - colors[low][c]) * (ramp - low);
      }
      pixels.data[offset + 3] = 255 * Math.min(1, 1.9 * t) * Math.min(1, (t - 0.025) * 6);
    }
  }
  ctx.putImageData(pixels, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  for (const polygon of data.exclude) {
    ctx.beginPath();
    for (const [u, v] of polygon) ctx.lineTo(u * width, v * height);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}
