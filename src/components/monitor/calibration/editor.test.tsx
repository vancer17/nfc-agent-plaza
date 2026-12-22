/** 工作台编辑交互和前台会话测试。使用合成几何，真实账号、版本事务和边缘校验由独立集成用例覆盖。 */
import { createRef } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CalibrationCommand, CalibrationFrame, CalibrationStatus, Point } from "@/domain/calibration";
import { CalibrationEditor, type CalibrationHandle } from "./editor";
import { useTask } from "./use-task";

vi.mock("next/navigation", /** 测试仅提供返回原门店所需的路由器。 */ () => ({
  useRouter: /** 无真实页面路由。 */ () => ({ replace: vi.fn() }),
}));

const fixture: CalibrationFrame = {
  base: "base", version: "v1", revision: 1, width: 848, height: 480, frameRef: "freeze", jpeg: "AA==",
  geometry: { zones: [], exclude: [[[0, 0], [.1, 0], [.1, 1], [0, 1]]], position_regions: [], heat_exclude: [] }, rollback: null,
};

/** 每次测试提供全新的临时会话，不从本地业务读取数据。 */
function status(): CalibrationStatus {
  return { task: "task", channel: "north", maintenance: false, expiresAt: Date.now() + 60000,
    canPublish: true, canEdit: true, shopName: "门店一", label: "北门", draft: null, job: null };
}

/** 独立编辑测试保留已连接的有效定格。撤权和真实发布流由下方订阅用例与浏览器验收覆盖。 */
function stubTask(send: (url: string, init: RequestInit) => Promise<Response>): void {
  vi.stubGlobal("fetch", /** 业务请求与无变化的通知连接分开计数。 */
    async (url: string, init: RequestInit): Promise<Response> => {
      const command = JSON.parse(String(init.body));
      if (command.op !== "watch") return send(url, init);
      return new Response(new ReadableStream({
        /** 离页后收回测试通知源。 */
        start(controller): void {
          init.signal?.addEventListener("abort", /** 结束待收的行。 */ (): void => controller.close(), { once: true });
        },
      }));
    });
}

beforeEach(/** 提供 JSDOM 不具备的视口尺寸和 SVG 指针捕获能力。 */ (): void => {
  vi.stubGlobal("ResizeObserver", class {
    /** 尺寸在本用例中固定。 */
    observe(): void {}
    /** 清理时无需真实 DOM 订阅。 */
    disconnect(): void {}
  });
  vi.spyOn(SVGElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 848, 600));
  SVGElement.prototype.setPointerCapture = vi.fn();
});

