/** 单窗的低帧率、撤权、迟到响应和手动定格。虚拟时钟只驱动浏览器，不启动边缘采集。 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { MonitorPlayer } from "./monitor-player";

const context = { drawImage: vi.fn(), clearRect: vi.fn() };
let calls: number, heats: number, status: number;

/** 服务器返回首帧后，后续请求需等待下一帧的到达事件。 */
async function fixture(path: string): Promise<Response> {
  if (path.includes("/heat?")) {
    heats++;
    return Response.json({
      start: 0,
      end: 900,
      width: 34,
      height: 20,
      values: [],
      coverage: 1,
      reference: null,
      status: "empty",
      blocked: [],
      exclude: [],
    });
  }
  calls++;
  if (calls > 1) await arrival(1100);
  if (status) return new Response(null, { status });
  return new Response("bitmap", {
    headers: {
      "X-Source-Width": "1280",
      "X-Source-Height": "720",
      "X-Frame-Age": "0",
      "X-Frame-Cursor": "cycle." + calls,
    },
  });
}

/** 只在测试传输层控制下一次到帧时间。 */
function arrival(delay: number): Promise<void> {
  return new Promise(/** 等待模拟服务端发出事件。 */ (resolve): void => { setTimeout(resolve, delay); });
}

/** 使用与视频墙相同的常规选中窗口参数。 */
function setup(): ComponentProps<typeof MonitorPlayer> {
  return {
    shopId: "one",
    channel: {
      id: "door",
      label: "入口",
      group: "",
      online: true,
      heatmap: true,
      version: "p1.1.0123456789abcdef",
    },
    metric: "dwell",
    period: "5m",
    range: "auto",
    opacity: 80,
    active: true,
    heat: true,
    onExpired: vi.fn(),
    onRefresh: vi.fn(),
  };
}

/** 逐批执行定时器并等待 React 提交本次状态变化。 */
async function tick(ms: number): Promise<void> {
  await act(
    /** 推进受控模拟时钟。 */ async () => {
      await vi.advanceTimersByTimeAsync(ms);
    },
  );
}

beforeEach(
  /** 不使用本机图片解码能力，观察每次实际绘图。 */
  () => {
    calls = heats = status = 0;
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date(1800000000000) });
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 544, height: 320, close: vi.fn() }));
    vi.stubGlobal("fetch", fixture);
  },
);

afterEach(
  /** 释放模拟的浏览器 API。 */
  () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  },
);

it("旧帧到期隐藏，低帧率恢复后同一时段只查询一次，断流时清除热度", /** 短时等帧保留隐藏网格，持续断流不保留任何图层。 */
async () => {
  render(<MonitorPlayer {...setup()} />);
  await tick(0);
  await tick(0);
  const canvas = screen.getByLabelText("入口 实时预览");
  expect(canvas).toBeVisible();
  expect(screen.getByRole("status", { name: "低帧率预览" })).toBeVisible();
  expect(heats).toBe(1);
  expect(screen.getByText(/无活动记录/)).toBeVisible();
  await tick(1020);
  expect(canvas).not.toBeVisible();
  expect(screen.queryByRole("status", { name: "低帧率预览" })).toBeNull();
  expect(screen.getByText(/无活动记录/)).not.toBeVisible();
  await tick(100);
  expect(canvas).toBeVisible();
  expect(heats).toBe(1);
  expect(context.drawImage).toHaveBeenCalledTimes(2);
  status = 204;
  await tick(1700);
  expect(screen.queryByText(/无活动记录/)).toBeNull();
  expect(canvas).not.toBeVisible();
});

it("单路权限变化时重读目录，配对失效才退出整店会话", /** 区分单路撤权和配对失效。 */
async () => {
  const props = setup();
  render(<MonitorPlayer {...props} />);
  await tick(0);
  status = 403;
  await tick(1100);
  expect(props.onExpired).not.toHaveBeenCalled();
  expect(props.onRefresh).toHaveBeenCalledOnce();
  expect(screen.getByLabelText("入口 实时预览")).not.toBeVisible();
  status = 401;
  await tick(4100);
  expect(props.onExpired).toHaveBeenCalledOnce();
  const end = calls;
  await tick(4000);
  expect(calls).toBe(end);
});

