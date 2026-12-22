/**
 * 门店监控授权导航回归。模拟同源接口和浏览器路由，使用真实选店、配对与预览组件，
 * 仅下发空目录，不访问任何摄像头。服务端凭据使用和撤销由授权集成测试验证。
 */
import { locks } from "node:worker_threads";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorGate, MonitorSelection } from "./monitor-gate";

const replace = vi.hoisted(
  /** 记录切店或注销完成后的历史替换动作。 */
  () => vi.fn<(href: string) => void>(),
);
vi.mock("next/navigation",
  /** 仅截获组件主动发出的页面跳转。 */
  () => ({
    /** 为会话组件提供可观察的路由操作。 */
    useRouter: () => ({ replace }),
  }),
);

const stores = [{ id: "s1", name: "一店" }, { id: "s2", name: "二店" }];
const selected = { shopId: "s1", shopName: "一店", shops: stores, enabled: true };
const second = { ...selected, shopId: "s2", shopName: "二店" };
const fetchMonitor = vi.fn<typeof fetch>();
const needsDialog = !HTMLDialogElement.prototype.showModal;

/** 通过界面可见操作进行切店或注销，避免直接调用组件回调。 */
function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

/** 经更多操作二次确认后，才开始本浏览器的监控注销。 */
async function logout(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: "更多操作" }));
  click("结束本浏览器监控授权");
  click("确认结束");
}

/** 代表授权成功但尚未添加设备的店铺，避免引入播放器及媒体请求。 */
function authorized(): Response {
  return Response.json({ canManage: false, channels: [], expiresAt: Date.now() + 60_000 });
}

beforeEach(
  /** 独立设置本次请求队列与桌面断点。 */
  (): void => {
    replace.mockClear();
    if (needsDialog) {
      HTMLDialogElement.prototype.showModal = /** 测试环境只模拟原生打开状态。 */ function (): void { this.open = true; };
      HTMLDialogElement.prototype.close = /** 模拟对话框关闭。 */ function (): void { this.open = false; };
    }
    vi.stubGlobal("fetch", fetchMonitor.mockReset());
    vi.stubGlobal("matchMedia",
      /** 此处不改变屏幕尺寸，提供可释放的监听入口。 */
      () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
    );
  },
);