afterEach(/** 清理临时 SVG 和网络能力。 */ (): void => {
  // 先卸载编辑器及对话框，effect 清理仍需使用这些临时浏览器能力。
  cleanup();
  Reflect.deleteProperty(SVGElement.prototype, "setPointerCapture");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** 仅以可访问名称驱动按钮，避免依赖具体 DOM 层次。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 在实际画面矩形内模拟一次单指触屏点选或拖动。 */
function draw(svg: HTMLElement, [x, y]: Point, end?: Point): void {
  const start = { pointerId: 1, pointerType: "touch", clientX: 10 + 848 * x, clientY: 80 + 480 * y };
  const finish = end ? { ...start, clientX: 10 + 848 * end[0], clientY: 80 + 480 * end[1] } : start;
  fireEvent.pointerDown(svg, start);
  if (end) fireEvent.pointerMove(svg, finish);
  fireEvent.pointerUp(svg, finish);
}

it("拒绝留边和已批准遮挡修改，支持拖动、撤销、键盘微调及交换内外后保存",
  /** 操作必须只修改当前图层，提交内容不能携带画面和机位运行配置。 */
  async (): Promise<void> => {
    const commands: CalibrationCommand[] = [];
    stubTask(vi.fn(/** 记录精确的客户端请求和条件版本。 */ async (_url: string, init: RequestInit): Promise<Response> => {
      const command: CalibrationCommand = JSON.parse(String(init.body));
      commands.push(command);
      if (command.op === "save") return Response.json({ data: {
        base: command.base, geometry: command.geometry, names: command.names,
        version: 1, updatedAt: Date.now(), submitted: false,
      } });
      return Response.json({ data: command.op === "status" ? status() : fixture });
    }));
    render(<CalibrationEditor shop="shop" task="task" />);
    const board = await screen.findByRole("application", { name: "标定画布" });
    click("遮挡");
    click("隐私遮挡 1");
    expect(screen.queryByRole("button", { name: "重画" })).toBeNull();
    draw(board, [.4, .4]);
    click("门线");
    click("进出门线");
    draw(board, [.2, -.1]);
    draw(board, [.25, .5]);
    draw(board, [.75, .5]);
    draw(board, [.25, .5], [.4, .4]);
    click("撤销");
    draw(board, [.25, .5]);
    fireEvent.keyDown(board, { key: "ArrowRight" });
    click("门外确认区");
    draw(board, [.3, .1]); draw(board, [.7, .1]); draw(board, [.6, .4]);
    click("门内确认区");
    draw(board, [.3, .6]); draw(board, [.7, .6]); draw(board, [.6, .9]);
    click("交换门内外");
    click("保存草稿");
    await screen.findByText(/草稿 v1/);
    const save = commands.find(/** 查找唯一主动保存。 */ (command): boolean => command.op === "save");
    expect(save).toEqual({
      op: "save", shop: "shop", task: "task", version: 0, base: "base", frameRef: "freeze", names: {},
      geometry: {
        ...fixture.geometry,
        door: {
          key: "door-north-1", line: [[.25 + 1 / 544, .5], [.75, .5]],
          outside: [[.3, .6], [expect.closeTo(.7, 12), .6], [.6, .9]],
          inside: [[.3, .1], [expect.closeTo(.7, 12), .1], [.6, .4]],
        },
      },
    });
  });

it("手绘确认区支持先选门内、撤销首点、禁止跨线及关闭辅助，折叠不改原有几何",
  /** 通过真实按钮和触摸坐标核对图层切换与临时掩码。 */
  async (): Promise<void> => {
    stubTask(vi.fn().mockResolvedValueOnce(Response.json({ data: status() }))
      .mockResolvedValueOnce(Response.json({ data: fixture })));
    render(<CalibrationEditor shop="shop" task="task" />);
    const board = await screen.findByRole("application", { name: "标定画布" });
    click("进出门线");
    draw(board, [.2, .5], [.8, .5]);
    click("门内确认区");
    expect(screen.queryByTestId("forbidden-area")).toBeNull();
    draw(board, [.2, .6]);
    expect(screen.getByText("不可绘制区域")).toBeVisible();
    draw(board, [.5, .1]);
    expect(board.querySelectorAll("circle")).toHaveLength(1);
    click("撤销");
    expect(screen.queryByTestId("forbidden-area")).toBeNull();
    click("矩形");
    draw(board, [.2, .6], [.8, .1]);
    expect(board.querySelectorAll("circle")).toHaveLength(0);
    draw(board, [.2, .6], [.8, .9]);
    expect(board.querySelectorAll("circle")).toHaveLength(4);
    click("门外确认区");
    expect(screen.getByText("不可绘制区域")).toBeVisible();
    draw(board, [.2, .8]);
    expect(board.querySelectorAll("circle")).toHaveLength(0);
    fireEvent.click(screen.getByLabelText("绘制辅助"));
    draw(board, [.2, .8]);
    draw(board, [.4, .3]);
    draw(board, [.8, .3]);
    fireEvent.doubleClick(board);
    expect(board.querySelectorAll("circle")).toHaveLength(3);
    expect(screen.queryByLabelText("进店方向")).toBeNull();
    expect(screen.queryByText(/跨过门线/)).toBeNull();
    click("门线");
    expect(screen.queryByTestId("forbidden-area")).toBeNull();
    expect(board.querySelectorAll("circle")).toHaveLength(0);
    expect(board.querySelectorAll("[data-layer] polygon")).toHaveLength(3);
    click("门线");
    click("门外确认区");
    expect(board.querySelectorAll("circle")).toHaveLength(3);
  });

it("旧草稿不自动联动，错侧在预检后显示，点击定位问题才进入图层",
  /** 无效稿不能送到提交，返回画布后仍可独立调整门线。 */
  async (): Promise<void> => {
    const geometry = { ...fixture.geometry, door: {
      key: "old", line: [[.15, .5], [.8, .5]] as Point[],
      inside: [[.2, .6], [.8, .6], [.6, .8]] as Point[],
      outside: [[.2, .2], [.8, .2], [.6, .7]] as Point[],
    } };
    const draft = { geometry, names: {}, base: fixture.base, version: 1, submitted: false, updatedAt: Date.now() };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { ...status(), draft } }))
      .mockResolvedValueOnce(Response.json({ data: fixture }));
    stubTask(fetch);
    render(<CalibrationEditor shop="shop" task="task" />);
    const board = await screen.findByRole("application", { name: "标定画布" });
    const polygon = board.querySelector('[data-layer="outside"] polygon');
    const before = polygon?.getAttribute("points");
    click("进出门线");
    draw(board, [.15, .5], [.1, .55]);
    expect(polygon?.getAttribute("points")).toBe(before);
    click("撤销");
    click("复核");
    expect(screen.queryByText(/跨过门线/)).toBeNull();
    click("预检");
    expect(screen.getByText(/跨过门线/)).toBeVisible();
    expect(board.querySelector("[data-invalid-edge]")).toBeNull();
    expect(screen.getByRole("button", { name: "提交复核" })).toBeDisabled();
    click("定位问题");
    expect(board.querySelector("[data-invalid-edge]")).not.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

it("页内返回、切店、侧栏、后退共用退出确认，继续编辑不丢点，保存成功后才允许离开",
  /** 只有用户主动选择保存后离开才发起条件写入，脏稿不能直接交给监控墙。 */
  async (): Promise<void> => {
    /** JSDOM 缺少原生对话框，使用 open 属性模拟可访问性。 */
    HTMLDialogElement.prototype.showModal = function (): void { this.open = true; };
    /** 关闭时同步清理状态。 */
    HTMLDialogElement.prototype.close = function (): void { this.open = false; };
    const editor = createRef<CalibrationHandle>();
    const onExit = vi.fn(), switchShop = vi.fn(), onPreview = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: status() }))
      .mockResolvedValueOnce(Response.json({ data: fixture }))
      .mockResolvedValueOnce(Response.json({ data: { base: fixture.base, version: 1, geometry: fixture.geometry,
        names: {}, submitted: false, updatedAt: Date.now() } }));
    stubTask(fetch);
    const previous = history.state;
    render(<><a href="/merchant">工作台</a><CalibrationEditor ref={editor} shop="shop" task="task"
      onExit={onExit} onPreview={onPreview} /></>);
    const board = await screen.findByRole("application", { name: "标定画布" });
    click("进出门线");
    draw(board, [.2, .3]);
    expect(screen.getByRole("button", { name: "预览草稿" })).toBeDisabled();
    click("返回监控");
    expect(onExit).not.toHaveBeenCalled();
    click("继续编辑");
    fireEvent.click(screen.getByText("工作台"));
    click("继续编辑");
    act(/** 切店与标定页共用退出保护。 */ (): void => editor.current?.requestLeave(switchShop));
    click("继续编辑");
    expect(switchShop).not.toHaveBeenCalled();
    history.replaceState(previous, "");
    fireEvent(window, new PopStateEvent("popstate"));
    click("继续编辑");
    expect(screen.getByLabelText("门线顶点 1")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(2);
    act(/** 此次主动确认保存后离开。 */ (): void => editor.current?.requestLeave(switchShop));
    click("保存后离开");
    await waitFor(/** 只有保存回执已收到才通知门店切换。 */ (): void => expect(switchShop).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(onPreview).not.toHaveBeenCalled();
    history.replaceState(previous, "");
  });

