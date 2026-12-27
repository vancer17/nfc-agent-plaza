/** 门店监控的透明画布。复用对照实验的热力色阶和归一化位置，绘制时不读回原视频像素。 */
import type { AnalysisBox, AnalysisHeat, AnalysisPoint, AnalysisRule, DailyHeat } from "@/domain/monitor-analytics";

/** Canvas 使用 CSS 坐标绘画，按设备像素比调节实际栅格，限制超高密度屏的内存占用。 */
export function resizeLayer(canvas: HTMLCanvasElement, width: number, height: number): void {
  const scale = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d")?.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
}

/** 画面内收标签，避免靠边位置溢出。 */
function tag(ctx: CanvasRenderingContext2D, text: string, color: string, x: number, y: number): void {
  const { clientWidth: w, clientHeight: h } = ctx.canvas;
  ctx.font = w < 260 ? "10px system-ui" : "12px system-ui";
  const width = Math.min(w, Math.ceil(ctx.measureText(text).width) + 10);
  const left = Math.max(0, Math.min(w - width, x)), top = Math.max(0, Math.min(h - 19, y));
  ctx.fillStyle = "rgba(7,17,29,.8)";
  ctx.fillRect(left, top, width, 19);
  ctx.fillStyle = color;
  ctx.fillText(text, left + 5, top + 13, Math.max(0, width - 10));
}

/** 实测框使用实线，短时遮挡的计数框使用淡色虚线。清空动态层时不触碰标定。 */
export function paintBoxes(canvas: HTMLCanvasElement, boxes: AnalysisBox[], numbers?: ReadonlyMap<number, number>): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const { clientWidth: w, clientHeight: h } = canvas;
  ctx.lineWidth = w >= 580 ? 1.8 : 1.3;
  ctx.strokeStyle = "#47f7d5";
  for (const { trackId, state, xyxy: [l, t, r, b] } of boxes) {
    if (state === "held") {
      ctx.save();
      ctx.globalAlpha = .65;
      ctx.setLineDash([5, 4]);
    }
    ctx.strokeRect(l * w, t * h, (r - l) * w, (b - t) * h);
    const number = numbers?.get(trackId);
    // 常见笔记本双路每格约 400–500px。使用与进出卡片相同的可读宽度。
    if (w >= 380 && number !== undefined) tag(ctx, String(number), "#66ffdf", l * w, t * h - 19);
    if (state === "held") ctx.restore();
  }
}

/** 预览只画轮廓和浅色填充，标定编辑时显示区域名称、方向与草稿。 */
export function paintRules(canvas: HTMLCanvasElement, rule: AnalysisRule, mode: "preview" | "editor",
  draft?: AnalysisPoint[]): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const { clientWidth: w, clientHeight: h } = canvas;
  const editing = mode === "editor";
  const compact = !editing && w < 580;
  /** 门线、未完成的折线保留端点，统计区域自动闭合。 */
  function outline(context: CanvasRenderingContext2D, points: AnalysisPoint[], color: string, name?: string): void {
    context.strokeStyle = color;
    context.lineWidth = compact ? 1.3 : 2;
    context.beginPath();
    let x = 0, y = 0;
    for (const [u, v] of points) {
      context.lineTo(u * w, v * h);
      x += u * w;
      y += v * h;
    }
    if (name !== undefined) {
      context.closePath();
      context.fillStyle = color + (editing ? "24" : "10");
      context.fill();
      if (editing && w >= 260) {
        context.font = "12px system-ui";
        tag(context, name, color, x / points.length - context.measureText(name).width / 2 - 5, y / points.length - 10);
      }
    }
    context.stroke();
  }
  for (const zone of rule.zones) {
    outline(ctx, zone.polygon, "#79d4ff", zone.label);
  }
  if (rule.door) {
    outline(ctx, rule.door.inside, "#71ffbd", "门内");
    outline(ctx, rule.door.outside, "#ffca79", "门外");
    outline(ctx, rule.door.line, "#ffffff");
  }
  if (editing && draft?.length) {
    outline(ctx, draft, "#fff");
    ctx.fillStyle = "#fff";
    for (const [u, v] of draft) {
      ctx.beginPath();
      ctx.arc(u * w, v * h, 4, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

/** 从低热蓝绿到高热红色的色带；透明背景不改变无观测区域的亮度。 */
const colors = [[36, 133, 150], [68, 200, 183], [243, 233, 156], [255, 182, 36], [255, 100, 38], [233, 35, 63]];

/** 延用热力基线的 98 分位与低样本下限，绘制小尺寸网格，由浏览器按内容矩形线性放大。 */
export function paintHeat(canvas: HTMLCanvasElement, heat: AnalysisHeat | DailyHeat, metric: "dwell" | "passages"): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const values = metric === "dwell" ? heat.dwell : "passages" in heat ? heat.passages : [];
  const sorted = values.filter(/** 忽略空格。 */ v => v > 0).sort(/** 人秒或经过次数升序。 */ (a, b) => a - b);
  const scale = Math.max(metric === "dwell" ? 10 : 4, sorted[Math.ceil(sorted.length * .98) - 1] ?? 0);
  const pixels = ctx.createImageData(heat.width, heat.height);
  for (const [i, value] of values.entries()) {
    if (value <= 0) continue;
    const t = Math.pow(Math.min(1, value / scale), .64);
    const ramp = t * (colors.length - 1);
    const low = Math.min(colors.length - 2, Math.floor(ramp));
    for (let k = 0; k < 3; k++) {
      pixels.data[4 * i + k] = colors[low][k] + (colors[low + 1][k] - colors[low][k]) * (ramp - low);
    }
    pixels.data[4 * i + 3] = 210 * Math.min(1, 1.9 * t);
  }
  ctx.putImageData(pixels, 0, 0);
}
