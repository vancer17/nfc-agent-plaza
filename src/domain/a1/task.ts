/** 到店评价开始于顾客主动选择评分。步骤只记录页面阶段，不收集顾客文本或身份。 */
export const TASK_STEP_LABEL = {
  details: "填写到店体验", draft: "查看并编辑草稿", private_feedback: "填写内部反馈", rating: "返回选择评分",
} as const;
export type TaskStep = keyof typeof TASK_STEP_LABEL;

export const TASK_SOURCE_LABEL = { directory: "应用目录", point: "点位页直达或其他来源", store_link: "线上门店页面" } as const;
export type TaskSource = keyof typeof TASK_SOURCE_LABEL;

export interface A1Progress {
  sequence: number;
  step: TaskStep;
  source: TaskSource;
}

export interface FunnelPeriod {
  coverage: "none" | "partial" | "full";
  started: number;
  completed: number;
  pending: number;
  idle: number;
  rate: number | null;
  lastSteps: Partial<Record<TaskStep, number>>;
  sources: Partial<Record<TaskSource, number>>;
}

export interface A1Funnel {
  since: string;
  idleMinutes: number;
  current: FunnelPeriod;
  previous: FunnelPeriod;
  href: string;
}

/** 只向模型提供采集起点之后有真实分母的结论；历史覆盖不全时不作环比。 */
export function a1TaskClaims(funnel: A1Funnel) {
  const now = funnel.current, prior = funnel.previous;
  if (!now.started || now.rate === null || now.coverage === "none") return [];
  const scope = now.coverage === "partial" ? "本期已覆盖时段内" : "本期";
  const facts = [{
    id: "a1-task-completion",
    observation: scope + "共有 " + now.started + " 次主动评分开始到店评价，截至诊断时刻其中 " + now.completed + " 次已提交，完成率为 " + now.rate + "%" +
      (now.coverage === "full" && prior.coverage === "full" && prior.rate !== null ? "，对照期为 " + prior.rate + "%" : "") + "。",
    reason: "只统计同次访问内发送给商家的反馈，平台点击单独统计，未完成访问中仍可能有人继续。",
    action: { label: "核对评价任务记录", href: funnel.href },
  }];
  for (const [step, label] of Object.entries(TASK_STEP_LABEL)) {
    const count = now.lastSteps[step as TaskStep];
    if (count) facts.push({ id: "a1-task-last-" + step,
      observation: scope + "有 " + count + " 次评价尚未提交，最后记录的步骤为「" + label + "」，距截止时间已至少 " + funnel.idleMinutes + " 分钟。",
      reason: "未观察到新的操作，无法确定顾客是否离开或停留原因。",
      action: { label: "核对未完成的评价记录", href: funnel.href + "&stage=" + step } });
  }
  return facts;
}