it("预览只传已保存的当前草稿与最小定格依据，未使用授权图像和自动保存",
  /** 监控墙需要复验的帧版本不包含原始 jpeg 或其他计划。 */
  async (): Promise<void> => {
    const draft = { base: fixture.base, geometry: fixture.geometry, names: {}, submitted: false, version: 2, updatedAt: Date.now() };
    const preview = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { ...status(), draft } }))
      .mockResolvedValueOnce(Response.json({ data: fixture }));
    stubTask(fetch);
    const previous = history.state;
    vi.spyOn(history, "back").mockImplementation(/** 退出后无需真实路由。 */ (): void => {});
    render(<CalibrationEditor shop="shop" task="task" onExit={vi.fn()} onPreview={preview} />);
    await screen.findByTestId("calibration-frame");
    click("预览草稿");
    expect(preview).toHaveBeenCalledWith(draft, { version: fixture.version, frameRef: fixture.frameRef });
    expect(fetch).toHaveBeenCalledTimes(2);
    history.replaceState(previous, "");
  });

it("定格响应迟到不能恢复已撤销的机位、任务信息或操作入口",
  /** 撤权与切号先终止交付，即使模拟响应忽略 AbortSignal 也不恢复。 */
  async (): Promise<void> => {
    const events = new EventTarget();
    vi.stubGlobal("BroadcastChannel", class {
      /** 在同一任务下模拟账户变化通知。 */
      addEventListener = events.addEventListener.bind(events);
      /** 不打开真实跨标签订阅。 */
      close(): void {}
    });
    let finish: ((value: Response) => void) | undefined;
    const pending = new Promise<Response>(/** 控制帧回执顺序。 */ (done): void => { finish = done; });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: status() })).mockReturnValueOnce(pending);
    stubTask(fetch);
    render(<CalibrationEditor shop="shop" task="task" sessionId="terminal" />);
    await waitFor(/** 确认已开始取帧。 */ (): void => { expect(fetch).toHaveBeenCalledTimes(2); });
    expect(fetch.mock.calls[1][1].headers["X-Preview-Session"]).toBe("terminal");
    act(/** 收到账户权限变化。 */ (): void => { events.dispatchEvent(new MessageEvent("message")); });
    await act(/** 遗留请求在撤权后返回。 */ async (): Promise<void> => {
      finish?.(Response.json({ data: fixture }));
      await pending;
    });
    expect(screen.getByRole("alert")).toHaveTextContent("登录状态已变化");
    expect(screen.queryByTestId("calibration-frame")).toBeNull();
    expect(screen.queryByText(/北门/)).toBeNull();
    expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
  });

