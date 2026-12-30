/** 断线后重新打开资料面板，用原请求核对笔记的真实保存结果。 */
import {afterEach,expect,it,vi} from "vitest";
import {act,fireEvent,render,screen,waitFor} from "@testing-library/react";
import {FileSpace} from "./file-space";
import type { SpaceRequest } from "./space-context";

afterEach(()=>{vi.unstubAllGlobals();sessionStorage.clear();});

it.each([
  { mode: "browse", sessionId: undefined, expected: { draftId: "d", retain: "1" } },
  { mode: "browse", sessionId: "s", expected: { sessionId: "s" } },
  { mode: "pick", sessionId: "s", expected: { sessionId: "s", draftId: "d" } },
] as const)("资料空间 $mode 在会话 $sessionId 的保存意图与浏览权限独立",
  /** 选择器内切到门店目录不能把随后上传的临时文件保存到门店。 */
  async ({ mode, sessionId, expected }: {
    mode: SpaceRequest["mode"]; sessionId?: string; expected: Record<string, string | undefined>;
  }): Promise<void> => {
    const forms: FormData[] = [];
    const requests: string[] = [];
    vi.stubGlobal("fetch",
      /** 记录浏览请求和实际上传表单。 */
      async (input: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        if (options?.body instanceof FormData) {
          forms.push(options.body);
          return Response.json({ item: { id: "a", title: "预约.csv", version: 1 } });
        }
        requests.push(String(input));
        return Response.json({ items: [] });
      },
    );
    render(<FileSpace endpoint="/shop" request={{ mode, draftId: "d", sessionId }} onClose={vi.fn()}/>);
    await screen.findByText("暂无资料");
    expect(requests[0]).toContain("draftId=d");
    if (sessionId) expect(requests[0]).toContain("sessionId=s");
    if (mode === "pick") {
      fireEvent.click(screen.getByRole("button", { name: "筛选资料空间来源" }));
      fireEvent.click(screen.getByRole("button", { name: "当前门店" }));
    }
    fireEvent.change(screen.getByLabelText("选择上传的资料文件"), { target: { files: [new File(["a"], "预约.csv")] } });
    await screen.findByText(mode === "pick" ? "已暂存 1 份资料" : "已保存 1 份资料");
    expect(forms).toHaveLength(1);
    expect(Object.fromEntries(forms[0])).toEqual({ file: expect.any(File), requestId: expect.any(String), scope: "session", ...expected });
  },
);

it("会话上传等待时禁止切换目标，失败重试沿用原请求与原保存范围",
  /** 不允许私有上传的失败重试因浏览目录变化而成为共享上传。 */
  async (): Promise<void> => {
    const forms: FormData[] = [];
    let finish!: (value: Response) => void;
    vi.stubGlobal("fetch",
      /** 第一次上传在服务端确认前失败，第二次按原编号重试。 */
      async (_: RequestInfo | URL, options?: RequestInit): Promise<Response> => {
        if (!(options?.body instanceof FormData)) return Response.json({ items: [] });
        forms.push(options.body);
        if (forms.length === 1) return new Promise<Response>(
          /** 保持首次请求在途，模拟用户切换浏览范围。 */
          (resolve: (value: Response | PromiseLike<Response>) => void): void => { finish = resolve; },
        );
        return Response.json({ item: { id: "a", title: "a.csv" } });
      },
    );
    render(<FileSpace endpoint="/shop" request={{ mode: "browse", sessionId: "s", draftId: "d" }} onClose={vi.fn()}/>);
    await screen.findByText("暂无资料");
    fireEvent.change(screen.getByLabelText("选择上传的资料文件"), { target: { files: [new File(["a"], "a.csv")] } });
    expect(screen.getByRole("button", { name: "当前门店" })).toBeDisabled();
    finish(Response.json({ error: "上传未确认" }, { status: 503 }));
    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    await screen.findByText("已保存 1 份资料");
    expect(forms).toHaveLength(2);
    expect(forms[1].get("requestId")).toBe(forms[0].get("requestId"));
    expect(forms[1].get("scope")).toBe("session");
    expect(forms[1].get("sessionId")).toBe("s");
  },
);

