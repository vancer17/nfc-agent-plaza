/** Mac 回放控制台。坐标均按原视频归一化，仅将当前门线和区域发送给本机分析器。 */
// @ts-check
/** @typedef {[number, number]} Point */
/** @typedef {{line: Point[], inside: Point[], outside: Point[]}} Door */
/** @typedef {{key: string, polygon: Point[], label: string}} Zone */
/** @typedef {{current:number,entries:number,occupancy:{personSeconds:number}}} Count */
/** @typedef {{seconds:number,image:string,boxes:number[][],peak:number,summary:{current:number,entries:number,exits:number,zones:Count[]},heat:{width:number,height:number,dwell:number[],validSeconds:number}}} Frame */

/** 按静态模板取得控件。 @param {string} id 控件名 @returns {HTMLElement} */
function element(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(id);
  return node;
}
/** 绑定可禁用按钮。 @param {string} id 按钮名 @returns {HTMLButtonElement} */
function button(id) {
  const node = element(id);
  if (!(node instanceof HTMLButtonElement)) throw new Error(id);
  return node;
}
/** 绑定预览画布与热力选项。 @returns {{canvas:HTMLCanvasElement,ctx:CanvasRenderingContext2D,heat:HTMLInputElement}} */
function preview() {
  const canvas = document.querySelector("canvas"), heat = element("heat");
  const ctx = canvas?.getContext("2d");
  if (!canvas || !ctx || !(heat instanceof HTMLInputElement)) throw new Error("无画布");
  return { canvas, ctx, heat };
}

const { canvas, ctx, heat } = preview();
const poster = new Image();
let image = poster;
/** @type {Point[]} */
let points = [];
/** @type {Door | null} */
let gate = null;
/** @type {Zone[]} */
const zones = [];
/** @type {"door" | "zone" | null} */
let mode = null;
/** @type {Frame | null} */
let frame = null;
/** @type {AbortController | null} */
let task = null;

/** 提示实际任务状态。 @param {string} text 状态 @param {boolean} [error] 是否失败 @returns {void} */
function notify(text, error = false) {
  element("status").textContent = text;
  element("status").classList.toggle("error", error);
}

/** 绘制归一化折线或半透明多边形。 @param {Point[]} polygon 顶点 @param {string} color 色值 @param {boolean} closed 是否闭合 @returns {void} */
function draw(polygon, color, closed) {
  ctx.beginPath();
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  for (const [x, y] of polygon) ctx.lineTo(x * canvas.width, y * canvas.height);
  if (closed) {
    ctx.closePath();
    ctx.fillStyle = color + "26";
    ctx.fill();
  }
  ctx.stroke();
}

/** 标注区域名和确认方向，按画面宽度约束文字。 @param {Point} point 锚点 @param {string} text 文字 @returns {void} */
function label(point, text) {
  ctx.font = "bold 18px sans-serif";
  const width = ctx.measureText(text).width + 12;
  const x = Math.max(0, Math.min(canvas.width - width, point[0] * canvas.width - width / 2));
  const y = Math.max(0, Math.min(canvas.height - 27, point[1] * canvas.height - 13));
  ctx.fillStyle = "#14213fe0";
  ctx.fillRect(x, y, width, 27);
  ctx.fillStyle = "white";
  ctx.fillText(text, x + 6, y + 20);
}

