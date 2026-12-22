/** 客流共享页签的浏览器显示许可和读数覆盖。授权与数据库行为另由真实双端测试验收。 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { noticeVersion, type Directory, type Observation, type Relation, type ServiceStatus } from "@/domain/federation";
import { ServiceProvider } from "./navigation-sync";
import { Federation } from "./workspace";

const end = Date.UTC(2026, 11, 18, 16, 0);
const serverTime = end + 1000;
const ready: ServiceStatus = {
  enabled: true, revision: 1, acceptedVersion: noticeVersion, acceptedAt: end, node: "HEAD", problem: null,
};
const shared: Relation = {
  id: "resource", direction: "in", epoch: 1, state: "active", connected: true,
  label: "同名店 · 南门", peer: "ABCD", until: serverTime + 60000, problem: null,
};

/** 已核准的读数，只在当前显示许可内可展示。 */
function reading(validMs: number, entries: number): Observation {
  return { leaseUntil: serverTime + 1300, summary: {
    state: validMs === 300000 ? "complete" : "partial", start: end - 300000, end, asOf: serverTime,
    revision: 2, plannedMs: 300000, validMs, entries,
  } };
}

/** 用浏览器边界上的不同投影控制计时，不复现后端授权和网络算法。 */
function setResponses(relation: Relation | null, data: Observation, sources: Directory["sources"] = []): void {
  const directory: Directory = { node: "HEAD", sources, pending: null, relations: relation ? [relation] : [] };
  vi.stubGlobal("fetch", /** 为页面提供当前展示投影。 */ async (_input: RequestInfo, init: RequestInit): Promise<Response> => {
    const { op } = JSON.parse(String(init.body));
    return Response.json({ data: op === "status" ? ready : op === "list" ? directory : data, serverTime, expiresAt: shared.until });
  });
}

/** 等待 React 清理旧读数和异步回包。 */
async function step(ms: number): Promise<void> {
  await act(/** 手动推动页面时钟。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); });
}

afterEach(/** 恢复真实浏览器时间与接口。 */ (): void => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("显示 299.8 秒实际覆盖，在途复核不能自行延长授权许可",
  /** 目录复核即使正常也不能代替新摘要。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses(shared, reading(299800, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("18")).toBeVisible();
    expect(screen.queryByRole("button", { name: "接收邀请" })).toBeNull();
    expect(screen.getByText("数据不完整")).toBeVisible();
    expect(screen.getByText(/299\.8 \/ 300 秒/)).toBeVisible();
    expect(screen.getByText(/2026\/12\/18 23:55 至 2026\/12\/19 00:00/)).toBeVisible();
    await step(1600);
    expect(screen.queryByText("18")).toBeNull();
  },
);

it("隐藏后先清屏，恢复可见时重新核实，暂停后不再展示门店详情",
  /** 模拟终端切至后台和来源端暂停，覆盖完整零值。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const result = reading(300000, 0);
    setResponses(shared, result);
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("0")).toBeVisible();
    hidden.mockReturnValue(true);
    act(/** 后台不再请求互联业务。 */ (): void => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.queryByText("0")).toBeNull();
    setResponses({ ...shared, epoch: 2, state: "paused" }, result);
    hidden.mockReturnValue(false);
    act(/** 回到页面依赖新的授权目录。 */ (): void => { document.dispatchEvent(new Event("visibilitychange")); });
    await step(1);
    expect(screen.getByText("已暂停")).toBeVisible();
    expect(screen.queryByText("同名店 · 南门")).toBeNull();
    expect(screen.queryByText("0")).toBeNull();
  },
);

