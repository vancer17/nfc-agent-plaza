/** B2 交互回归：首次可用、即时复制、串行自动保存，以及任务切换与停止后的内容保护。 */
import { StrictMode, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { B2Task } from "@/domain/b2/schema";
import { TaskEditor } from "./task-editor";

/** 组件验收数据只存在于测试环境，不参与门店反馈或经营统计。 */
function fixture(overrides: Partial<B2Task> = {}): B2Task {
  return {
    id: "test-task", shopId: "test-shop", title: "等待时间反馈", mode: "feedback",
    review: { id: "test-review", shopId: "test-shop", shopName: "测试门店",
      sourceKind: "internal_feedback", sourceLabel: "内部反馈", text: "等了很久没有人解释。",
      score: 2, submitted: "2026-12-09T04:00:00.000Z", pointLabel: "前厅", itemName: null },
    facts: { verifiedFacts: "", authorizedActions: "", completedActions: "" },
    draft: "让您等待这么久，很抱歉。", draftVersion: 1, approvedVersion: null, approvedAt: null,
    copiedAt: null, manuallyRepliedAt: null, handlingStatus: "pending", handlingNote: "",
    analysis: null, questions: [], messages: [], revision: 1, run: null, runError: null,
    createdAt: "2026-12-09T04:00:00.000Z", updatedAt: "2026-12-09T04:00:00.000Z", ...overrides,
  };
}
function StatefulEditor({ initial, autoGenerate = false }: { initial: B2Task; autoGenerate?: boolean }) {
  const [task, setTask] = useState(initial);
  return <TaskEditor task={task} onTask={setTask} autoGenerate={autoGenerate} />;
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function clipboard() {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  return writeText;
}
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "clipboard");
});

