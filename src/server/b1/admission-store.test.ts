// @vitest-environment node
/**
 * B1 经营工具接入验证。通过进程内 MCP 传输验证授权门店、
 * 统计周期和租约撤销对实际经营查询结果的影响。
 */
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it } from "vitest";
import { startAdmissionStore } from "@/test/b1-admission-store";

it("经营工具只返回授权门店对应期间的补数，撤销后同一客户端的调用被拒绝",
  /** 使用真实客户端选择本期和上期，核对工具回执和租约释放后的权限边界。 */
  async (): Promise<void> => {
    const store = await startAdmissionStore("本期和上期的营业额分别是多少？");
    try {
      const name = "get_business_records";
      const listing = await store.client.listTools();
      expect(listing.tools).toContainEqual(expect.objectContaining({ name }));
      const previous = { start: "2026-11-30T00:00:00+08:00", end: "2026-12-01T11:04:00+08:00" };
      for (const args of [{ shopId: "other-shop" }, { start: previous.start }]) {
        const rejected = await store.client.callTool({ name, arguments: args });
        expect(rejected.isError).toBe(true);
      }
      for (const [args, amount] of [[{}, 1736], [previous, 1200]] as const) {
        const result = CallToolResultSchema.parse(await store.client.callTool({ name, arguments: args }));
        const block = result.content[0];
        if (block?.type !== "text") throw new Error("经营工具未返回文本回执");
        expect(block.text).not.toMatch(/白桦茶馆|9876/);
        expect(JSON.parse(block.text)).toMatchObject({
          status: "ready",
          data: { 经营者填报: [{ 门店: "云杉茶馆", 指标: "营业额", 数值: amount, 单位: "元" }] },
        });
      }

      store.revoke();
      const denied = await store.client.callTool({ name, arguments: {} });
      expect(denied.isError).toBe(true);
    } finally {
      await store.close();
    }
  },
);
