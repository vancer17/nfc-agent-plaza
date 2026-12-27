/** 碰入会的两轮单选题、版本化标签映射和顾客可见的会员卡。 */
import type { MemberPreference } from "@/domain/shops";

export interface MemberOption {
  id: string;
  label: string;
  tag: string;
}

interface MemberQuestion {
  question: string;
  options: readonly MemberOption[];
}

export interface MemberRules {
  version: string;
  frequency: MemberQuestion;
  preference: MemberQuestion;
}

/** 选项标识、显示文案和映射标签均随答案入库，便于历史统计复核。 */
export interface MemberAnswers {
  ruleVersion: string;
  frequency: MemberOption;
  preference: MemberOption;
}

export interface MemberCard {
  id: string;
  joinedAt: string;
  firstPointLabel: string;
  revision: number;
  current: MemberAnswers;
  updatedAt: string;
}

export interface MemberResponse {
  rules: MemberRules;
  member: MemberCard | null;
}

const frequency: MemberQuestion = {
  question: "你大概多久来一次？",
  options: [
    { id: "first", label: "今天第一次来", tag: "自报首次" },
    { id: "rare", label: "来过，平均不到每月一次", tag: "自报偶尔到店" },
    { id: "monthly", label: "每月会来，平均不到每周一次", tag: "自报每月到店" },
    { id: "weekly", label: "平均每周至少一次", tag: "自报高频" },
  ],
};

/** 未配置门店自定义问题时使用的通用偏好题。 */
export const DEFAULT_MEMBER_PREFERENCE: MemberPreference = {
  question: "你最看重哪一方面？",
  options: [
    { id: "quality", label: "品质" },
    { id: "service", label: "服务" },
    { id: "environment", label: "环境" },
    { id: "value", label: "价格" },
  ],
};

function preference(question: string, pairs: ReadonlyArray<[string, string]>): MemberQuestion {
  return { question, options: pairs.map(([id, label]) => ({ id, label, tag: "看重" + label })) };
}

/** 生成与问题、选项文案绑定的版本号；配置变化后旧页面会要求重新确认。 */
function preferenceVersion(question: string, options: ReadonlyArray<{ label: string }>): string {
  const value = JSON.stringify([question, options.map((option) => option.label)]);
  let hash = 2166136261;
  for (const char of value) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return "preference-" + (hash >>> 0).toString(36);
}

/** 门店未配置时使用通用偏好题，配置后按问题和选项生成稳定版本。 */
export function memberRules(configured?: MemberPreference | null): MemberRules {
  const selected = configured ?? DEFAULT_MEMBER_PREFERENCE;
  return {
    version: preferenceVersion(selected.question, selected.options),
    frequency,
    preference: preference(selected.question, selected.options.map((option) => [option.id, option.label])),
  };
}