it("经营笔记处理中防止重复提交，失败重开重放同一请求，确认发布后显示成功",async()=>{
  let finish!:(r:Response)=>void;
  const request=vi.fn<typeof fetch>().mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce(Response.json({note:null}))
    .mockResolvedValueOnce(Response.json({note:{id:"note",workspaceFileId:"asset"}}));
  vi.stubGlobal("fetch",request);
  const props={endpoint:"/api/shop/a/diagnosis",request:{mode:"note" as const,sessionId:"thread",turnId:"round",question:"预约改期后算履约"},onClose:vi.fn()};
  const page=render(<FileSpace {...props}/>);
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));
  expect(screen.getByRole("button",{name:"正在整理笔记…"})).toBeDisabled();
  finish(Response.json({error:"经营笔记服务暂时不可用。"},{status:503}));
  await screen.findByRole("alert");expect(screen.queryByText("已保存到本店经营笔记")).toBeNull();
  page.unmount();render(<FileSpace {...props}/>);
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));
  await waitFor(()=>expect(screen.getByRole("alert")).toHaveTextContent("未收到已保存的笔记版本"));
  fireEvent.click(screen.getByRole("button",{name:"保存到本店"}));await screen.findByText("已保存到本店经营笔记");
  const calls=request.mock.calls.map(([,opt])=>JSON.parse(String(opt?.body)));
  expect(calls[0]).toEqual(calls[1]);expect(calls[0]).toEqual(calls[2]);
});

it("已保存笔记按版本显示原话，失效或不完整的来源不能跳转",
  /** 记录失效不移除经营者原话，预览和更正都不得使用已退役的会话。 */
  async (): Promise<void> => {
    const item = { id: "asset", title: "预约口径", kind: "note", scope: "shop", mime: "text/markdown", size: 22,
      version: 2, updatedAt: "2026-09-14", sourceIds: [], sourceNoteId: "abc", url: "/file", downloadUrl: "/download" };
    const read = vi.fn<typeof fetch>().mockImplementation(
      /** 笔记最新来源已失效，仍有一条来自当前有效会话的原话。 */
      async (input: RequestInfo | URL): Promise<Response> => {
        const url = new URL(String(input), "http://example.org");
        if (!url.pathname.endsWith("/notes")) return Response.json({ items: [item] });
        return Response.json({ note: { id: "abc", body: "保留预约口径", revision: 2, sources: [
          { text: "较早的有效原话", sessionId: "earlier", turnId: "before", at: null },
          { text: "缺少原消息", sessionId: "incomplete", turnId: null, at: null },
          { text: "已退役会话的原话", sessionId: null, turnId: null, at: null },
        ] } });
      },
    );
    vi.stubGlobal("fetch", read);
    render(<FileSpace endpoint="/shop/diagnosis" request={{ mode: "browse" }} onClose={vi.fn()}/>);
    fireEvent.click(await screen.findByRole("button", { name: /预约口径/ }));
    await screen.findByText("保留预约口径");
    fireEvent.click(screen.getByText("查看来源原话（3）"));
    expect(screen.getByText("已退役会话的原话")).toBeVisible();
    expect(screen.getByRole("link", { name: "打开来源会话" }).getAttribute("href")).toContain("sessionId=earlier#b1-turn-before");
    expect(read.mock.calls[1][0]).toContain("notes?id=abc&revision=2");
    fireEvent.click(screen.getByRole("button", { name: "更正笔记" }));
    await screen.findByText(/当前版本 v2/);
    expect(screen.queryByRole("link", { name: "查看来源消息" })).toBeNull();
  },
);

