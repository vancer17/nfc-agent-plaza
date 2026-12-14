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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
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
    expect(screen.getByRole("button", { name: "复制回复" })).toBeEnabled();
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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    expect(copied).toHaveBeenCalledWith("这是刚刚手动写下的回复。");
    expect(await screen.findByText("已复制回复")).toBeInTheDocument();
    expect(editor).toBeEnabled();
    await act(async () => { saving.resolve(Response.json({ error: "服务暂时不可用。" }, { status: 503 })); });
    expect(editor).toHaveValue("这是刚刚手动写下的回复。");
    expect(screen.getByText("已复制回复，保存记录暂未同步。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeEnabled();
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

  it("外部较新草稿到达时保留本标签页尚未保存的输入", async () => {
    let serverTask = fixture();
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { draft: string };
      serverTask = { ...serverTask, draft: body.draft, draftVersion: 3, revision: 3 };
      return Response.json({ task: serverTask });
    }));
    const onTask = vi.fn(), view = render(<TaskEditor task={serverTask} onTask={onTask} />);
    const editor = screen.getByRole("textbox", { name: "回复草稿" });
    fireEvent.change(editor, { target: { value: "本标签页尚未保存的回复。" } });
    serverTask = { ...serverTask, revision: 2, draftVersion: 2, draft: "另一标签页保存的草稿。" };
    view.rerender(<TaskEditor task={serverTask} onTask={onTask} />);
    expect(editor).toHaveValue("本标签页尚未保存的回复。");
    expect(screen.getByRole("button", { name: "复制回复" })).toBeEnabled();
    await waitFor(() => expect(onTask).toHaveBeenCalled(), { timeout: 1500 });
  });

  it("新任务只自动起草一次，已有草稿恢复时不再次调用生成", async () => {
    const initial = fixture({ draft: "", draftVersion: 0 });
    const generated = { ...initial, draft: "结账让你久等了，不好意思。", draftVersion: 1, revision: 3 };
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      return Response.json({ task: generated });
    });
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<StrictMode><StatefulEditor initial={initial} autoGenerate /></StrictMode>);
    await waitFor(() => expect(screen.getByRole("textbox", { name: "回复草稿" })).toHaveValue(generated.draft));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    view.unmount();
    render(<TaskEditor task={generated} onTask={vi.fn()} autoGenerate />);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("快捷改写一击发出，无助手说明的完成结果仍可撤销", async () => {
    vi.useFakeTimers();
    let serverTask = fixture();
    const response = deferred<Response>(), sent: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { message: string };
        sent.push(body.message);
        serverTask = { ...serverTask, revision: 2, run: { id: "run-1", startedAt: serverTask.updatedAt },
          messages: [{ id: "user-1", role: "user", kind: "message", content: body.message, createdAt: serverTask.updatedAt }] };
        return response.promise;
      }
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { draft: string };
        serverTask = { ...serverTask, draft: body.draft, revision: serverTask.revision + 1, draftVersion: serverTask.draftVersion + 1 };
      }
      return Promise.resolve(Response.json({ task: serverTask }));
    }));
    render(<StatefulEditor initial={serverTask} />);
    fireEvent.click(screen.getByRole("button", { name: "简短一些" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(sent).toEqual(["简短一些"]);
    serverTask = { ...serverTask, draft: "让你久等了，不好意思。", draftVersion: 2, revision: 3, run: null };
    await act(async () => { response.resolve(Response.json({ task: serverTask })); });
    expect(screen.getByRole("textbox", { name: "回复草稿" })).toHaveValue(serverTask.draft);
    fireEvent.click(screen.getByRole("button", { name: "撤销改写" }));
    expect(screen.getByRole("textbox", { name: "回复草稿" })).toHaveValue(fixture().draft);
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    fireEvent.change(editor, { target: { value: "等待剪贴板授权时继续编辑的新内容。" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    await act(async () => { pendingClipboard.resolve(); });
    expect(writeText).toHaveBeenCalledWith("点击复制时的内容。");
    expect(values).toEqual(["等待剪贴板授权时继续编辑的新内容。"]);
    expect(editor).toHaveValue(serverTask.draft);
    expect(screen.getByText("已复制回复")).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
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
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(copied).toHaveBeenCalledWith(initial.draft));
  });
});