it("取景定格持续验证新帧，不替换原画面，不请求热度", /** 定格期间即使收到新的遮挡画面，也仅更新帧龄。 */
async () => {
  const props = { ...setup(), install: true, tracking: true };
  const install = vi.fn(fixture);
  vi.stubGlobal("fetch", install);
  const { rerender } = render(<MonitorPlayer {...props} />);
  await tick(0);
  rerender(<MonitorPlayer {...props} frozen />);
  await tick(1200);
  expect(screen.getByText(/已定格/)).toBeVisible();
  expect(install).toHaveBeenCalledWith(expect.stringContaining("/api/monitor/install-frame?"), expect.anything());
  expect(install).not.toHaveBeenCalledWith(expect.stringContaining("/api/monitor/analysis?"), expect.anything());
  expect(context.drawImage).toHaveBeenCalledOnce();
  expect(heats).toBe(0);
  rerender(<MonitorPlayer {...props} />);
  await tick(1100);
  expect(screen.getByText(/实时取景/)).toBeVisible();
  expect(context.drawImage).toHaveBeenCalledTimes(2);
});

/** 同一帧的原始宽高、游标与识别结果。无结果和本帧无人使用不同的响应头。 */
function sample(number: number, boxes?: string, metadata: Record<string, string> = {}): Response {
  const measured: Record<string, string> = boxes !== undefined && !Object.keys(metadata).length ? {
    "X-Analysis-Version": "2", "X-Analysis-Tracking": JSON.stringify({
      segment: "source:1", source: { num: String(number), den: 5 },
      observations: (JSON.parse(boxes) as number[][]).map(/** 测试默认帧使用逐框强实测。 */ (box): { id: number; evidence: string } => ({ id: box[4], evidence: "strong" })),
    }),
  } : {};
  return new Response("bitmap", { headers: {
    "X-Source-Width": "848", "X-Source-Height": "480", "X-Frame-Age": "0", "X-Frame-Cursor": "source." + number,
    ...(boxes === undefined ? {} : { "X-Analysis-Boxes": boxes }),
    ...measured, ...metadata,
  } });
}

it("HTTP抽帧保留第二版弱框，协议残缺不能显示为强框", async () => {
  const props = setup();
  const metadata = { "X-Analysis-Version": "2", "X-Analysis-Tracking": JSON.stringify({
    segment: "run:1", source: { num: "9", den: 5 }, observations: [{ id: 17, evidence: "weak" }],
  }) };
  let sent = 0;
  vi.stubGlobal("fetch", async () => {
    if (sent++) {
      await arrival(220);
      return sample(sent, "[[0.2,0.1,0.4,0.8,17]]", { "X-Analysis-Version": "2" });
    }
    return sample(1, "[[0.2,0.1,0.4,0.8,17]]", metadata);
  });
  render(<MonitorPlayer {...props} heat={false} tracking active={false} />);
  await tick(0);
  expect(screen.getByTestId("tracking-boxes").querySelector("rect")).toHaveAttribute("data-evidence", "weak");
  await tick(220);
  expect(screen.queryByTestId("tracking-boxes")).toBeNull();
  expect(screen.getByText("分析暂不可用")).toBeVisible();
});

