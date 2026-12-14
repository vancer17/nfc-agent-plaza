/** 供模型选择的单店证据。数字、单位、比较方向和下钻地址由一次查询绑定。 */
import { a1TaskClaims } from "@/domain/a1/task";
import type { B1Goal, B1MeasureKind, B1View } from "@/domain/b1/diagnosis";

export interface B1Claim {
  id: string;
  observation: string;
  reason: string;
  action: { label: string; href: string };
}

const numberText = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

function measureClaims(view: B1View, kind: B1MeasureKind): B1Claim[] {
  const input = view.inputs[kind];
  if (!input) return [];
  const tag = input.estimated ? "商家估算，" : "商家填报，";
  const rows = view.tables[kind];
  const claims = rows.map((row, index) => {
    const show = (v: number | null) => v === null ? "无法计算" : (input.estimated ? "约" : "") + numberText.format(v) + row.unit;
    const comparable = row.current !== null && row.previous !== null;
    let change = "";
    if (comparable) {
      const current = row.current!, previous = row.previous!;
      if (Math.abs(current - previous) < 0.000001) change = "，两期持平";
      else if (previous > 0) {
        const percent = 100 * Math.abs(current - previous) / previous;
        const value = numberText.format(percent);
        if (value !== "0") change = "，较上期" + (current > previous ? "增加" : "减少") + (input.estimated ? "约" : "") + value + "%";
      }
    }
    return {
      id: kind + ":" + index,
      observation: `${input.scope}的${row.label}，上期${show(row.previous)}，本期${show(row.current)}${change}`,
      reason: `${tag}两期均按「${input.scope}」填报；${kind === "cash" ? "计算基于该范围内收付项目。" : "工时含当班临时增援，订单和工时按同一时段比较。"}`,
      action: { label: "核对" + (kind === "cash" ? "收付款" : "排班工时") + "对照表", href: "#b1-" + kind },
    };
  });
  return claims.reverse();
}

export function collectB1Claims(view: B1View, goal: B1Goal): B1Claim[] {
  const measurements = goal === "cash" || goal === "staffing" ? measureClaims(view, goal) :
    goal === "overview" ? [...measureClaims(view, "staffing"), ...measureClaims(view, "cash")] : [];
  const facts = view.evidence.facts.filter(f => f.value > 0 || f.previous > 0);
  const kinds = ["feedback","members","tag","visits","time"] as const;
  const selected = kinds.flatMap(kind => facts.filter(f => f.kind === kind)
    .sort((a,b) => b.value - a.value || b.previous - a.previous || a.id.localeCompare(b.id)).slice(0,4));
  const operating = selected.map(f => ({
    id: f.id,
    observation: f.description,
    reason: f.label + " · " + view.evidence.current.label + "，可按同一范围核对原始记录。",
    action: { label: f.actionLabel, href: f.href },
  }));
  if (view.evidence.funnel) operating.push(...a1TaskClaims(view.evidence.funnel));
  if (goal === "location" && view.inputs.location) return [{
    id: "location-confirmed", observation: "已确认本次分析的门店位置，当前缺少可核实的真实同商圈样本",
    reason: "设备位置经经营者主动确认后使用。估算同行客流或排名还需要匹配同业数据。",
    action: { label: "核对门店位置", href: "#b1-location" },
  }, ...operating];
  return [...measurements, ...operating];
}
