/**
 * Agent 目录领域测试。
 *
 * 验证搜索、可用状态和规划中入口边界。
 */
import { describe, expect, it } from "vitest";
import {
  AGENT_CATALOG,
  AGENT_STATUS,
  matchesAgentQuery,
} from "./agent-catalog";

describe("Agent 目录" /** 验证 Agent 广场依赖的权威元数据。 */, () => {
  it("A1、A2、A3、A5、B1、B2 和 C1 提供独立运行入口" /** 验证规划中能力不会拥有可用状态。 */, () => {
    const available = AGENT_CATALOG.filter(
      /** 筛选当前可直接运行的 Agent。 */
      (agent) => agent.status === AGENT_STATUS.AVAILABLE,
    );
    expect(available.map((agent) => agent.id)).toEqual(["a1", "a2", "a3", "a5", "b1", "b2", "c1"]);
    expect(available[6]?.entryHref).toBe("/agents/content-workspace");
    expect(available[5]?.entryHref).toBe("/agents/review-reply");
    expect(available[4]?.entryHref).toBe("/agents/operation-diagnosis");
    expect(available[3]?.entryHref).toBe("/agents/tap-manager");
    expect(available[2]?.entryHref).toBe("/agents/tap-member");
    expect(available[1]?.entryHref).toBe("/agents/tap-video");
    expect(available[0]?.id).toBe("a1");
    expect(available[0]?.entryHref).toBe("/agents/experience-assistant");
  });

  it("中文能力与数据锚可被搜索" /** 验证经营诊断可通过中文场景词命中。 */, () => {
    const agent = AGENT_CATALOG.find(
      /** 定位 B1 经营诊断 Agent。 */
      (item) => item.id === "b1",
    );
    if (!agent) throw new Error("B1 Agent 未配置");
    expect(matchesAgentQuery(agent, "经营诊断")).toBe(true);
  });

  it("场景搜索只使用已发布应用提供的门店词", () => {
    const agent = AGENT_CATALOG.find(entry => entry.id === "a1")!;
    expect(matchesAgentQuery(agent, "槐序面馆")).toBe(false);
    expect(matchesAgentQuery({ ...agent, scenarioTerms: ["青禾餐厅", "临窗桌台"] }, "临窗")).toBe(true);
  });

  it("规划中 Agent 不暴露运行入口" /** 验证未完成能力不能伪装为可用。 */, () => {
    for (const agent of AGENT_CATALOG) {
      if (agent.status === AGENT_STATUS.PLANNED) {
        expect(agent.entryHref).toBeUndefined();
      }
    }
  });
});