it("HTTP等待响应不清新帧或续期，原帧满一秒仍清除并保持下一次请求", async () => {
  const props = setup();
  let sent = 0;
  vi.stubGlobal("fetch", vi.fn(/** 204 表示长轮询尚无新结果，下一次请求继续等待。 */ async (): Promise<Response> => {
    if (sent++ === 0) return sample(1, "[[0.2,0.1,0.4,0.8,17]]");
    await arrival(sent === 2 ? 200 : 1200);
    return new Response(null, { status: 204 });
  }));
  render(<MonitorPlayer {...props} heat={false} tracking active={false} />);
  await tick(0);
  expect(screen.getByText("#017")).toBeVisible();
  await tick(200);
  expect(screen.getByText("#017")).toBeVisible();
  expect(screen.getByRole("status", { name: "低帧率预览" })).toBeVisible();
  expect(context.clearRect).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
  await tick(200);
  expect(fetch).toHaveBeenCalledTimes(3);
  await tick(601);
  expect(screen.queryByText("#017")).toBeNull();
  expect(screen.getByLabelText("入口 实时预览")).not.toBeVisible();
  expect(screen.queryByText("分析暂不可用")).toBeNull();
  expect(props.onRefresh).not.toHaveBeenCalled();
});

it("连续立即返回204时限制重试频率，旧帧仍在一秒后过期", async () => {
  const props = setup();
  let sent = 0;
  vi.stubGlobal("fetch", vi.fn(/** 不模拟服务端等待，覆盖快速空响应不会造成微任务忙循环。 */ async (): Promise<Response> =>
    sent++ === 0 ? sample(1, "[[0.2,0.1,0.4,0.8,17]]") : new Response(null, { status: 204 })));
  render(<MonitorPlayer {...props} heat={false} tracking active={false} />);
  await tick(0);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByText("#017")).toBeVisible();
  await tick(999);
  expect(fetch).toHaveBeenCalledTimes(6);
  expect(screen.getByText("#017")).toBeVisible();
  await tick(2);
  expect(fetch).toHaveBeenCalledTimes(7);
  expect(screen.queryByText("#017")).toBeNull();
  expect(screen.getByLabelText("入口 实时预览")).not.toBeVisible();
  expect(screen.queryByText("分析暂不可用")).toBeNull();
  expect(props.onRefresh).not.toHaveBeenCalled();
});

it("非焦点抽帧常驻编号框，空场和无分析的普通帧静默清框，故障和撤权独立处理",
  /** 相邻两帧绝不借用上一帧坐标。 */
  async () => {
    const props = setup();
    const fetchSample = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sample(1, "[[0.2,0.1,0.4,0.8,17]]"))
      .mockResolvedValueOnce(sample(2, "[]"))
      .mockResolvedValueOnce(sample(3))
      .mockResolvedValueOnce(sample(4, "[[0.5,0.1,0.2,0.3,91]]"))
      .mockResolvedValueOnce(sample(5, "[[0.1,0.2,0.4,0.7,18]]"))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", /** 按顺序交付首帧，之后在收到新消息时返回。 */ async (...args: Parameters<typeof fetch>) => {
      const sent = fetchSample.mock.calls.length;
      if (sent) await arrival(sent === 1 ? 550 : 220);
      return fetchSample(...args);
    });
    const view = render(<MonitorPlayer {...props} heat={false} tracking active={false} />);
    await tick(0);
    expect(screen.getByRole("status", { name: "低帧率预览" })).toBeVisible();
    expect(fetchSample).toHaveBeenCalledWith(expect.stringContaining("/api/monitor/analysis?"), expect.anything());
    const boxes = screen.getByTestId("tracking-boxes");
    expect(boxes.querySelector("rect")).toHaveAttribute("x", "200");
    expect(boxes.querySelector("line")).toBeNull();
    expect(screen.getByText("#017")).toBeVisible();
    view.rerender(<MonitorPlayer {...props} heat={false} tracking />);
    expect(screen.getByText("#017")).toBeVisible();
    expect(fetchSample).toHaveBeenCalledTimes(1);
    await tick(550);
    expect(screen.queryByText("本帧无人")).toBeNull();
    expect(screen.queryByText("#017")).toBeNull();
    expect(screen.getByTestId("tracking-synced")).toBeVisible();
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    await tick(220);
    expect(screen.queryByText("等待同步")).toBeNull();
    expect(screen.queryByTestId("tracking-synced")).toBeNull();
    expect(screen.getByLabelText("入口 实时预览")).toBeVisible();
    await tick(220);
    expect(screen.getByText("分析暂不可用")).toBeVisible();
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    await tick(220);
    expect(screen.getByTestId("tracking-boxes")).toBeVisible();
    await tick(220);
    expect(props.onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("tracking-boxes")).toBeNull();
    expect(screen.getByLabelText("入口 实时预览")).not.toBeVisible();
  });

