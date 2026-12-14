import { expect, it } from "vitest";
import { asksAboutShopLocation } from "./shop-map-intent";

it.each([
  "我这家店的位置怎么样，要不要弄点引流",
  "门店选址合不合理？",
  "看看云台饭店的周边环境",
  "从地铁二号线步行到我家店要多久？",
  "评估我们店的商圈",
])("明确询问本店地理信息时先建立位置依据：%s", message=>{
  expect(asksAboutShopLocation(message,"云台饭店")).toBe(true);
});

it.each([
  "本店最近有什么差评？",
  "分析这家店的海报位置，看看拍的照片",
  "我家店应该怎么搞营销活动、要不要引流？",
  "帮我分析上海环球金融中心的位置",
  "从上海中心大厦走到上海环球金融中心怎么走？",
  "别查门店位置，只看本店的口碑",
  "隔壁门店位置怎么样？",
])("其他对象或其他分析不自动取当前店的定位：%s", message=>{
  expect(asksAboutShopLocation(message,"云台饭店")).toBe(false);
});
