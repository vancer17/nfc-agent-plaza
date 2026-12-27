/** 评价模板只作为可选通用起点，不携带单一门店的菜品词条。 */
import { expect, it } from "vitest";
import { REVIEW_TEMPLATES, orderedReviewTemplates } from "./review-templates";

it("模板均可显式选择，行业推荐项排前但不会删除其他模板", () => {
  const ordered = orderedReviewTemplates("restaurant");
  expect(ordered[0].id).toBe("restaurant-general");
  expect(new Set(ordered.map((template) => template.id))).toEqual(new Set(REVIEW_TEMPLATES.map((template) => template.id)));
  expect(ordered.map((template) => template.id)).toEqual(expect.arrayContaining(["general-service", "retail-general"]));
});

it("模板不包含面条、汤底或葱油等演示门店专属内容", () => {
  const labels = REVIEW_TEMPLATES.flatMap((template) => template.facts.map((fact) => fact.label)).join(" ");
  expect(labels).not.toMatch(/面条|汤底|葱油|筋道/);
});
