/** 碰入会的两轮单选题、版本化标签映射和顾客可见的会员卡。 */
import type { MerchantCategory } from "@/domain/a1/schema";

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

function preference(question: string, pairs: ReadonlyArray<[string, string]>): MemberQuestion {
  return { question, options: pairs.map(([id, label]) => ({ id, label, tag: "看重" + label })) };
}

const preferences: Record<MerchantCategory, MemberQuestion> = {
  restaurant: preference("来这家店，你最看重什么？", [
    ["taste", "菜品口味"], ["speed", "出餐速度"], ["environment", "用餐环境"], ["value", "性价比"],
  ]),
  ktv: preference("来唱歌时，你最看重什么？", [
    ["sound", "音响效果"], ["songs", "曲库"], ["room", "包厢环境"], ["price", "价格"],
  ]),
  hotel: preference("住这家酒店，你最看重什么？", [
    ["quiet", "房间安静"], ["bedding", "床品舒适"], ["clean", "卫生清洁"], ["checkin", "入住便利"],
  ]),
  internet_cafe: preference("来上网时，你最看重什么？", [
    ["hardware", "电脑配置"], ["network", "网络稳定"], ["seat", "座位舒适"], ["price", "上机价格"],
  ]),
};

/** 题目或映射变化时提升版本，拒绝按新规则解释旧表单。 */
export function memberRules(category: MerchantCategory): MemberRules {
  return { version: category + "-v1", frequency, preference: preferences[category] };
}
