// @vitest-environment node
/** 线程沿用已注册的资料工具，但文件授权不再承载可执行命令。 */
import { expect, it } from "vitest";
import { analysisInput } from "../../domain/b1/analysis";
import { analysisTool } from "./analysis-worker";

it("文件装载只接受授权文件标识，拒绝旧程序和自定义目录",
  /** 验证模型可见参数和服务入口。 */
  (): void => {
    const fileIds = [crypto.randomUUID()];
    expect(JSON.stringify(analysisTool.inputSchema)).not.toContain("\\p{");
    expect(analysisInput.safeParse({ fileIds, renderIds: fileIds }).success).toBe(true);
    for (const data of [{ fileIds, code: "print(1)" }, { fileIds, path: "/tmp" }, { fileIds: [] }]) {
      expect(analysisInput.safeParse(data).success).toBe(false);
    }
  },
);
