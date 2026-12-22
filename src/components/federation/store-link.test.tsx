/** 门店目录切换测试。开关、预检和一次性操作意图独立于本地门店的增删改查。 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { noticeVersion } from "@/domain/federation";
import { ServiceProvider } from "./navigation-sync";
import { useStoreLink } from "./store-link";

/** 模拟服务器已检查版本的开关投影。 */
function status(enabled: boolean): Response {
  return Response.json({
    data: { enabled, revision: 3, acceptedVersion: enabled ? noticeVersion : null, acceptedAt: enabled ? 42 : null,
      node: null, problem: null },
    serverTime: 100, expiresAt: 3000,
  });
}

afterEach(/** 不将书签或订阅带入其他测试。 */ (): void => {
  history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

it("演示和普通店员不读取互联，即使访问带标签的地址",
  /** 无权时行内操作和标签均不触发互联预检。 */
  (): void => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { result } = renderHook(/** 强制传入旧书签意图。 */ () => useStoreLink(false, true));
    act(/** 未授权入口不能打开业务面板。 */ (): void => {
      result.current.select(true);
      void result.current.share("shop_a");
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(result.current.panel).toBeNull();
    expect(result.current.overlay).toBeNull();
  },
);

it("另一标签停用后保留共享设置与筛选，销毁原有操作意图",
  /** 新标签通知不含身份和凭据，状态由原窗口独立向本机查询。 */
  async (): Promise<void> => {
    const events = new Map<string, EventTarget>();
    vi.stubGlobal("BroadcastChannel", class extends EventTarget {
      /** 每个名称对应一条本机订阅。 */
      constructor(readonly name: string) { super(); events.set(name, this); }
      /** 只模拟本次页面的订阅。 */
      close(): void { events.delete(this.name); }
    });
    const fetch = vi.fn().mockResolvedValueOnce(status(true))
      .mockResolvedValueOnce(Response.json({ data: { available: true }, serverTime: 100, expiresAt: 3000 }))
      .mockResolvedValueOnce(status(false));
    vi.stubGlobal("fetch", fetch);
    history.replaceState(null, "", "/merchant/stores?q=demo&status=draft&other=discard");
    const { result } = renderHook(/** 正式管理员目录。 */ () => useStoreLink(true, false), { wrapper: ServiceProvider });
    await waitFor(/** 等待异步回执。 */ (): void => { expect(result.current.enabled).toBe(true); });
    await act(/** 按当前门店进入分享表单。 */ (): Promise<void> => result.current.share("shop_a"));
    expect(location.search).toBe("?q=demo&status=draft&tab=federation");
    expect(result.current.panel?.props.intent).toEqual({ direction: "out", shopId: "shop_a" });
    act(/** 其他标签停用互联。 */ (): void => {
      events.get("plaza-federation")!.dispatchEvent(new MessageEvent("message"));
    });
    expect(result.current.panel).not.toBeNull();
    expect(result.current.panel?.props.intent).toBeNull();
    expect(result.current.overlay).toBeNull();
    expect(location.search).toBe("?q=demo&status=draft&tab=federation");
    expect(result.current.enabled).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
    act(/** 关闭后仍可回到原有清单。 */ (): void => result.current.select(false));
    expect(location.search).toBe("?q=demo&status=draft");
  },
);

it("只将已选择门店的来源提交给邀请窗口，门店索引不进入地址栏",
  /** 已启用时仅核对开关和可用性，不重复签署或自动发放邀请。 */
  async (): Promise<void> => {
    const fetch = vi.fn().mockResolvedValueOnce(status(true))
      .mockResolvedValueOnce(Response.json({ data: { available: true }, serverTime: 100, expiresAt: 3000 }));
    vi.stubGlobal("fetch", fetch);
    history.replaceState(null, "", "/merchant/stores");
    const { result } = renderHook(/** 共享方。 */ () => useStoreLink(true, false), { wrapper: ServiceProvider });
    await waitFor(/** 初始状态。 */ (): void => { expect(result.current.enabled).toBe(true); });
    await act(/** 从指定门店行点击共享。 */ (): Promise<void> => result.current.share("shop_a"));
    await waitFor(/** 预检完成。 */ (): void => { expect(result.current.active).toBe(true); });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ op: "readiness", shopId: "shop_a" });
    expect(result.current.panel?.props.intent).toEqual({ direction: "out", shopId: "shop_a" });
    expect(result.current.overlay).toBeNull();
    expect(location.search).toBe("?tab=federation");
    act(/** 用户返回清单。 */ (): void => result.current.select(false));
    act(/** 第二次打开不自动发邀请。 */ (): void => result.current.select(true));
    expect(result.current.panel?.props.intent).toBeNull();
  },
);