/** 将实测框、标定、热力叠加在对应源帧。 @returns {void} */
function paint() {
  const w = canvas.width, h = canvas.height;
  if (!image.naturalWidth) return;
  ctx.drawImage(image, 0, 0, w, h);
  const grid = frame?.heat;
  if (grid && heat.checked && grid.validSeconds >= 60) {
    const max = Math.max(...grid.dwell, 0.001);
    for (const [i, value] of grid.dwell.entries()) {
      if (!value) continue;
      ctx.fillStyle = "hsl(" + (56 - value / max * 56) + " 100% 50% / .68)";
      ctx.fillRect(i % grid.width * w / grid.width, Math.floor(i / grid.width) * h / grid.height, w / grid.width, h / grid.height);
    }
  }
  if (gate) {
    draw(gate.inside, "#42f9b1", true);
    draw(gate.outside, "#ffd75c", true);
    draw(gate.line, "#ffffff", false);
    const [a, b] = gate.inside;
    label([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], "店内");
  }
  for (const zone of zones) {
    draw(zone.polygon, "#61caff", true);
    label(zone.polygon[0], zone.label);
  }
  draw(points, "#fff", false);
  for (const [x, y] of points) {
    ctx.fillStyle = "white";
    ctx.beginPath();
    ctx.arc(x * w, y * h, 6, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.strokeStyle = "#39ff85";
  for (const [x, y, r, b] of frame?.boxes || []) ctx.strokeRect(x * w, y * h, (r - x) * w, (b - y) * h);
}

/** 随当前帧更新人数和各区累计人秒，未绘制门线时不展示假零值。 @returns {void} */
function refresh() {
  const s = frame?.summary;
  element("now").textContent = String(s?.current ?? "—");
  element("peak").textContent = String(frame?.peak ?? "—");
  element("in").textContent = gate && s ? String(s.entries) : "—";
  element("out").textContent = gate && s ? String(s.exits) : "—";
  const sec = Math.floor(frame?.seconds ?? 0);
  element("clock").textContent = String(Math.floor(sec / 60)).padStart(2, "0") + ":" + String(sec % 60).padStart(2, "0");
  for (const [i, zone] of zones.entries()) {
    const count = s?.zones[i];
    element(zone.key).textContent = count ? "当前 " + count.current + " 人 · 进入 " + count.entries +
      " 次 · " + count.occupancy.personSeconds.toFixed(1) + " 人秒" : "待分析";
  }
  paint();
}

/** 同步选择、绘制、运行三个阶段可用操作。 @returns {void} */
function controls() {
  button("door").disabled = !!task;
  button("zone").disabled = !!task || zones.length >= 16;
  button("door").setAttribute("aria-pressed", String(mode === "door"));
  button("zone").setAttribute("aria-pressed", String(mode === "zone"));
  button("flip").disabled = !!task || !gate;
  button("clear").disabled = !!task;
  button("done").disabled = mode !== "zone" || points.length < 3;
  button("undo").disabled = !points.length;
  button("run").disabled = !!mode || !poster.naturalWidth;
  button("run").textContent = task ? "停止分析" : frame ? "重新分析" : "开始分析";
  button("run").classList.toggle("stop", !!task);
  for (const node of element("zones").querySelectorAll("button")) node.disabled = !!task;
  element("guide").textContent = mode === "door" ? "在门槛两端各点一次。绿色一侧为店内，可反转方向。" :
    mode === "zone" ? "顺次点击 3–64 个边界点，选择「完成区域」。再点「添加区域」可取消。" :
    heat.checked ? "热力以有效观测满 60 秒后的相对人秒显示。" : "门线和区域选填。画面只在本机处理，不计入门店数据。";
  paint();
}

/** 仅修改规则时清除旧汇总，避免将上轮统计显示到新区域。 @returns {void} */
function reset() {
  points = [];
  mode = frame = null;
  image = poster;
  notify("");
  refresh();
  controls();
}

/** 重新生成区域输入框，名称仅用于本机显示。 @returns {void} */
function zoneList() {
  const panel = element("zones");
  panel.replaceChildren();
  element("empty").hidden = !!zones.length;
  for (const zone of zones) {
    const row = document.createElement("div"), head = document.createElement("div"), name = document.createElement("input");
    const remove = document.createElement("button"), value = document.createElement("p");
    row.className = "zone";
    head.className = "row";
    value.id = zone.key;
    name.maxLength = 12;
    name.value = zone.label;
    name.setAttribute("aria-label", "区域名称");
    name.oninput = /** 即时预览名称。 */ () => { zone.label = name.value; paint(); };
    remove.textContent = "移除";
    remove.onclick = /** 删除当前多边形。 */ () => { zones.splice(zones.indexOf(zone), 1); zoneList(); };
    head.append(name, remove);
    row.append(head, value);
    panel.append(row);
  }
  reset();
}

/** 自动在门线两侧放置确认带。将线端稍向中心收拢，避免在边缘产生越界顶点。
 * @param {number} depth 有向偏移 @returns {Point[]} 确认带顶点 */
function band(depth) {
  const [[x, y], [r, b]] = points;
  const dx = r - x, dy = b - y, factor = depth / Math.hypot(dx, dy);
  /** 线段插值并沿法线平移至画面内。 @param {number} t 插值 @param {number} d 偏移倍数 @returns {Point} */
  function vertex(t, d) {
    return [Math.min(1, Math.max(0, x + dx * t - factor * dy * d)),
      Math.min(1, Math.max(0, y + dy * t + factor * dx * d))];
  }
  return [vertex(.1, 1), vertex(.9, 1), vertex(.9, .08), vertex(.1, .08)];
}

canvas.onclick = /** 只处理画面内的标定点。 @param {MouseEvent} event 点击 */ event => {
  if (!mode || !poster.naturalWidth || points.length >= 64) return;
  const box = canvas.getBoundingClientRect();
  points.push([(event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height]);
  if (mode === "door" && points.length === 2) {
    if (Math.hypot(points[0][0] - points[1][0], points[0][1] - points[1][1]) < .025) {
      points.pop();
      notify("请重新选择距起点更远的门线终点。", true);
      return;
    }
    gate = { line: points, inside: band(-.15), outside: band(.15) };
    reset();
  }
  controls();
};
for (const name of /** @type {const} */ (["door", "zone"])) {
  button(name).onclick = /** 重按当前工具取消绘制。 */ () => {
    const selected = mode === name;
    reset();
    if (!selected) mode = name;
    controls();
  };
}
button("done").onclick = /** 完成并命名用户绘制的区域。 */ () => {
  zones.push({ key: crypto.randomUUID(), label: "区域 " + (zones.length + 1), polygon: points });
  zoneList();
};
button("undo").onclick = /** 撤回最后一个点。 */ () => { points.pop(); controls(); };
button("clear").onclick = /** 清除本次回放的标定。 */ () => { gate = null; zones.length = 0; zoneList(); };
button("flip").onclick = /** 反转门线内外侧。 */ () => {
  if (gate) [gate.inside, gate.outside] = [gate.outside, gate.inside];
  reset();
};
heat.onchange = controls;

/** 逐行解码，待对应帧解压后绘制统计，避免画面错位。 @param {string} line JSON 行 @returns {Promise<void>} */
async function display(line) {
  const data = JSON.parse(line);
  if (data.status) { notify(data.status); return; }
  if (data.error) throw new Error(data.error);
  if (data.done) return;
  const bitmap = new Image();
  bitmap.src = "data:image/jpeg;base64," + data.image;
  await bitmap.decode();
  image = bitmap;
  frame = data;
  notify("正在分析…");
  refresh();
}

button("run").onclick = /** 处理背压和用户中止，取消不改变已绘制的标定。 */ async () => {
  if (task) { task.abort(); return; }
  reset();
  task = new AbortController();
  controls();
  try {
    const result = await fetch("run", { method: "POST", body: JSON.stringify({ door: gate, zones }), signal: task.signal });
    if (!result.ok || !result.body) throw new Error("暂时无法分析，请稍后重试。");
    const rows = result.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    while (true) {
      const { done, value } = await rows.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) await display(line);
    }
    notify("分析完成，画面为最后一次观测。");
  } catch (error) {
    if (task.signal.aborted) notify("已停止分析。");
    else notify(error instanceof Error ? error.message : "回放失败，请重新打开视频。", true);
  } finally { task = null; controls(); }
};
const heartbeat = setInterval(/** 关闭页面后服务自动回收。 */ () => {
  void fetch("alive", { method: "POST" }).catch(/** 会话已结束。 */ () => clearInterval(heartbeat));
}, 30_000);
button("close").onclick = /** 主动关闭私有地址和分析器。 */ async () => {
  clearInterval(heartbeat);
  task?.abort();
  try { await fetch("close", { method: "POST" }); }
  finally { document.body.textContent = "　回放已结束，可以关闭此页面。"; }
};
poster.onerror = /** 首帧失败时不允许使用无效画面进行标定。 */ () => notify("无法读取视频，请使用 MP4、MOV 或 MKV 文件。", true);
poster.onload = /** 让分析叠框与视频宽高比保持一致。 */ () => {
  canvas.width = poster.naturalWidth;
  canvas.height = poster.naturalHeight;
  reset();
};
poster.src = "poster";