afterEach(/** 清理测试站点的浏览器替身。 */ (): void => {
  // 卸载时 React 仍可能提交刚配对成功的视频墙订阅，保留断点查询直到清理完成。
  cleanup();
  if (needsDialog) {
    Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  }
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

it("无参选店页不读取授权，选店后直接在本店详情中配对",
  /** 只有配对后重新检查授权通过，才展示预览。 */
  async (): Promise<void> => {
    const view = render(<MonitorSelection shops={stores} />);
    expect(screen.getByRole("link", { name: "一店" })).toHaveAttribute("href", "/merchant/monitor?shop=s1");
    expect(fetchMonitor).not.toHaveBeenCalled();
    fetchMonitor.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(authorized());
    view.rerender(<MonitorGate {...selected} />);
    const code = await screen.findByLabelText("一次性配对码");
    expect(screen.queryByRole("heading", { name: "选择要查看的门店" })).toBeNull();
    expect(screen.getByRole("button", { name: "切换门店" })).toHaveTextContent("一店");
    expect(screen.getByRole("button", { name: "取消" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    fireEvent.change(code, { target: { value: "demo" } });
    fireEvent.click(screen.getByRole("button", { name: "配对并查看" }));
    expect(await screen.findByRole("region", { name: "视频墙" })).toBeVisible();
    expect(fetchMonitor).toHaveBeenNthCalledWith(2, "/api/monitor/pair", expect.objectContaining({
      method: "POST", body: JSON.stringify({ shop: "s1", code: "demo" }),
    }));
    expect(fetchMonitor).toHaveBeenNthCalledWith(3, "/api/monitor/channels?shop=s1", expect.anything());
    expect(replace).not.toHaveBeenCalled();
  });

it("单店没有无效下拉，直接进入详情后取消配对返回栏目",
  /** 未获准查看的用户仍可离开配对区。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(new Response(null, { status: 401 }));
    render(<MonitorGate {...selected} shops={[stores[0]]} />);
    expect(await screen.findByLabelText("一次性配对码")).toBeVisible();
    expect(screen.queryByRole("button", { name: "切换门店" })).toBeNull();
    expect(screen.getByText("一店")).toBeVisible();
    click("取消");
    expect(replace).toHaveBeenCalledWith("/merchant/monitor");
  });

it("重选同店、收起菜单及取消注销均保留原预览",
  /** 只有最后一次明确确认才有权影响配对。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized());
    render(<MonitorGate {...selected} />);
    const wall = await screen.findByRole("region", { name: "视频墙" });
    click("切换门店");
    expect(screen.getByRole("button", { name: "一店" })).toHaveAttribute("aria-current", "true");
    click("一店");
    click("切换门店");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "选择门店" })).toBeNull();
    click("切换门店");
    fireEvent.pointerDown(wall);
    expect(screen.queryByRole("group", { name: "选择门店" })).toBeNull();
    click("更多操作");
    expect(screen.getByRole("button", { name: "关闭全部预览" })).toBeDisabled();
    click("结束本浏览器监控授权");
    click("取消");
    expect(screen.getByRole("region", { name: "视频墙" })).toBe(wall);
    expect(fetchMonitor).toHaveBeenCalledOnce();
    expect(replace).not.toHaveBeenCalled();
  });

it("切店直接到目标详情，取消配对后回原店重新校验，不注销原店",
  /** 模拟 App Router 在同一路径更换店铺筛选参数。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(authorized());
    const view = render(<MonitorGate {...selected} />);
    const original = await screen.findByRole("region", { name: "视频墙" });
    click("切换门店");
    click("二店");
    expect(replace).toHaveBeenCalledWith("/merchant/monitor?shop=s2", { scroll: false });
    expect(original).not.toBeInTheDocument();
    view.rerender(<MonitorGate {...second} />);
    expect(await screen.findByLabelText("一次性配对码")).toBeVisible();
    expect(screen.getByText(/对「一店」的监控授权将结束/)).toBeVisible();
    click("取消");
    expect(replace).toHaveBeenLastCalledWith("/merchant/monitor?shop=s1", { scroll: false });
    view.rerender(<MonitorGate {...selected} />);
    expect(await screen.findByRole("region", { name: "视频墙" })).toBeVisible();
    expect(fetchMonitor.mock.calls.map(/** 复核前后两次请求均未触发注销。 */ ([url]): string => String(url)))
      .toEqual(["/api/monitor/channels?shop=s1", "/api/monitor/channels?shop=s2", "/api/monitor/channels?shop=s1"]);
  });

it("连续切店不显示迟到的旧店目录，也不将目的店当作自己的取消来源",
  /** 二店的鉴权晚于返回一店的操作，重新查看一店时原授权已经失效。 */
  async (): Promise<void> => {
    const late = Promise.withResolvers<Response>();
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const view = render(<MonitorGate {...selected} />);
    await screen.findByRole("region", { name: "视频墙" });
    click("切换门店");
    click("二店");
    view.rerender(<MonitorGate {...second} />);
    await waitFor(/** 确认二店的鉴权已经发出。 */ (): void => {
      expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/channels?shop=s2", expect.anything());
    });
    click("切换门店");
    click("一店");
    view.rerender(<MonitorGate {...selected} />);
    expect(await screen.findByLabelText("一次性配对码")).toBeVisible();
    await act(/** 模拟取消后请求仍返回目录。 */ async (): Promise<void> => {
      late.resolve(authorized());
    });
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    click("取消");
    expect(replace).toHaveBeenLastCalledWith("/merchant/monitor");
  });

it("注销先清屏并等待完成，不接受迟到的目录响应，成功后仅返回一次选店页",
  /** 在刷新和退出交错时，不允许恢复旧画面或闪回配对表单。 */
  async (): Promise<void> => {
    const refresh = Promise.withResolvers<Response>();
    const pending = Promise.withResolvers<Response>();
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockReturnValueOnce(refresh.promise).mockReturnValueOnce(pending.promise);
    const view = render(<MonitorGate {...selected} />);
    fireEvent.click(await screen.findByRole("button", { name: "刷新设备列表" }));
    await logout();
    expect(fetchMonitor).toHaveBeenNthCalledWith(3, "/api/monitor/logout", expect.objectContaining({
      method: "POST", body: JSON.stringify({ shop: "s1" }),
    }));
    await act(/** 模拟已取消的请求仍返回原目录。 */ async (): Promise<void> => {
      refresh.resolve(authorized());
    });
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    expect(screen.queryByLabelText("一次性配对码")).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    pending.resolve(new Response(null, { status: 204 }));
    await waitFor(/** 成功后才允许换页。 */ (): void => {
      expect(replace).toHaveBeenCalledWith("/merchant/monitor");
    });
    expect(replace).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("一次性配对码")).toBeNull();
    view.rerender(<MonitorSelection shops={stores} />);
    expect(await screen.findByText("已结束本浏览器监控授权。")).toBeVisible();
  });

it("注销期间从公共导航离开，仍提交注销且完成后不改变新页面",
  /** 卸载仅取消过期页面的跳转权，已发出的注销不应随其取消。 */
  async (): Promise<void> => {
    const pending = Promise.withResolvers<Response>();
    fetchMonitor.mockResolvedValueOnce(authorized()).mockReturnValueOnce(pending.promise);
    const view = render(<MonitorGate {...selected} />);
    await logout();
    view.unmount();
    const request = fetchMonitor.mock.calls[1][1];
    expect(request?.keepalive).toBe(true);
    expect(request?.signal?.aborted).toBe(false);
    await act(/** 服务端在原页面卸载后返回。 */ async (): Promise<void> => {
      pending.resolve(new Response(null, { status: 204 }));
    });
    expect(replace).not.toHaveBeenCalled();
  });

it("旧标签页的注销响应到达之后才发送新店配对，避免迟到的清除指令覆盖新授权",
  /** jsdom 未提供 Web Locks，使用 Node 同一进程内的锁管理器模拟两个同源页面。 */
  async (): Promise<void> => {
    vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: locks } }));
    const late = Promise.withResolvers<Response>();
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(authorized());
    const original = render(<MonitorGate {...selected} />);
    await logout();
    await waitFor(/** 注销请求已经发出，暂缓交付响应。 */ (): void => {
      expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/logout", expect.anything());
    });
    original.unmount();
    try {
      render(<MonitorGate {...second} />);
      fireEvent.change(await screen.findByLabelText("一次性配对码"), { target: { value: "demo" } });
      click("配对并查看");
      await waitFor(/** 此时新店仍然排队，不能提前写入凭据。 */ async (): Promise<void> => {
        expect((await locks.query()).pending).toHaveLength(1);
      });
      expect(fetchMonitor).toHaveBeenCalledTimes(3);
    } finally {
      late.resolve(new Response(null, { status: 204 }));
    }
    expect(await screen.findByRole("region", { name: "视频墙" })).toBeVisible();
    expect(fetchMonitor).toHaveBeenNthCalledWith(4, "/api/monitor/pair", expect.objectContaining({
      body: JSON.stringify({ shop: "s2", code: "demo" }),
    }));
    expect(replace).not.toHaveBeenCalled();
  });