it("无法调用相机时提示导入原图或粘贴邀请，格式校验不自动提交",
  /** 模拟通过普通局域网地址访问，并从原生文件选择器回到接收页。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    vi.stubGlobal("isSecureContext", false);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const prototype = HTMLDialogElement.prototype;
    const { showModal, close } = prototype;
    prototype.showModal ??= /** jsdom 模拟打开原生窗口。 */ function (): void { this.open = true; };
    prototype.close ??= /** jsdom 模拟关闭原生窗口。 */ function (): void { this.open = false; };
    setResponses(null, reading(300000, 0));
    const page = render(<Federation />, { wrapper: ServiceProvider });
    try {
      await step(1);
      expect(screen.queryByRole("button", { name: "共享本店客流" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "接收邀请" }));
      expect(screen.queryByRole("button", { name: "相机扫码" })).toBeNull();
      expect(screen.getByText(/当前可粘贴邀请或导入原图/)).toBeVisible();
      const upload = screen.getByLabelText("导入 PNG 原图");
      expect(upload).toHaveAttribute("accept", "image/png");
      fireEvent.change(screen.getByLabelText("邀请链接"), { target: { value: "plaza://pair/v1#abc.def.ghi" } });
      hidden.mockReturnValue(true);
      fireEvent(document, new Event("visibilitychange"));
      hidden.mockReturnValue(false);
      fireEvent(document, new Event("visibilitychange"));
      await step(1);
      expect(screen.getByLabelText("导入 PNG 原图")).toBe(upload);
      const input = screen.getByLabelText("邀请链接");
      expect(input).toHaveValue("");
      const submit = screen.getByRole("button", { name: "提交配对申请" });
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      fireEvent.change(input, { target: { value: "https://example.invalid/" } });
      expect(submit).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("邀请格式不正确");
      fireEvent.change(input, { target: { value: "plaza://pair/v1#abc.def.ghi" } });
      expect(submit).toBeEnabled();
      // 重新导入失败后不可误交之前粘贴的邀请，也不可将无效图片发送至服务端。
      fireEvent.change(upload, { target: { files: [new File(["bad"], "bad.png", { type: "image/png" })] } });
      await step(1);
      expect(screen.getByRole("alert")).toHaveTextContent("PNG 原图");
      expect(input).toHaveValue("");
      expect(submit).toBeDisabled();
      expect(request).not.toHaveBeenCalled();
      // 明确拒绝后可以更正邀请，网络中断时重试同一个申请。
      request.mockResolvedValueOnce(Response.json({ error: "邀请无效" }, { status: 400 }))
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValueOnce(Response.json({ error: "邀请无效" }, { status: 400 }));
      fireEvent.change(input, { target: { value: "plaza://pair/v1#abc.def.ghi" } });
      fireEvent.click(submit);
      await step(1);
      expect(screen.getByText("邀请无效")).toBeVisible();
      fireEvent.change(input, { target: { value: "plaza://pair/v1#xyz.def.ghi" } });
      fireEvent.click(submit);
      await step(1);
      fireEvent.click(submit);
      await step(1);
      const keys = request.mock.calls.map(/** 断言时仅提取请求编号。 */ ([, options]): string => JSON.parse(options.body).key);
      expect(keys).toHaveLength(3);
      expect(keys[0]).not.toBe(keys[1]);
      expect(keys[1]).toBe(keys[2]);
    } finally {
      page.unmount();
      if (!showModal) Reflect.deleteProperty(prototype, "showModal");
      if (!close) Reflect.deleteProperty(prototype, "close");
    }
  },
);