it("共享报告保留本地预览和下载，回看私有依据始终指定原报告编号",
  /** 没有原会话时也要从当前门店的授权资料空间回看。 */
  async (): Promise<void> => {
    const item = { id: "saved", title: "旧周报.html", kind: "result", scope: "shop", mime: "text/html", size: 22,
      version: 3, updatedAt: "2026-09-14", sourceIds: ["private"], url: "/preview", downloadUrl: "/download" };
    const read = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ items: [item] }))
      .mockResolvedValueOnce(Response.json({ error: "没有权限查看这份资料。" }, { status: 403 }));
    vi.stubGlobal("fetch", read);
    render(<FileSpace endpoint="/shop/diagnosis" request={{ mode: "browse" }} onClose={vi.fn()}/>);
    fireEvent.click(await screen.findByRole("button", { name: /旧周报/ }));
    expect(screen.getByTitle(item.title)).toHaveAttribute("src", item.url);
    expect(screen.getByRole("link", { name: "下载" })).toHaveAttribute("href", item.downloadUrl);
    fireEvent.click(screen.getByRole("button", { name: "查看依据 1" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("没有权限查看这份资料。");
    expect(read.mock.calls[1][0]).toBe("/shop/diagnosis/workspace?id=private&via=saved");
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it("整理状态控制轮询，只有提示文案不启动任务，未提供开关时不显示自动整理",
  /** 状态和文案故意相反，验证读取依据来自服务端状态字段。 */
  async (): Promise<void> => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      vi.stubGlobal("fetch",
        /** 提供一次运行中、一次已完成的笔记状态。 */
        async (url: RequestInfo | URL): Promise<Response> => {
          if (!String(url).includes("/notes?")) return Response.json({ items: [] });
          return Response.json(++reads === 1 ?
            { captureStatus: "running", captureNotice: "稍后查看" } :
            { captureStatus: "idle", captureNotice: "目前没有正在整理的笔记" });
        },
      );
      render(<FileSpace endpoint="/shop/diagnosis" request={{ mode: "browse", sessionId: "s" }} onClose={vi.fn()}/>);
      await act(
        /** 进入笔记分类并等待首次读取完成。 */
        async (): Promise<void> => { fireEvent.click(screen.getByRole("button", { name: "经营笔记" })); },
      );
      expect(reads).toBe(1);
      await act(
        /** 运行中的整理触发一次续查。 */
        async (): Promise<void> => { await vi.advanceTimersByTimeAsync(5000); },
      );
      expect(screen.getByText("目前没有正在整理的笔记")).toBeVisible();
      expect(screen.queryByRole("checkbox")).toBeNull();
      await act(
        /** 已结束任务不再触发查询。 */
        async (): Promise<void> => { await vi.advanceTimersByTimeAsync(10000); },
      );
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  },
);

it("切换资料视图和检索条件不影响已选版本，确认前不更改消息",
  /** 使用独立检索响应模拟同名文件按版本选择及移除。 */
  async (): Promise<void> => {
    const choose = vi.fn(), close = vi.fn();
    const prior = { id: "prior", title: "收款.csv", mime: "text/csv", version: 1, kind: "upload", scope: "shop" };
    const recent = { ...prior, id: "recent", version: 2, scope: "session" };
    vi.stubGlobal("fetch",
      /** 输入检索词时仅返回会话所见的新版本。 */
      async (input: string): Promise<Response> =>
        Response.json({ items: input.includes("q=") ? [recent] : [prior, recent] }),
    );
    render(<FileSpace endpoint="/shop" request={{ mode: "pick", selected: [prior], onChoose: choose }} onClose={close}/>);
    const first = await screen.findByRole("button", { name: /收款.csv.*当前门店/ });
    expect(first).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "收款" } });
    fireEvent.click(await screen.findByRole("button", { name: /收款.csv.*本次会话/ }));
    expect(choose).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(await screen.findByRole("button", { name: /收款.csv.*当前门店/ }));
    fireEvent.click(screen.getByRole("button", { name: "添加到消息" }));
    expect(choose).toHaveBeenCalledWith([expect.objectContaining({ id: "recent", version: 2 })]);
    expect(close).toHaveBeenCalledOnce();
  },
);