it("退出失败后重试注销，不重新请求目录或展示配对表单",
  /** 同时覆盖接口拒绝和网络超时，重试成功才回到选店页。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    render(<MonitorGate {...selected} />);
    await logout();
    for (let attempt = 0; attempt < 2; attempt++) {
      const retry = await screen.findByRole("button", { name: "重试退出" });
      expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
      expect(screen.queryByLabelText("一次性配对码")).toBeNull();
      expect(replace).not.toHaveBeenCalled();
      fireEvent.click(retry);
      expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/logout", expect.anything());
    }
    await waitFor(/** 两次失败后的首次成功只触发一次跳转。 */ (): void => {
      expect(replace).toHaveBeenCalledOnce();
    });
  });

it("其他标签已更换授权时仅复核本店，不重试注销新店",
  /** 注销接口的冲突结果与网络失败分开处理。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    render(<MonitorGate {...selected} />);
    await logout();
    expect(await screen.findByText(/已切换到其他门店/)).toBeVisible();
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试退出" })).toBeNull();
    expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/channels?shop=s1", expect.anything());
    expect(replace).not.toHaveBeenCalled();
  });

it("现场维护使用独立接口，结束后留在安装配对入口",
  /** 不展示商家选店或经营导航。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized()).mockResolvedValueOnce(new Response(null, { status: 204 }));
    render(<MonitorGate install enabled shopId="s1" shopName="一店" />);
    fireEvent.click(await screen.findByRole("button", { name: "结束配对" }));
    expect(await screen.findByLabelText("一次性配对码")).toBeVisible();
    expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/install-logout", expect.anything());
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("选择要查看的门店")).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

it("浏览器返回时仅复核一次，复核成功保留视频墙，明确撤权后不再尝试取票",
  /** 模拟进出页面缓存，确认重复通知不会创建第二个请求。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized()).mockResolvedValueOnce(authorized())
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    render(<MonitorGate {...selected} />);
    const wall = await screen.findByRole("region", { name: "视频墙" });
    await act(/** 恢复时浏览器可能同时发出可见和页面显示事件。 */ async (): Promise<void> => {
      window.dispatchEvent(new Event("pagehide"));
      window.dispatchEvent(new Event("pageshow"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchMonitor).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("region", { name: "视频墙" })).toBe(wall);
    fireEvent(document, new Event("freeze"));
    fireEvent(document, new Event("resume"));
    expect(await screen.findByLabelText("一次性配对码")).toBeVisible();
    expect(fetchMonitor).toHaveBeenCalledTimes(3);
    expect(wall).not.toBeInTheDocument();
  },
);