it("来源失联时先清除门店详情与读数，恢复时以新读数为准",
  /** 在 1.3 秒的读数许可失效前，第一轮目录复核就已获知断线。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses(shared, reading(300000, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("18")).toBeVisible();
    setResponses({ ...shared, connected: false }, reading(300000, 18));
    await step(1000);
    expect(screen.getByText(/未连接/)).toBeVisible();
    expect(screen.getByRole("button", { name: "立即重试" })).toBeEnabled();
    expect(screen.queryByText(shared.label)).toBeNull();
    expect(screen.queryByText("18")).toBeNull();
    setResponses(shared, reading(300000, 21));
    await step(1000);
    expect(screen.getByText("21")).toBeVisible();
    expect(screen.queryByText("18")).toBeNull();
  },
);

it("目录请求断网时整张授权卡退出，不把网络异常当作零客流",
  /** 浏览器到本机节点不可达时，旧的配对信息也不继续显示。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses(shared, reading(300000, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("18")).toBeVisible();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    await step(1000);
    expect(screen.getByRole("alert")).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.queryByText("18")).toBeNull();
    expect(screen.queryByText("0")).toBeNull();
  },
);

it("其他标签退出账号后立即清屏，旧会话的迟到目录不能恢复展示",
  /** 模拟会话变更通知恰好早于上一轮目录返回。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const channels = new Map<string, EventTarget>();
    vi.stubGlobal("BroadcastChannel", class extends EventTarget {
      /** 区分账号与服务变更通知。 */
      constructor(readonly name: string) { super(); channels.set(name, this); }
      /** 模拟页面离开后关闭通道。 */
      close(): void { channels.delete(this.name); }
    });
    setResponses(shared, reading(300000, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("18")).toBeVisible();
    const previous = Promise.withResolvers<Response>();
    const request = vi.fn().mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(Response.json({ error: "需重新登录" }, { status: 403 }));
    vi.stubGlobal("fetch", request);
    await step(1000);
    expect(request).toHaveBeenCalledTimes(1);
    act(/** 使用账号模块注销时发送的同源事件。 */ (): void => {
      channels.get("plaza-account")?.dispatchEvent(new MessageEvent("message", { data: "changed" }));
    });
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.queryByText("18")).toBeNull();
    expect(screen.getByText("读取中…")).toBeVisible();
    await step(1);
    expect(screen.getByRole("alert")).toHaveTextContent("需重新登录");
    const data: Directory = { node: "HEAD", sources: [], pending: null, relations: [shared] };
    previous.resolve(Response.json({ data, serverTime, expiresAt: shared.until }));
    await step(1);
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("需重新登录");
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("对端凭据失效后可以移除旧配对，不提供恢复和重试操作",
  /** 身份变更与门店来源变更应给出不同的处理指引。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses({ ...shared, state: "suspended", connected: false, problem: "peer_invalid" }, reading(300000, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("配对失效")).toBeVisible();
    expect(screen.getByRole("button", { name: "解除配对" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "恢复接收" })).toBeNull();
    expect(screen.queryByRole("button", { name: "立即重试" })).toBeNull();
    expect(screen.queryByText("18")).toBeNull();
  },
);

it("开关状态未确认或停用时只保留设置，不触发业务请求",
  /** 模拟本机尚未启用，拒绝仅凭门店行意图发出共享。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      data: { ...ready, enabled: false, acceptedVersion: null, acceptedAt: null }, serverTime, expiresAt: shared.until,
    }));
    vi.stubGlobal("fetch", request);
    render(<Federation intent={{ direction: "out", shopId: "shop" }} />, { wrapper: ServiceProvider });
    expect(screen.getByText("读取中…")).toBeVisible();
    await step(5000);
    expect(screen.getByRole("button", { name: "启用本机互联" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "接收邀请" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]?.body).toBe(JSON.stringify({ op: "status" }));
  },
);

it("有可共享入口时可在一个空状态中发起共享或接收邀请",
  /** 展开设置只显示本机操作，不影响当前目录。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses(null, reading(300000, 0), [{ id: "door", shopId: "shop", label: "示例门店 · 正门" }]);
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByRole("button", { name: "共享本店客流" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "接收邀请" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "关闭本机互联" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "本机互联设置" }));
    expect(screen.getByRole("button", { name: "关闭本机互联" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "共享本店客流" })).toBeEnabled();
  },
);

it("其他终端关闭后原页面收回目录并保留重新启用入口",
  /** 目录返回停用时不等下一次定时状态检查。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    setResponses(shared, reading(300000, 18));
    render(<Federation />, { wrapper: ServiceProvider });
    await step(1);
    expect(screen.getByText("18")).toBeVisible();
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: "已停用" }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({
        data: { ...ready, enabled: false, revision: 2 }, serverTime, expiresAt: shared.until,
      }));
    vi.stubGlobal("fetch", request);
    await step(1000);
    expect(screen.getByRole("button", { name: "启用本机互联" })).toBeEnabled();
    expect(screen.queryByRole("article")).toBeNull();
    expect(screen.queryByText("18")).toBeNull();
    await step(6000);
    expect(request).toHaveBeenCalledTimes(2);
  },
);
