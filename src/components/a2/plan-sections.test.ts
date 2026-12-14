import { describe, expect, it } from "vitest";
import { joinPlan, splitPlan } from "./plan-sections";

describe("连镜逐行分镜", () => {
  it("保留原来的图号、秒点、换行与全片提示，仅替换编辑的镜头", () => {
    const raw = "到店短片，9:16，12秒。\r\n图1：主体；图2：环境\r\n镜头1（0–4s）进入餐厅。\r\n镜头2（4–8s）碗沿特写。\r\n镜头3（8–12s）停在桌前。\r\n保留自然环境声。";
    const sections = splitPlan(raw)!;
    expect(sections.filter(p => p.kind === "shot")).toHaveLength(3);
    expect(joinPlan(sections)).toBe(raw);
    const edited = sections.map(part => part.kind === "shot" && part.number === 2 ? {...part,text:"改为慢推。"} : part);
    expect(joinPlan(edited)).toBe(raw.replace("碗沿特写。", "改为慢推。"));
  });
  it.each(["门头推至店内。", "镜头1（0–4s）推镜。\n镜头3（4–8s）停下。", "镜头1：\n向前推。\n镜头2：\n退后。"])("模糊或不连续的格式回退全文", raw => {
    expect(splitPlan(raw)).toBeNull();
  });
});
