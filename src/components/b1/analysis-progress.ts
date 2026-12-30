/** B1 会话的公开分析进度。沿用流式事件和历史记录，页面只呈现可确认的业务动作。 */
import type { ProgressEntry } from "@/domain/b1/history";

/** 平台查数和比较使用门店统计区间。单独处理，避免把默认时段套用到附件和网页上。 */
function storeActivity(text: string): string | undefined {
  switch (text) {
    case "正在核对门店概况": return "查看门店概况";
    case "正在核对经营记录": return "核对经营记录";
    case "正在核对区域客流": return "查看区域客流";
    case "正在核对入口客流": return "查看入口客流";
    case "正在核对同期客流": return "对比同期客流";
  }
}

/** 仅实际执行过门店数据查询的分析过程可显示默认时段。 */
export function usesStoreWindow(progress: readonly ProgressEntry[]): boolean {
  return progress.some(
    /** 统计范围映射与可见经营动作使用同一组工作台事件。 */
    ({ kind, text }: ProgressEntry): boolean => kind === "tool" && Boolean(storeActivity(text)),
  );
}

/** 将已知的操作提示归为店主能识别的动作。未知文案和检索词都不直接输出。 */
function activity(text: string): string | undefined {
  if (text.startsWith("正在检索周边的「")) return "了解门店周边";
  switch (text) {
    case "正在核对评价样本": return "查看顾客评价";
    case "正在核对资料目录": return "查找资料";
    case "正在核对资料原件":
    case "正在装载只读资料": return "查看资料";
    case "正在查看图像": return "查看图片";
    case "正在核对工作表字段": return "查看表格内容";
    case "正在核对工作表汇总": return "汇总表格数据";
    case "正在核对两期比较": return "对比两期数据";
    case "正在核对分析方法": return "查阅分析方法";
    case "正在运行分析程序":
    case "正在读取资料并计算":
    case "正在核对指标计算": return "处理数据";
    case "正在核对计算结果": return "核对计算结果";
    case "正在核对公开资料检索": return "搜索公开资料";
    case "正在核对公开网页": return "查看网页内容";
    case "正在核对门店位置": return "核对门店位置";
    case "正在查找周边地点":
    case "正在核对门店周边": return "了解门店周边";
    case "正在核对地点详情": return "查看地点详情";
    case "正在核对步行路线": return "查看步行路线";
    case "正在核对笔记草案": return "整理笔记草稿";
    case "正在核对经营报告": return "整理经营报告";
    case "正在核对回答依据": return "核对回答依据";
    case "正在检查交付文件": return "检查生成的文件";
    default: return storeActivity(text);
  }
}

/** 只描述当前调度阶段。附件随问题提交，此时尚未读取，不能把资料范围当成阅读记录。 */
function stage(text: string): string | undefined {
  if (text === "已收到问题，等待执行诊断" || text.startsWith("本问同时使用门店资料") ||
      text.startsWith("本问仅用选中文件")) return "正在排队";
  if (text === "正在启动本轮经营诊断") return "正在准备分析";
  if (text === "正在分析经营问题") return "正在分析问题";
  if (text === "正在停止本轮诊断") return "正在停止";
}

/** 依据实际事件顺序合并连续同类操作，保留重新查阅与续聊中断提示。只对仍在运行的最后一项使用进行时。 */
export function analysisSteps(progress: readonly ProgressEntry[], running: boolean): string[] {
  const steps: string[] = [];
  for (const { kind, text } of progress) {
    const action = kind === "tool" ? activity(text)
      : text.startsWith("本轮从新上下文开始") ? "本次未沿用之前的对话" : undefined;
    if (action && steps.at(-1) !== action) steps.push(action);
  }
  const last = progress.at(-1);
  if (running && last) {
    if (last.kind === "tool") {
      const action = activity(last.text);
      if (action) steps[steps.length - 1] = "正在" + action;
    } else {
      const status = stage(last.text);
      if (status) steps.push(status);
    }
  }
  return steps;
}
