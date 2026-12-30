/** B1 分析进度展示回归。用与会话订阅和历史一致的公开事件核对业务用语、顺序和隐私边界。 */
import { expect, it } from "vitest";
import type { ProgressEntry } from "@/domain/b1/history";
import { analysisSteps, usesStoreWindow } from "./analysis-progress";

/** 构造只表示调度状态的事件，不宣称已查看或处理资料。 */
function stage(text: string): ProgressEntry {
  return { kind: "stage", text };
}

/** 构造工作台记录的实际操作提示。 */
function tool(text: string): ProgressEntry {
  return { kind: "tool", text };
}

it("排队、准备和停止仅在当前阶段可见，换用新对话的提示保留到历史",
  /** 逐步追加进度，验证排队时选入附件不会显示成读取成功。 */
  (): void => {
    const events = [stage("本问同时使用门店资料，附有 2 张图片")];
    expect(analysisSteps(events, true)).toEqual(["正在排队"]);
    expect(analysisSteps(events, false)).toEqual([]);
    events.push(stage("本轮从新上下文开始，原对话仍可查看。需要时请补充目标或重新选择资料。"),
      stage("正在启动本轮经营诊断"), stage("正在分析经营问题"));
    expect(analysisSteps(events, true)).toEqual(["本次未沿用之前的对话", "正在分析问题"]);
    events.push(tool("正在查看图像"), stage("正在停止本轮诊断"));
    expect(analysisSteps(events, true)).toEqual(["本次未沿用之前的对话", "查看图片", "正在停止"]);
    expect(analysisSteps(events, false)).toEqual(["本次未沿用之前的对话", "查看图片"]);
  },
);

it("同类操作连续出现只显示一次，隔开后再次查阅仍可看出先后顺序",
  /** 运行和历史复用同一份快照，动态文案不能写回历史或抹除真实的再次查看。 */
  (): void => {
    const events = [stage("已收到问题，等待执行诊断"), stage("正在分析经营问题"),
      tool("正在核对资料原件"), tool("正在装载只读资料"), tool("正在运行分析程序"),
      tool("正在运行分析程序"), tool("正在查看图像"), tool("正在运行分析程序")];
    expect(analysisSteps(events, true)).toEqual(["查看资料", "处理数据", "查看图片", "正在处理数据"]);
    expect(analysisSteps(events, false)).toEqual(["查看资料", "处理数据", "查看图片", "处理数据"]);
    events.push(tool("正在检查交付文件"), tool("正在检查交付文件"));
    expect(analysisSteps(events, true)).toEqual(["查看资料", "处理数据", "查看图片", "处理数据", "正在检查生成的文件"]);
  },
);

it("只展示已知操作，不回显运行参数、自由输入、历史技术日志或重试细节",
  /** 动态检索词只贡献操作类型，未知末项不能让上一步重新变成进行中。 */
  (): void => {
    const events = [tool("正在查找周边地点"), tool("正在检索周边的「私有关键词」"),
      tool("正在核对步行路线"), stage("重试 2/3"), tool("exec_command python3 /work/example.py")];
    expect(analysisSteps(events, true)).toEqual(["了解门店周边", "查看步行路线"]);
    expect(analysisSteps([tool("正在核对经营记录 /input/store.csv"), stage("token=private")], false)).toEqual([]);
  },
);

it("旧的计算事件与新的表格操作可共同回放，按实际证据区分汇总和比较",
  /** 避免将不同的经营动作全部概括为处理数据。 */
  (): void => {
    expect(analysisSteps([tool("正在读取资料并计算"), tool("正在核对指标计算"),
      tool("正在核对工作表汇总"), tool("正在核对两期比较"), tool("正在核对计算结果")], false))
      .toEqual(["处理数据", "汇总表格数据", "对比两期数据", "核对计算结果"]);
  },
);

it("仅查询平台经营数据时标明门店默认统计时段",
  /** 附件自带日期，比较两期工作表数据不代表采用了平台的统计时段。 */
  (): void => {
    const events = [tool("正在核对两期比较")];
    expect(usesStoreWindow(events)).toBe(false);
    events.push(tool("正在核对同期客流"));
    expect(usesStoreWindow(events)).toBe(true);
    expect(analysisSteps(events, true)).toEqual(["对比两期数据", "正在对比同期客流"]);
  },
);
