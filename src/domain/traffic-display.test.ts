import { expect, it } from "vitest";
import { formatPersonMinutes, missingInterval, trafficQuality } from "./traffic-display";

it("累计停留保留非零、零和未采集的区别，超过一小时自动换单位", () => {
  expect([null, 0, .01, 30, 60, 150].map(formatPersonMinutes)).toEqual([
    "—", "0 人分钟", "<0.1 人分钟", "30 人分钟", "1 人小时", "2.5 人小时",
  ]);
});

it("同时段跳过一个完整区间才提示中断，不跨营业日推断", () => {
  const start = Date.parse("2026-01-01T00:00:00+08:00")/1000;
  expect(missingInterval(undefined, start)).toBe(false);
  expect(missingInterval(start,start+300)).toBe(false);
  expect(missingInterval(start,start+600)).toBe(true);
  expect(missingInterval(start,start+86400)).toBe(false);
});

it("方向不可靠、数据不足、真实空场和部分缺失互不混淆", () => {
  const base = {validSeconds:300, entries:0, exits:0, uncertain:0};
  expect(trafficQuality({...base,validSeconds:0})).toBe("empty");
  expect(trafficQuality({...base,validSeconds:42})).toBe("collecting");
  expect(trafficQuality({...base,uncertain:2})).toBe("unreliable");
  expect(trafficQuality({...base,uncertain:1,exits:2})).toBe("partial");
  expect(trafficQuality({...base,interrupted:true})).toBe("partial");
  expect(trafficQuality(base)).toBe("ok");
});
