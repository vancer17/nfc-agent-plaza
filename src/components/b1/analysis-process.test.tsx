/** 经营诊断分析过程的长任务回看、状态与历史兼容回归。 */
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { HistoryExchange, ProgressEntry } from "@/domain/b1/history";
import { AnalysisProcess } from "./analysis-process";

const defaults = { running: false, disconnected: false, waiting: false, windowLabel: "" };
const empty: HistoryExchange = { question: "帮我分析下", answer: "", progress: [] };

it("长任务可回看早期步骤，后续进度不再截断，结束时收起",
  /** 检查同一轮订阅在追加动作和归档后的可见范围。 */
  (): void => {
    const progress = ["正在查看图像", "正在核对资料原件", "正在核对两期比较", "正在核对工作表汇总",
      "正在运行分析程序", "正在检查交付文件"].map(
      /** 每行都是服务端已发布的工作台操作。 */
      (text: string): ProgressEntry => ({ kind: "tool", text }),
    );
    const { rerender } = render(<AnalysisProcess {...defaults} running turn={{ ...empty, progress }}/>);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.queryByText("查看图片")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "显示更早的步骤" }));
    const next: HistoryExchange = { ...empty, progress: [...progress, { kind: "tool", text: "正在核对计算结果" }] };
    rerender(<AnalysisProcess {...defaults} running turn={next}/>);
    expect(screen.getAllByRole("listitem")).toHaveLength(7);
    expect(screen.getByText("查看图片")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("正在核对计算结果");
    rerender(<AnalysisProcess {...defaults} turn={{ ...next, elapsedMs: 59_980 }}/>);
    expect(screen.getByText("已思考 1 分").closest("details")).not.toHaveAttribute("open");
    expect(screen.queryByText(/正在/)).toBeNull();
  },
);

it("没有可展示的步骤时不留空的折叠入口，断线、等待和失败均不显示成功用时",
  /** 旧记录可能仅有技术信息或耗时，标题仍须与本轮状态一致。 */
  (): void => {
    const turn: HistoryExchange = { ...empty, progress: [{ kind: "tool", text: "旧版内部日志" }] };
    const { container, rerender } = render(<AnalysisProcess {...defaults} turn={turn}/>);
    expect(container).toBeEmptyDOMElement();
    const completed = { ...turn, elapsedMs: 3500 };
    rerender(<AnalysisProcess {...defaults} turn={completed}/>);
    expect(container).toHaveTextContent(/^已思考 4 秒$/);
    expect(container.querySelector("details")).toBeNull();
    rerender(<AnalysisProcess {...defaults} waiting turn={completed}/>);
    expect(container).toHaveTextContent(/^等待补充资料$/);
    const failed = { ...completed, error: "未收到回执" };
    rerender(<AnalysisProcess {...defaults} disconnected turn={failed}/>);
    expect(container).toHaveTextContent(/^连接中断$/);
    rerender(<AnalysisProcess {...defaults} turn={failed}/>);
    expect(container).toHaveTextContent(/^分析已中断$/);
  },
);