describe("评价回复的直接生成与本地编辑", () => {
  it("未确认的草稿立即可复制，旧追问与合规自述不占用主界面", async () => {
    const initial = fixture({
      questions: ["请先确认是否允许道歉？"],
      messages: [{ id: "old-assistant", role: "assistant", kind: "message",
        content: "未添加任何未经核实的动作，因商家未提供授权。", createdAt: "2026-12-09T04:00:00.000Z" }],
    });
    const copied = clipboard(), requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { action: string };
      requests.push(body.action);
      return Response.json({ task: { ...initial, copiedAt: initial.updatedAt, revision: 2 } });
    }));
    render(<StatefulEditor initial={initial} />);
    expect(screen.queryByRole("button", { name: "确认当前版本" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存草稿" })).toBeNull();
    expect(screen.queryByText("请先确认是否允许道歉？")).toBeNull();
    expect(screen.queryByText(/未添加任何未经核实/)).toBeNull();
    expect(screen.queryByLabelText("允许采取的措施")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    await waitFor(() => expect(copied).toHaveBeenCalledWith(initial.draft));
    expect(await screen.findByText("已复制回复")).toBeInTheDocument();
    await waitFor(() => expect(requests).toEqual(["copied"]));
  });

  it("只显示当前轮次的有意义说明，旧助手合规自述仍隐藏", () => {
    const initial = fixture({
      replyNote: "这里保留一句道歉，是回应顾客现在的等待感受。",
      messages: [{ id: "legacy-note", role: "assistant", kind: "message",
        content: "未添加任何未经核实的动作，因商家未提供授权。", createdAt: "2026-12-09T04:00:00.000Z" }],
    });
    const onTask = vi.fn(), view = render(<TaskEditor task={initial} onTask={onTask} />);
    expect(screen.getByText(initial.replyNote!)).toBeInTheDocument();
    expect(screen.queryByText(/未添加任何未经核实/)).toBeNull();
    view.rerender(<TaskEditor task={{ ...initial, revision: 2, replyNote: "" }} onTask={onTask} />);
    expect(screen.queryByText(initial.replyNote!)).toBeNull();
    expect(screen.getByRole("button", { name: "仅复制回复" })).toBeEnabled();
  });

  it("复制当前编辑快照先于慢保存，保存失败仍保留正文与已复制反馈", async () => {
    const initial = fixture(), saving = deferred<Response>(), copied = clipboard();
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { action: string; draft?: string };
      calls.push(body.action);
      expect(copied).toHaveBeenCalledWith("这是刚刚手动写下的回复。");
      expect(body.draft).toBe("这是刚刚手动写下的回复。");
      return saving.promise;
    }));
    render(<StatefulEditor initial={initial} />);
    const editor = screen.getByRole("textbox", { name: "回复草稿" });
    fireEvent.change(editor, { target: { value: "这是刚刚手动写下的回复。" } });
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    expect(copied).toHaveBeenCalledWith("这是刚刚手动写下的回复。");
    expect(await screen.findByText("已复制回复")).toBeInTheDocument();
    expect(editor).toBeEnabled();
    await act(async () => { saving.resolve(Response.json({ error: "服务暂时不可用。" }, { status: 503 })); });
    expect(editor).toHaveValue("这是刚刚手动写下的回复。");
    expect(screen.getByText("已复制回复，保存记录暂未同步。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "仅复制回复" })).toBeEnabled();
    expect(calls).toEqual(["save_draft"]);
  });

  it("自动保存回执不能覆盖保存期间继续输入的文字，并按序保存最新内容", async () => {
    vi.useFakeTimers();
    let serverTask = fixture();
    const first = deferred<Response>(), values: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { action: string; draft: string; revision: number };
      expect(body.action).toBe("save_draft"); expect(body.revision).toBe(serverTask.revision);
      values.push(body.draft);
      if (values.length === 1) return first.promise;
      serverTask = { ...serverTask, draft: body.draft, draftVersion: serverTask.draftVersion + 1, revision: serverTask.revision + 1 };
      return Promise.resolve(Response.json({ task: serverTask }));
    }));
    render(<StatefulEditor initial={serverTask} />);
    const editor = screen.getByRole("textbox", { name: "回复草稿" });
    fireEvent.change(editor, { target: { value: "第一段手写内容。" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(values).toEqual(["第一段手写内容。"]);
    expect(editor).toBeEnabled();
    fireEvent.change(editor, { target: { value: "保存期间继续修改后的完整内容。" } });
    serverTask = { ...serverTask, draft: "第一段手写内容。", draftVersion: 2, revision: 2 };
    await act(async () => { first.resolve(Response.json({ task: serverTask })); });
    expect(editor).toHaveValue("保存期间继续修改后的完整内容。");
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(values).toEqual(["第一段手写内容。", "保存期间继续修改后的完整内容。"]);
    expect(editor).toHaveValue(serverTask.draft);
    expect(screen.getByText("已自动保存")).toBeInTheDocument();
  });

  it("外部新版到达后停止防抖和卸载补写，重新打开可找回原编辑起点",
    /** 先输入再收到外层新版，模拟轮询与切换任务竞争。 */
    async (): Promise<void> => {
      vi.useFakeTimers();
      const initial = fixture(), local = "本标签页尚未保存的回复。";
      const server = fixture({ revision: 2, draftVersion: 2, draft: "另一标签页保存的草稿。" });
      const transport = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", transport);
      const onTask = vi.fn(), view = render(<TaskEditor task={initial} onTask={onTask} />);
      fireEvent.change(screen.getByLabelText("回复草稿"), { target: { value: local } });
      view.rerender(<TaskEditor task={server} onTask={onTask} />);
      expect(screen.getByLabelText("你的编辑")).toHaveValue(local);
      expect(screen.getByLabelText("服务器新版")).toHaveTextContent(server.draft);
      expect(screen.getByRole("button", { name: "换个说法" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "登记已人工回复" })).toBeDisabled();
      await act(/** 等待旧的防抖窗口结束。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(1000); });
      view.unmount();
      render(<StatefulEditor initial={server} />);
      expect(screen.getByLabelText("你的编辑")).toHaveValue(local);
      fireEvent.click(screen.getByRole("button", { name: "使用服务器新版" }));
      expect(screen.getByLabelText("回复草稿")).toHaveValue(server.draft);
      await act(/** 核实关闭和选择新版都不会回写本地编辑。 */ async (): Promise<void> => { await vi.runAllTimersAsync(); });
      expect(transport).not.toHaveBeenCalled();
    });

  it("保存收到无任务的 409 只读取一次，排队的改写不得补写或继续生成",
    /** 保存仍未返回时请求改写，模拟旧写队列迟到。 */
    async (): Promise<void> => {
      vi.useFakeTimers();
      const local = "让你等了这么久，很抱歉。";
      const server = fixture({ revision: 2, draftVersion: 2, draft: "上菜让您久等了，很抱歉。" });
      const first = deferred<Response>(), requests: string[] = [];
      vi.stubGlobal("fetch", vi.fn<typeof fetch>(
        /** 第一次保存不附任务，读取才返回另一标签页的正文。 */
        async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          requests.push(init?.method ?? "GET");
          return init?.method === "PATCH" ? first.promise : Response.json({ task: server });
        }));
      render(<StatefulEditor initial={fixture()} />);
      fireEvent.change(screen.getByLabelText("回复草稿"), { target: { value: local } });
      await act(/** 触发首次自动保存。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(650); });
      fireEvent.click(screen.getByRole("button", { name: "简短一些" }));
      await act(/** 先完成冲突读取，再检查已排队的请求。 */ async (): Promise<void> => {
        first.resolve(Response.json({ error: "任务已有更新。" }, { status: 409 }));
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(screen.getByLabelText("你的编辑")).toHaveValue(local);
      expect(screen.getByLabelText("服务器新版")).toHaveTextContent(server.draft);
      expect(screen.queryByRole("button", { name: "重新保存" })).toBeNull();
      expect(requests).toEqual(["PATCH", "GET"]);
    });

  it("保存响应丢失后读取同文新版即可同步，下一次编辑基于已保存版本",
    /** 第一次 PATCH 已成功但连接中断，避免重复提交。 */
    async (): Promise<void> => {
      vi.useFakeTimers();
      const server = fixture({ revision: 2, draftVersion: 2, draft: "上菜让您久等了，很抱歉。" });
      const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError("连接中断"))
        .mockResolvedValueOnce(Response.json({ task: server }))
        .mockResolvedValueOnce(Response.json({ task: { ...server, revision: 3, draftVersion: 3, draft: "很抱歉。" } }));
      vi.stubGlobal("fetch", transport);
      render(<StatefulEditor initial={fixture()} />);
      fireEvent.change(screen.getByLabelText("回复草稿"), { target: { value: server.draft } });
      await act(/** 等待同文核对和下一轮可能的定时保存。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByText("已自动保存")).toBeVisible();
      expect(transport).toHaveBeenCalledTimes(2);
      expect(transport.mock.calls[1][1]?.method).toBeUndefined();
      fireEvent.change(screen.getByLabelText("回复草稿"), { target: { value: "很抱歉。" } });
      await act(/** 新输入重新开启正常防抖。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(650); });
      expect(JSON.parse(String(transport.mock.calls[2][1]?.body))).toEqual({ revision: 2, action: "save_draft", draft: "很抱歉。" });
    });

  it.each(["adopt", "skip", "replied"] as const)("有未同步编辑时收到 %s 决定，保留快照与本地稿且只可复制",
    /** 完成决定后的另一窗口不能被自动保存、移回或登记所改变。 */
    async (decision: "adopt" | "skip" | "replied"): Promise<void> => {
      vi.useFakeTimers();
      const base = fixture(), local = "未同步的道歉。", snapshot = "本次决定的正文。";
      const server = fixture({ revision: 3, ...(decision === "replied"
        ? { manuallyRepliedAt: base.updatedAt, repliedDraft: snapshot }
        : { decision: { kind: decision, draftVersion: 1, at: base.updatedAt, draft: snapshot } }) });
      const copied = clipboard();
      const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: "已处理", task: server }, { status: 409 }));
      vi.stubGlobal("fetch", transport);
      render(<StatefulEditor initial={base} />);
      fireEvent.change(screen.getByLabelText("回复草稿"), { target: { value: local } });
      await act(/** 冲突回执已包含可信快照，无需再读。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(650); });
      expect(screen.getByLabelText("服务器新版")).toHaveTextContent(snapshot);
      expect(screen.getByLabelText("你的编辑")).toHaveValue(local);
      expect(screen.queryByRole("button", { name: "保存我的编辑" })).toBeNull();
      await act(/** 复制只能进入本地剪贴板。 */ async (): Promise<void> => {
        fireEvent.click(screen.getByRole("button", { name: "复制我的编辑" }));
        await vi.runAllTimersAsync();
      });
      expect(copied).toHaveBeenCalledWith(local);
      expect(transport).toHaveBeenCalledTimes(1);
    });

  it("未受理的补充继续留在输入框，旧失败没有可猜测的重试目标",
    /** 商家两次输入相同原话，旧记录不能证明新提交已保存。 */
    async (): Promise<void> => {
      const message = "上一稿太长，简短些。";
      const initial = fixture({ runError: "旧版起草失败。", messages: [
        { role: "user", source: "merchant", kind: "message", id: "prior", content: message, createdAt: fixture().updatedAt },
      ] });
      const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: "暂时不能提交。" }, { status: 422 }))
        .mockResolvedValueOnce(Response.json({ task: initial }));
      vi.stubGlobal("fetch", transport);
      render(<StatefulEditor initial={initial} />);
      expect(screen.queryByRole("button", { name: "重试生成" })).toBeNull();
      expect(screen.getByRole("button", { name: "重新起草" })).toBeEnabled();
      const input = screen.getByLabelText("补充或修改要求");
      fireEvent.change(input, { target: { value: message } });
      fireEvent.click(screen.getByRole("button", { name: "发送修改要求" }));
      expect(await screen.findByText("暂时不能提交。")).toBeVisible();
      expect(input).toHaveValue(message);
      expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({ action: "revise", revision: 1, message });
    });

  it("新任务只自动起草一次，已有草稿和取消后的空任务不自动重新调用",
    /** 直接起草不再写入占位消息，恢复取消任务时也不能依据空历史重复生成。 */ async (): Promise<void> => {
    const initial = fixture({ draft: "", draftVersion: 0 });
    const generated = { ...initial, draft: "结账让你久等了，不好意思。", draftVersion: 1, revision: 3 };
    const fetchMock = vi.fn(/** 验证直接起草仅使用结构化动作。 */ async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ action: "draft", revision: 1 });
      return Response.json({ task: generated });
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<StrictMode><StatefulEditor initial={initial} autoGenerate /></StrictMode>);
    await waitFor(/** 确认初稿已回填。 */ (): void => { expect(screen.getByLabelText("回复草稿")).toHaveValue(generated.draft); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.unmount();
    render(<TaskEditor task={generated} onTask={vi.fn()} autoGenerate />).unmount();
    await act(/** 重新打开已经停止的无稿任务。 */ async (): Promise<void> => {
      render(<StatefulEditor initial={{ ...initial, revision: 3 }} autoGenerate />);
    });
    expect(screen.getByRole("button", { name: "起草回复" })).toBeEnabled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("快捷动作与展示文字无关，无助手说明的结果仍可撤销",
    /** 改动按钮文字，验证同一动作码仍提交且撤销走正常防抖。 */ async (): Promise<void> => {
    vi.useFakeTimers();
    let serverTask = fixture();
    const response = deferred<Response>(), sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(/** 挂起快捷改写，轮询返回运行凭证，撤销时记录保存内容。 */
      async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (init?.method === "POST") {
          sent.push(JSON.parse(String(init.body)));
          serverTask = { ...serverTask, revision: 2, run: { id: "run-1", startedAt: serverTask.updatedAt } };
          return response.promise;
        }
        if (init?.method === "PATCH") {
          sent.push(JSON.parse(String(init.body)));
          serverTask = { ...serverTask, draft: fixture().draft, revision: 4, draftVersion: 3 };
        }
        return Response.json({ task: serverTask });
      }));
    render(<StatefulEditor initial={serverTask} />);
    const unsent = screen.getByLabelText("补充或修改要求");
    fireEvent.change(unsent, { target: { value: "尚未发出的补充" } });
    const button = screen.getByRole("button", { name: "简短一些" });
    button.textContent = "精简正文";
    fireEvent.click(button);
    await act(/** 轮询不能再次发送商家请求。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(700); });
    expect(sent).toEqual([{ action: "revise", revision: 1, shortcut: "shorten" }]);
    serverTask = { ...serverTask, draft: "让你久等了，不好意思。", draftVersion: 2, revision: 3, run: null };
    await act(/** 成功回传完整正文。 */ async (): Promise<void> => { response.resolve(Response.json({ task: serverTask })); });
    expect(screen.getByLabelText("回复草稿")).toHaveValue(serverTask.draft);
    expect(unsent).toHaveValue("尚未发出的补充");
    fireEvent.click(screen.getByRole("button", { name: "撤销改写" }));
    expect(screen.getByLabelText("回复草稿")).toHaveValue(fixture().draft);
    await act(/** 撤销也需要持久化。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(650); });
    expect(sent[1]).toEqual({ action: "save_draft", revision: 3, draft: fixture().draft });
  });

  it.each(["poll", "post", "external"] as const)("改写前先保存手稿，撤销只认本次回执（%s）",
    /** 模拟轮询和请求乱序以及另一窗口先保存了更新的草稿。 */
    async (first: "poll" | "post" | "external"): Promise<void> => {
      vi.useFakeTimers();
      const hand = fixture({ revision: 2, draftVersion: 2, draft: "这次上菜慢了，是我们没安排好。" });
      const generated = fixture({ revision: 4, draftVersion: 3, draft: "上菜慢了，很抱歉。" });
      const external = fixture({ revision: 5, draftVersion: 4, draft: "另一标签页的新稿。" });
      const response = deferred<Response>(), sent: unknown[] = [];
      vi.stubGlobal("fetch", vi.fn<typeof fetch>(/** 轮询直接返回结果，并未观察到中间的运行凭证。 */
        async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          if (init?.body) sent.push(JSON.parse(String(init.body)));
          if (init?.method === "PATCH") return Response.json({ task: hand });
          if (init?.method === "POST") return response.promise;
          return Response.json({ task: first === "external" ? external : generated });
        }));
      render(<StatefulEditor initial={fixture()} />);
      const editor = screen.getByLabelText("回复草稿");
      fireEvent.change(editor, { target: { value: hand.draft } });
      fireEvent.click(screen.getByRole("button", { name: "简短一些" }));
      await act(/** 等待先保存再发起改写。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(0); });
      expect(sent).toEqual([
        { action: "save_draft", revision: 1, draft: hand.draft },
        { action: "revise", revision: 2, shortcut: "shorten" },
      ]);
      if (first !== "post") {
        await act(/** 不依靠运行中的临时状态绑定改写。 */ async (): Promise<void> => { await vi.advanceTimersByTimeAsync(700); });
        expect(editor).toHaveValue(first === "external" ? external.draft : generated.draft);
      }
      await act(/** 仅处理对应本次改写的成功回执。 */ async (): Promise<void> => { response.resolve(Response.json({ task: generated })); });
      if (first === "external") {
        expect(editor).toHaveValue(external.draft);
      } else {
        expect(editor).toHaveValue(generated.draft);
        fireEvent.click(screen.getByRole("button", { name: "撤销改写" }));
        expect(editor).toHaveValue(hand.draft);
      }
      expect(screen.queryByRole("button", { name: "撤销改写" })).toBeNull();
    });

  it("有原评地址才显示来源链接，查看不复制、不登记，无稿也提示核实",
    /** 原评的核实提醒与回复正文独立。 */ (): void => {
      const originalUrl = "https://www.dianping.com/review/123456";
      const initial = fixture({ draft: "", draftVersion: 0, review: {
        ...fixture().review, sourceKind: "platform_review", platform: "dianping", sourceLabel: "大众点评",
        originalUrl, text: "环境很好，但我被扣了两笔钱。", score: 5,
      } });
      const copied = clipboard(), fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);
      const { rerender } = render(<TaskEditor task={initial} onTask={vi.fn()} />);
      expect(screen.getByText(/核对订单/u)).toBeVisible();
      expect(screen.getByLabelText("回复草稿")).toHaveValue("");
      const link = screen.getByRole("link", { name: "查看原评价" });
      expect(link).toHaveAttribute("href", originalUrl);
      link.addEventListener("click", /** 测试仅阻止外部导航。 */ (event: MouseEvent): void => event.preventDefault());
      fireEvent.click(link);
      expect(copied).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      rerender(<TaskEditor task={{ ...initial, id: "other", review: { ...initial.review, originalUrl: undefined } }} onTask={vi.fn()} />);
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.getByText("大众点评")).toBeVisible();
    });

  it("剪贴板授权延迟期间的新输入已保存时，不为复制旧快照回写旧稿", async () => {
    vi.useFakeTimers();
    let serverTask = fixture();
    const pendingClipboard = deferred<void>(), values: string[] = [];
    const writeText = clipboard();
    writeText.mockImplementation(() => pendingClipboard.promise);
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { action: string; draft: string };
      expect(body.action).toBe("save_draft");
      values.push(body.draft);
      serverTask = { ...serverTask, draft: body.draft, draftVersion: 2, revision: 2 };
      return Response.json({ task: serverTask });
    }));
    render(<StatefulEditor initial={serverTask} />);
    const editor = screen.getByRole("textbox", { name: "回复草稿" });
    fireEvent.change(editor, { target: { value: "点击复制时的内容。" } });
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    fireEvent.change(editor, { target: { value: "等待剪贴板授权时继续编辑的新内容。" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    await act(async () => { pendingClipboard.resolve(); });
    expect(writeText).toHaveBeenCalledWith("点击复制时的内容。");
    expect(values).toEqual(["等待剪贴板授权时继续编辑的新内容。"]);
    expect(editor).toHaveValue(serverTask.draft);
    expect(screen.getByText("已复制回复")).toBeInTheDocument();
  });

  it.each(["另一份正文", "同文已跳过"])("复制回执带回%s时不能把排队的登记移到新版本",
    /** 模拟商家复制后立即登记，而复制的回执显示另一标签页已抢先处理。 */
    async (scenario: string): Promise<void> => {
      const initial = fixture(), pending = deferred<Response>();
      const same = scenario === "同文已跳过";
      const changed = same
        ? fixture({ revision: 2, decision: { kind: "skip", draft: initial.draft, draftVersion: 1, at: initial.updatedAt } })
        : fixture({ revision: 2, draftVersion: 2, draft: "抱歉，耽误了你的时间。" });
      const transport = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({ task: changed }));
      vi.stubGlobal("fetch", transport);
      clipboard();
      render(<StatefulEditor initial={initial} />);
      fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
      await waitFor(/** 确认复制登记正在等待响应。 */ (): void => { expect(transport).toHaveBeenCalledOnce(); });
      fireEvent.click(screen.getByRole("button", { name: "登记已人工回复" }));
      await act(/** 同文复制可成功，不同正文则需要回读。 */ async (): Promise<void> => {
        pending.resolve(same ? Response.json({ task: changed }) : Response.json({ error: "版本冲突" }, { status: 409 }));
      });
      expect(screen.getByRole("alert")).toHaveTextContent("请核对后再操作");
      expect(transport).toHaveBeenCalledTimes(same ? 1 : 2);
    });

  it("复制登记遇到无任务体的版本冲突会读取新版本，同文补记不会取消生成", async () => {
    const initial = fixture({ run: { id: "run-1", startedAt: "2026-12-09T04:00:00.000Z" } });
    let serverTask = { ...initial, revision: 2 };
    const calls: string[] = [];
    clipboard();
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { action: string; revision: number };
        expect(body.action).toBe("copied");
        calls.push("patch:" + body.revision);
        if (body.revision === 1) return Response.json({ error: "任务已有更新。" }, { status: 409 });
        serverTask = { ...serverTask, revision: 3, copiedAt: serverTask.updatedAt };
      } else calls.push("get");
      return Response.json({ task: serverTask });
    }));
    render(<StatefulEditor initial={initial} />);
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    await waitFor(() => expect(calls).toEqual(["patch:1", "get", "patch:2"]));
    expect(serverTask.run).not.toBeNull();
    expect(screen.getByText("已复制回复")).toBeInTheDocument();
  });

  it("生成期间可复制现有草稿，仅登记复制而不发送草稿保存", async () => {
    let serverTask = fixture({ run: { id: "run-1", startedAt: "2026-12-09T04:00:00.000Z" } });
    const copied = clipboard(), actions: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { action: string };
        actions.push(body.action);
        serverTask = { ...serverTask, revision: 2, copiedAt: serverTask.updatedAt };
      }
      return Response.json({ task: serverTask });
    }));
    render(<StatefulEditor initial={serverTask} />);
    expect(screen.getByRole("textbox", { name: "回复草稿" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    await waitFor(() => expect(actions).toEqual(["copied"]));
    expect(copied).toHaveBeenCalledWith(serverTask.draft);
    expect(serverTask.run).not.toBeNull();
  });

  it("服务器确认停止后中止消息等待，保留草稿并立即恢复编辑", async () => {
    let serverTask = fixture();
    const transport: { signal?: AbortSignal; cancelAcknowledged: boolean; abortedAfterCancel: boolean } = {
      cancelAcknowledged: false, abortedAfterCancel: false,
    };
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (init?.method === "POST") {
        transport.signal = init.signal ?? undefined;
        serverTask = { ...serverTask, revision: 2, run: { id: "test-run", startedAt: serverTask.updatedAt } };
        return new Promise<Response>((_resolve, reject) => {
          transport.signal?.addEventListener("abort", () => {
            transport.abortedAfterCancel = transport.cancelAcknowledged;
            reject(new DOMException("请求已停止", "AbortError"));
          }, { once: true });
        });
      }
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { action: string };
        expect(body.action).toBe("cancel_run");
        serverTask = { ...serverTask, revision: 3, run: null };
        transport.cancelAcknowledged = true;
      }
      return Response.json({ task: serverTask });
    }));
    render(<StatefulEditor initial={serverTask} />);
    const editor = screen.getByRole("textbox", { name: "回复草稿" });
    fireEvent.click(screen.getByRole("button", { name: "换个说法" }));
    expect(editor).toBeDisabled();
    fireEvent.click(await screen.findByRole("button", { name: "停止" }, { timeout: 3000 }));
    await waitFor(() => expect(editor).toBeEnabled());
    expect(transport.signal?.aborted).toBe(true);
    expect(transport.abortedAfterCancel).toBe(true);
    expect(editor).toHaveValue(fixture().draft);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("已停止本次生成");
  });

  it("切换任务会补存未提交的编辑，迟到回执不会影响当前任务", async () => {
    const initial = fixture(), saved = deferred<Response>(), bodySeen: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { draft: string };
      bodySeen.push(body.draft); return saved.promise;
    }));
    const onTask = vi.fn(), view = render(<TaskEditor task={initial} onTask={onTask} />);
    fireEvent.change(screen.getByRole("textbox", { name: "回复草稿" }), { target: { value: "任务 A 的最新手写稿。" } });
    const second = fixture({ id: "second-task", draft: "任务 B 的草稿。" });
    view.rerender(<TaskEditor task={second} onTask={onTask} />);
    await waitFor(() => expect(bodySeen).toEqual(["任务 A 的最新手写稿。"]));
    await act(async () => { saved.resolve(Response.json({ task: { ...initial, draft: bodySeen[0], draftVersion: 2, revision: 2 } })); });
    expect(screen.getByRole("textbox", { name: "回复草稿" })).toHaveValue(second.draft);
    expect(onTask).not.toHaveBeenCalled();
  });

  it("改写失败保留旧稿，历史错误不阻塞本地复制", async () => {
    const initial = fixture(), copied = clipboard();
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({
        error: "服务暂时不可用。", task: { ...initial, revision: 3, runError: "服务暂时不可用。" },
      }, { status: 502 });
      return Response.json({ task: { ...initial, revision: 4 } });
    }));
    render(<StatefulEditor initial={initial} />);
    fireEvent.click(screen.getByRole("button", { name: "换个说法" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("服务暂时不可用");
    expect(screen.getByRole("textbox", { name: "回复草稿" })).toHaveValue(initial.draft);
    fireEvent.click(screen.getByRole("button", { name: "仅复制回复" }));
    await waitFor(() => expect(copied).toHaveBeenCalledWith(initial.draft));
  });
});
