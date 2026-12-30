// @vitest-environment node
/** 验证预装包的实际文件、目录隔离、同一轮撤权和基础工具降级。 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { fieldShop, startField } from "@/test/run-field";
import { activeMethods, methodSchema } from "./analysis-methods";
import { runTool } from "./run-tools";

vi.mock("@/server/merchant-context",
  /** 使用临时店铺所属身份。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);

it("只读预装目录固定，停用后既有调用与新调用均不能读取，其他包仍正常",
  /** 运行中模拟策略变化，覆盖重复调用、缓存复用和另一个已授权方法。 */
  async (): Promise<void> => {
    const { shop, close } = fieldShop();
    try {
      const { access } = startField(shop, {});
      expect(activeMethods()).toHaveLength(5);
      expect(methodSchema.safeParse({ method: "../plugin" }).success).toBe(false);
      const action = { kind: "method", name: "分析方法", input: { method: "b1-retention" } } as const;
      const signal = new AbortController().signal;
      const callId = randomUUID();
      expect(await runTool(access, callId, action, signal)).toContain("b1-retention");
      vi.stubEnv("B1_DISABLED_METHODS", "b1-retention,b1-experiment");
      expect(activeMethods()).toHaveLength(3);
      for (const id of [callId, randomUUID()]) await expect(runTool(access, id, action, signal)).rejects.toMatchObject({ status: 403 });
      expect(await runTool(access, randomUUID(), { ...action, input: { method: "b1-product-mix" } }, signal)).toContain("b1-product-mix");
      vi.stubEnv("B1_DISABLED_METHODS", "*");
      expect(activeMethods()).toHaveLength(0);
    } finally { close(); }
  },
);