it("工作台账号自动确认门店会话，预览中只保留清空画面的低频操作",
  /** 工作台终端独立于安装任务和旧式监控凭据。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized());
    render(<MonitorGate {...selected} sessionId="terminal-one" />);
    await screen.findByRole("region", { name: "视频墙" });
    expect(fetchMonitor).toHaveBeenCalledWith("/api/monitor/channels?shop=s1", expect.objectContaining({
      headers: { "X-Preview-Session": "terminal-one" },
    }));
    click("更多操作");
    expect(screen.getByRole("button", { name: "关闭全部预览" })).toBeVisible();
    expect(screen.queryByText(/结束本浏览器监控授权/)).toBeNull();
    expect(screen.queryByLabelText("一次性配对码")).toBeNull();
  });

it("工作台目录提供正式标定入口", /** 进入标定时由独立接口复核当前门店任务。 */ async (): Promise<void> => {
  const directory = {
    channels: [{ id: "door", label: "门口", group: "", version: "p1.2.0123456789abcdef", online: false, heatmap: false }],
    canOverlay: true, canAnalyze: false, canManage: false, expiresAt: Date.now() + 60_000,
  };
  fetchMonitor.mockResolvedValueOnce(Response.json(directory)).mockResolvedValueOnce(Response.json({ data: [] }));
  render(<MonitorGate {...selected} sessionId="terminal-one" />);
  expect(await screen.findByRole("button", { name: "标线" })).toBeVisible();
  click("更多操作");
  expect(fetchMonitor).toHaveBeenLastCalledWith("/api/monitor/calibration", expect.objectContaining({ method: "POST" }));
});

it("授权不足与终端失效分别处理，切换账号后旧画面和旧请求均不能继续",
  /** 明确拒绝不提示领取配对码，账号失效回到登录入口。 */
  async (): Promise<void> => {
    fetchMonitor.mockResolvedValueOnce(authorized())
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    const view = render(<MonitorGate {...selected} sessionId="terminal-one" />);
    await screen.findByRole("region", { name: "视频墙" });
    view.rerender(<MonitorGate {...selected} sessionId="terminal-two" />);
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    expect(await screen.findByText(/暂无该门店的监控权限/)).toBeVisible();
    expect(screen.queryByLabelText("一次性配对码")).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    view.rerender(<MonitorGate {...selected} sessionId="terminal-three" />);
    await waitFor(/** 账号过期保留原门店作为登录后的返回路径。 */ (): void => {
      expect(replace).toHaveBeenCalledWith("/login?next=" + encodeURIComponent("/merchant/monitor?shop=s1"));
    });
    expect(screen.queryByLabelText("一次性配对码")).toBeNull();
  });