it("切后台立即清除图像，返回后另一终端的新版本不能与本地修改静默合并",
  /** 即使定格重取成功，旧版本的撤销历史也不能用于条件保存。 */
  async (): Promise<void> => {
    const remote = status();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: remote }))
      .mockResolvedValueOnce(Response.json({ data: fixture }));
    stubTask(fetch);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    render(<CalibrationEditor shop="shop" task="task" />);
    await screen.findByTestId("calibration-frame");
    click("分区");
    click("添加统计区");
    hidden.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    expect(screen.queryByTestId("calibration-frame")).toBeNull();
    expect(screen.getByRole("button", { name: "保存草稿" })).toBeDisabled();
    remote.draft = { version: 2, geometry: fixture.geometry, names: {}, base: fixture.base,
      updatedAt: Date.now(), submitted: false };
    fetch.mockResolvedValueOnce(Response.json({ data: remote })).mockResolvedValueOnce(
      Response.json({ data: { ...fixture, frameRef: "new" } }));
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    await screen.findByText(/另一终端已保存/);
    expect(screen.getByRole("button", { name: "保存草稿" })).toBeDisabled();
    click("放弃本地修改，使用最新版本");
    expect(screen.getByText(/草稿 v2/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "统计区 1" })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

it("完成发布后允许载入前一版几何，必须重新保存预检，不能沿用旧的提交",
  /** 检查发布回读与更高修订的回退流程，禁止把历史规则直接视为已生效。 */
  async (): Promise<void> => {
    const current = status();
    current.job = { id: "job", revision: 1, state: "active", effectiveAt: Date.now(), message: "已确认观测" };
    current.draft = { version: 1, geometry: fixture.geometry, names: {}, base: "old",
      updatedAt: Date.now(), submitted: true };
    const rollback = { ...fixture.geometry, zones: [{ key: "entry", polygon: [[.3, .4], [.4, .8], [.8, .8]] }] };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: current }))
      .mockResolvedValueOnce(Response.json({ data: { ...fixture, rollback } }));
    stubTask(fetch);
    render(<CalibrationEditor shop="shop" task="task" />);
    await screen.findByText("已发布");
    expect(screen.queryByText(/原草稿基于其他修订/)).toBeNull();
    click("载入上一版几何");
    expect(screen.getByRole("button", { name: "保存草稿" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "预检" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "核准发布" })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

it("移机时只继承已批准遮挡，位置核准、门线、分区与热度排除均需重画",
  /** 当前几何仅用于提交前的差异核对。 */
  async (): Promise<void> => {
    const original = { ...fixture.geometry, zones: [{ key: "old", polygon: [[0, 0], [1, 0], [.2, .5]] }],
      door: { key: "exit", line: [[0, .4], [.9, .4]], inside: [], outside: [] }, position_regions: [[[.1, .1], [.9, .1], [.9, .9], [.1, .9]]], heat_exclude: [[[0, 0], [1, 0], [.2, .5]]] };
    stubTask(vi.fn().mockResolvedValueOnce(Response.json({ data: { ...status(), maintenance: true } }))
      .mockResolvedValueOnce(Response.json({ data: { ...fixture, geometry: original } })));
    render(<CalibrationEditor shop="shop" task="task" />);
    await screen.findByTestId("calibration-frame");
    expect(screen.getByRole("button", { name: "隐私遮挡 1" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "热力排除 1" })).toBeNull();
    click("门线");
    expect(screen.getByRole("button", { name: "进出门线" })).toBeEnabled();
    click("复核");
    expect(screen.getByText("移除门线及确认区")).toBeVisible();
    expect(screen.getByText("统计区 1 → 0 个")).toBeVisible();
    expect(screen.getByText("位置核准区 1 → 0 个")).toBeVisible();
  });

it("维护核准后只复核终态，任务不通过已释放的维护桥继续索取定格",
  /** 即使原本未开启分析也要保留成功回执和返回入口。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const current = { ...status(), maintenance: true, job: {
      id: "j", revision: 2, state: "inactive", effectiveAt: Date.now(), message: "未启动分析",
    } };
    const fetch = vi.fn(/** 故意拒绝取图，验证成功回执不受维护桥生命周期影响。 */
      async (_url: string, init: RequestInit): Promise<Response> =>
        JSON.parse(String(init.body)).op === "status" ? Response.json({ data: current }) : new Response(null, { status: 403 }));
    stubTask(fetch);
    render(<CalibrationEditor shop="shop" task="task" />);
    await act(/** 核准后保持静止，不再触发定时查询。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(4100); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText("已写入，待分析启用")).toBeVisible();
    expect(screen.getByRole("button", { name: "返回监控" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "取帧" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
  });

it("固定机位核准后销毁上一代检查，迟到的 409 不会清掉新修订和发布回执",
  /** 精确控制旧检查晚于新画面返回，验证客户端代际隔离。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const current = status();
    current.draft = { version: 1, submitted: true, base: fixture.base, names: {}, geometry: fixture.geometry, updatedAt: Date.now() };
    let finish: ((response: Response) => void) | undefined;
    const pending = new Promise<Response>(/** 暂挂上一代定格检查。 */ (resolve): void => { finish = resolve; });
    const job = { id: "j", state: "active", revision: 2, effectiveAt: Date.now(), message: "新版本已加载" };
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: current }))
      .mockResolvedValueOnce(Response.json({ data: fixture }))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ data: { digest: "digest", changed: true } }))
      .mockResolvedValueOnce(Response.json({ data: job }))
      .mockResolvedValueOnce(Response.json({ data: { ...current, job } }))
      .mockResolvedValueOnce(Response.json({ data: { ...fixture, frameRef: "next", revision: 2, base: "new" } }))
      .mockResolvedValueOnce(new Response(new ReadableStream()));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(/** 同一任务切换至下一次定格。 */ () => useTask({ shop: "shop", task: "task" }));
    await act(/** 首次定格后触发在途检查。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(2010); });
    const drawing = { geometry: fixture.geometry, names: {} };
    await act(/** 预检和发布必须分开进行。 */ async (): Promise<void> => {
      await result.current.execute("validate", drawing);
    });
    await act(/** 核准成功触发新一代查询。 */ async (): Promise<void> => {
      await result.current.execute("publish", drawing, "demo");
    });
    await act(/** 旧请求即使不响应中止也不能干扰新状态。 */ async (): Promise<void> => {
      finish?.(Response.json({ error: "旧定格已失效" }, { status: 409 }));
      await pending;
    });
    expect(result.current.frame?.revision).toBe(2);
    expect(result.current.status?.job?.state).toBe("active");
    expect(result.current.error).toBe("");
  });

