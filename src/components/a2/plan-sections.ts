/** 按原始字符区间拆分连镜的逐行镜头格式，未识别的文字保留在原位置。 */
export type PlanSection =
  | {kind: "note"; text: string}
  | {kind: "shot"; text: string; heading: string; number: number};

export function splitPlan(plan: string): PlanSection[] | null {
  const pattern = /^([ \t]*(?:镜头|分镜|Shot)[ \t]*0*(\d+)(?:[ \t]*[（(][^()（）\r\n]*[)）])?[ \t]*(?:[：:]|[.、](?=\s))?[ \t]*)([^\r\n]*)/gim;
  const markers = [...plan.matchAll(pattern)];
  if (!markers.length || markers.some((m,i) => Number(m[2]) !== i + 1 || !m[3].trim())) return null;
  const parts: PlanSection[] = [];
  let next = 0;
  for (const m of markers) {
    const start = m.index!;
    // 跨行描述没有明确结束标记，保留全文编辑，避免将备注误作镜头内容。
    if (next && plan.slice(next,start).trim()) return null;
    if (next !== start) parts.push({kind:"note", text:plan.slice(next,start)});
    parts.push({kind:"shot", heading:m[1], number:Number(m[2]), text:m[3]});
    next = start + m[0].length;
  }
  if (next < plan.length) parts.push({kind:"note", text:plan.slice(next)});
  return parts;
}

export function joinPlan(parts: PlanSection[]): string {
  return parts.map(part => part.kind === "shot" ? part.heading + part.text : part.text).join("");
}