it("工作台内嵌标定停掉所有预览，返回先重验目录再恢复焦点、热力、设备树与空窗",
  /** 只模拟空帧响应，实际工作台、菜单与任务组件共同执行返回和订阅恢复。 */
  async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    vi.stubGlobal("ResizeObserver", class {
      /** 测试无需观测真实屏幕。 */
      observe(): void {}
      /** 未注册实际订阅。 */
      disconnect(): void {}
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const version = "p1.1.0123456789abcdef";
    const channels = ["north", "south"].map(/** 固定两路，便于验证关闭位置和焦点。 */ (id) => ({
      id, group: "", label: id === "north" ? "北门" : "南门", heatmap: true, online: true, version,
    }));
    const directory = { channels, canManage: false, expiresAt: Date.now() + 60000 };
    const task = { task: "north_task", label: "北门", shopName: "一店", channel: "north",
      maintenance: false, canEdit: true, canPublish: false, expiresAt: Date.now() + 60000 };
    let checks = 0;
    const subscriptions: AbortSignal[] = [];
    const renew = Promise.withResolvers<Response>();
    const frames: { channel: string; signal?: AbortSignal | null }[] = [];
    fetchMonitor.mockImplementation(/** 明确阻塞返回时的目录校验，确认无抢跑的媒体请求。 */ async (input, init) => {
      const url = new URL(String(input), "https://localhost/");
      if (url.pathname.endsWith("/channels")) return checks++ ? renew.promise : Response.json(directory);
      if (url.pathname.endsWith("/frame")) {
        frames.push({ channel: url.searchParams.get("channel") ?? "", signal: init?.signal });
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith("/calibration")) {
        const marker = new Headers(init?.headers).get("X-Preview-Session");
        if (marker !== "user") return new Response(null, { status: 401 });
        const command = JSON.parse(String(init?.body));
        if (command.op === "list") return Response.json({ data: [task] });
        if (command.op === "status") return Response.json({ data: { ...task, draft: null, job: null } });
        if (command.op === "frame") return Response.json({ data: {
          base: "base", frameRef: "test", version, revision: 1, width: 848, height: 480,
          jpeg: "AA==", geometry: { zones: [], exclude: [], heat_exclude: [], position_regions: [] }, rollback: null,
        } });
        if (command.op === "watch" && command.source.frameRef === "test" && init?.signal) {
          const signal = init.signal;
          subscriptions.push(signal);
          return new Response(new ReadableStream<Uint8Array>({
            /** 只发送初始有效性，后续保持静默，返回监控时由任务会话注销。 */
            start(controller): void {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: { valid: true } }) + "\n"));
              signal.addEventListener("abort", /** 离开编辑器后释放订阅。 */ (): void => controller.close(), { once: true });
            },
          }));
        }
        return new Response(null, { status: 400 });
      }
      return new Response(null, { status: 404 });
    });
    render(<MonitorGate {...selected} sessionId="user" />);
    await screen.findByRole("region", { name: "视频墙" });
    click("选择窗口 南门");
    click("更多操作");
    click("关闭当前预览（南门）");
    click("热力图");
    click("经过");
    click("收起设备列表");
    click("放大 北门");
    click("更多操作");
    fireEvent.click(await screen.findByRole("button", { name: "打开标定任务" }));
    expect(await screen.findByRole("heading", { name: "门店监控 / 客流标定" })).toBeVisible();
    expect(await screen.findByRole("application", { name: "标定画布" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "视频墙" })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every(/** 进入编辑不保留任何播放器订阅。 */ (entry) => entry.signal?.aborted)).toBe(true);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0].aborted).toBe(false);
    const before = frames.length;
    click("返回监控");
    expect(await screen.findByText("正在核实监控权限…")).toBeVisible();
    expect(frames).toHaveLength(before);
    expect(subscriptions[0].aborted).toBe(true);
    renew.resolve(Response.json(directory));
    expect(await screen.findByRole("button", { name: "还原 北门" })).toBeVisible();
    expect(screen.getByRole("button", { name: "经过" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "展开设备列表" })).toBeVisible();
    click("还原 北门");
    expect(screen.getByRole("button", { name: "空窗 2" })).toBeVisible();
    expect(frames.at(-1)?.channel).toBe("north");
    expect(frames.length).toBeGreaterThan(before);
    expect(replace).not.toHaveBeenCalled();
  });
