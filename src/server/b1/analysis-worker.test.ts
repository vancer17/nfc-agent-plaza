// @vitest-environment node
/** 图像回传后服务端重新解析函数参数，公开的规则须兼容多模态请求。 */
import { expect, it } from "vitest";
import { analysisInput, analysisResult } from "../../domain/b1/analysis";
import { analysisTool } from "./analysis-worker";

it("看图时工具参数不依赖 Unicode 属性语法，计算输入与成果仍拒绝危险文件名",
  /** 同时验证发布侧，防止只修正模型请求而放松写入限制。 */
  (): void => {
    expect(JSON.stringify(analysisTool.inputSchema)).not.toContain("\\p{");
    for (const name of ["本周销量.png", "周报.xlsx", "../周报.xlsx", "周报.xls", "周\u0001报.xlsx", "周\u0085报.png"]) {
      const valid = name === "本周销量.png" || name === "周报.xlsx";
      const args = { fileIds: [], code: "print(1)", outputName: name };
      const result = { ok: true, output: "", artifact: { name, rows: [["值"], [1]] } };
      expect(analysisInput.safeParse(args).success).toBe(valid);
      expect(analysisResult.safeParse(result).success).toBe(valid);
    }
  },
);
