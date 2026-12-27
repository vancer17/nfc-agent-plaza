/** 目标机验收用的独立 Chromium 观看者。只在指定的本机工作台登录，不修改标定和布局。 */
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

/** 在应用脚本运行前记录连接。@param {boolean} hidden 只在验收窗口中排除检测框。 */
function instrument(hidden) {
  if (hidden) {
    window.EventSource = class extends EventSource {
      /** @param {string|URL} url 客流订阅地址。@param {EventSourceInit} [options] 连接选项。 */
      constructor(url, options) {
        super(url, options);
        if (!new URL(this.url).pathname.endsWith("/monitor/analytics/stream")) return;
        this.addEventListener("message", /** 保留原始帧时间、区域、人数和热力。 */ event => {
          const snapshot = JSON.parse(event.data);
          for (const item of snapshot.items) item.boxes = [];
          Object.defineProperty(event, "data", { value: JSON.stringify(snapshot) });
        });
      }
    };
  }
  /** @type {RTCPeerConnection[]} 本次页面创建的连接。 */
  const peers = [];
  window.RTCPeerConnection = new Proxy(RTCPeerConnection, {
    /** @param {typeof RTCPeerConnection} Target 原生构造器。 @param {[RTCConfiguration?]} args 原始参数。 */
    construct(Target, args) {
      const peer = new Target(...args);
      peers.push(peer);
      return peer;
    },
  });
  /** @type {Map<HTMLVideoElement,number>} 按实际提交帧数计算，回调频率可能较低。 */
  const shown = new Map();
  /** @type {Set<HTMLVideoElement>} 收到 RTP 元数据的画面。 */
  const timed = new Set();
  let draws = 0;
  const stroke = CanvasRenderingContext2D.prototype.strokeRect;
  CanvasRenderingContext2D.prototype.strokeRect =
  /** 仅计检测框笔画次数，避免保存坐标或图像。 @param {number} x @param {number} y @param {number} w @param {number} h */
  function (x, y, w, h) {
    draws++;
    return stroke.call(this, x, y, w, h);
  };

  Object.assign(window, {
    /** 等画面就绪后挂接，采样期间不改变播放器。 */
    watchWall() {
      for (const video of document.querySelectorAll("video")) {
        /** @type {VideoFrameRequestCallback} 记录该视频实际呈现计数。 */
        function observe(_now, metadata) {
          shown.set(video, metadata.presentedFrames);
          if (metadata.rtpTimestamp !== undefined) timed.add(video);
          if (video.isConnected) video.requestVideoFrameCallback(observe);
        }
        video.requestVideoFrameCallback(observe);
      }
    },
    /** 按本次固定的画面顺序读取呈现计数、丢帧、冻结和当前连接数量。 */
    async measureWall() {
      let dropped = 0, freezes = 0;
      for (const peer of peers) {
        for (const stat of (await peer.getStats()).values()) {
          if (stat.type !== "inbound-rtp" || stat.kind !== "video") continue;
          dropped += stat.framesDropped || 0;
          freezes += stat.freezeCount || 0;
        }
      }
      const frames = Array.from(document.querySelectorAll("video"), /** 同一页面的稳定顺序。 */ video => shown.get(video) ?? 0);
      return { at: performance.now(), peers: peers.length, frames, timed: timed.size, draws, dropped, freezes };
    },
  });
}

/** @typedef {{at:number,peers:number,frames:number[],timed:number,draws:number,dropped:number,freezes:number}} Stats 一次汇总。 */

/** 校验限定的目标，使用独立会话并在结束时撤销。 */
async function run() {
  const { values } = parseArgs({ options: {
    shop: { type: "string" }, port: { type: "string", default: "3000" },
    seconds: { type: "string", default: "60" }, hidden: { type: "boolean" },
  } });
  const port = Number(values.port), seconds = Number(values.seconds);
  if (!values.shop || !/^[a-zA-Z0-9_-]{1,90}$/.test(values.shop) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isInteger(seconds) || seconds < 1 || seconds > 7200) {
    throw new Error("请指定 --shop 门店ID，可选 --port 本机端口、--seconds 1到7200 和 --hidden");
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("需要交互终端");
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  let username, password;
  try {
    console.info("输入本机工作台用户名并回车，输入不回显。");
    username = (await prompt.question("")).trim();
    console.info("输入登录密码并回车，输入不回显。");
    password = await prompt.question("");
  } finally { prompt.close(); }
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      baseURL: "http://127.0.0.1:" + port, viewport: { width: 1640, height: 940 },
    });
    const auth = await page.request.post("/api/auth/login", { data: { username, password }, maxRedirects: 0 });
    if (!auth.ok()) throw new Error("请检查工作台端口及登录凭据。");
    try {
      await page.addInitScript(instrument, !!values.hidden);
      await page.goto("/merchant/monitor?shop=" + values.shop, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(/** 所有可见视频均已解码。 */ () => {
        const players = Array.from(document.querySelectorAll("video"));
        return players.length > 0 && players.every(/** 画面已可用。 */ v => v.videoWidth > 0 && !v.paused);
      });
      await page.evaluate("window.watchWall()");
      await page.waitForTimeout(3000);
      /** @type {Stats} 预热后的基线。 */
      const start = await page.evaluate("window.measureWall()");
      await page.waitForTimeout(seconds * 1000);
      /** @type {Stats} 统计末点。 */
      const end = await page.evaluate("window.measureWall()");
      if (start.peers !== end.peers || end.frames.length !== start.frames.length || end.peers !== end.frames.length) {
        throw new Error("存在重连或画面切换，不能作为稳定样本");
      }
      const fps = end.frames.map(/** 固定布局每路的实际呈现帧率。 */ (n, i) =>
        Number(((n - start.frames[i]) * 1000 / (end.at - start.at)).toFixed(2)));
      console.info(JSON.stringify({ browser: browser.version(), seconds, fps, peers: end.peers, timed: end.timed,
        dropped: end.dropped - start.dropped, freezes: end.freezes - start.freezes, boxesDrawn: end.draws - start.draws }));
    } finally {
      await page.request.post("/api/auth/logout", { data: {}, maxRedirects: 0 });
    }
  } finally {
    await browser.close();
  }
}

run().catch(/** 出错时不打印请求、媒体地址或浏览器内部日志。 */ error => {
  console.error("测量失败。请确认参数、本机网页、Chromium、各机位播放和连接稳定性。%s", error.name);
  process.exitCode = 1;
});