it("正式标线按版本投影在原图内，热力简化显示且不重建订阅，过期帧同步清除",
  /** 保持同一标签和 848 × 480 画幅。 */
  async () => {
    const props = setup();
    const rules = {
      version: props.channel.version,
      door: {
        line: [[.5, .1], [.5, .9]], inside: [[.1, .1], [.4, .1], [.4, .9]], outside: [[.7, .1], [.9, .1], [.7, .8]],
      },
      zones: [{ key: "desk", polygon: [[0, 0], [.1, .2], [.5, .4]], name: "咨询台" }],
    };
    const read = vi.fn(/** 请求公开标线的次数应独立于取帧次数。 */ async (url: string): Promise<Response> => {
      if (url.includes("/overlay?")) return Response.json(rules);
      if (url.includes("/heat?")) return fixture(url);
      if (url.endsWith("after=")) return sample(1);
      await arrival(1200);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", read);
    const view = render(<MonitorPlayer {...props} lines="detail" heat={false} />);
    await tick(0);
    const layer = screen.getByLabelText("已生效标线");
    const canvas = screen.getByLabelText("入口 实时预览");
    expect(canvas.parentElement).toContainElement(layer);
    expect(Number.parseFloat(canvas.parentElement?.style.aspectRatio ?? "")).toBeCloseTo(848 / 480, 4);
    expect(layer).toHaveAttribute("fill", "none");
    expect(layer).not.toHaveAttribute("stroke-dasharray");
    expect(screen.getByLabelText("进店方向").style.transform).toContain("rotate(3.14159");
    expect(screen.getByText("咨询台")).toBeVisible();
    view.rerender(<MonitorPlayer {...props} lines="brief" />);
    await tick(220);
    expect(screen.getByLabelText("入口 实时预览")).toBe(canvas);
    expect(screen.queryByText("咨询台")).toBeNull();
    expect(screen.getByLabelText("已生效标线")).toBe(layer);
    expect(read.mock.calls.filter(/** 只计算规则读取。 */ ([url]): boolean => url.includes("/overlay?"))).toHaveLength(1);
    await tick(800);
    expect(screen.queryByLabelText("已生效标线")).toBeNull();
    expect(canvas).not.toBeVisible();
  });

it("草稿仅按相同机位版本显示并持续验权，撤权后清掉虚线",
  /** 模拟任务撤销，但普通预览和同一帧的正式授权仍有效。 */
  async () => {
    const props = setup();
    const draft = { task: "task", channel: props.channel.id, expiresAt: Date.now() + 5000, revision: 2, version: props.channel.version };
    const revoked = vi.fn();
    let checks = 0, frames = 0;
    vi.stubGlobal("fetch", vi.fn(/** 草稿读操作不能带图像或其他机位信息。 */ async (url: string, init: RequestInit) => {
      if (url.endsWith("/calibration")) {
        expect(JSON.parse(String(init.body))).toEqual({ op: "overlay", task: "task", shop: "one", version: 2 });
        return checks++ ? new Response(null, { status: 403 }) :
          Response.json({ data: { version: draft.version, submitted: true, zones: [] } });
      }
      if (frames) await arrival(220);
      return sample(++frames);
    }));
    render(<MonitorPlayer {...props} lines="brief" heat={false} draft={draft} onDismissDraft={revoked} />);
    await tick(0);
    expect(screen.getByLabelText("草稿标线")).toHaveAttribute("stroke-dasharray", "7 5");
    expect(screen.getByText("草稿 v2 · 待核准，未生效")).toBeVisible();
    await tick(2010);
    expect(revoked).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("草稿标线")).toBeNull();
    expect(screen.getByLabelText("入口 实时预览")).toBeVisible();
  });