it("发布等待仅接收阶段推送，终态回读一次，不因保活或长时间空闲轮询",
  /** 交错发送分片、保活和多个阶段，模拟 HTTP 边界与业务行不同步。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const job = { id: "queued1", revision: 2, state: "queued", effectiveAt: Date.now(), message: "已预约" };
    const active = { ...job, state: "active" };
    const current = { ...status(), maintenance: true, job };
    const encoder = new TextEncoder();
    let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      /** 控制真实字节流的各次交付。 */
      start(controller): void { sink = controller; },
    });
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: current }))
      .mockResolvedValueOnce(new Response(stream))
      .mockResolvedValueOnce(Response.json({ data: { ...current, job: active } }));
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(/** 只订阅获准的发布键。 */ () => useTask({ shop: "shop", task: "task" }));
    await act(/** 空闲时无额外请求。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(6100); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ op: "watch", shop: "shop", task: "task", source: { key: job.id } });
    await act(/** 分割在多字节中文内部。 */ async (): Promise<void> => {
      const line = encoder.encode(JSON.stringify({ data: { ...job, state: "waiting" } }) + "\n\n");
      sink?.enqueue(line.slice(0, -6));
      sink?.enqueue(line.slice(-6));
      await vi.advanceTimersByTimeAsync(6100);
    });
    expect(result.current.status?.job?.state).toBe("waiting");
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(/** 终态触发单次恢复快照。 */ async (): Promise<void> => {
      sink?.enqueue(encoder.encode(JSON.stringify({ data: active }) + "\n"));
      sink?.close();
      await vi.advanceTimersByTimeAsync(6100);
    });
    expect(result.current.status?.job?.state).toBe("active");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
