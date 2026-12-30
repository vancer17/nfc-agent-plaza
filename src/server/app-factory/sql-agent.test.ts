// @vitest-environment node
/**
 * 应用工厂图文资料的真实解码与原生工具边界，不调用供应商。
 * 上游示例中使用的 PDF 与图片走与经营者完全相同的输入链路。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Document, Packer, Paragraph } from "docx";
import { expect, it } from "vitest";
import { operation } from "../../../scripts/app-factory/check";
import { sqlMaterial } from "./sql-agent-material";
import { createSqlRuntime } from "./sql-runtime";
import { sqlTools } from "./sql-tools";

it("图片、文档、表头可在同一轮投递，不带入表格内容、文件名或原文档",
  /** 分别实际解析 PDF、DOCX、PNG、CSV，拒绝将表格记录放入提示词。 */
  async (): Promise<void> => {
    const root = join(process.cwd(), "public/app-factory");
    const doc = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("营业时间参考")] }] }));
    const files = [
      new File([new Uint8Array(await readFile(join(root, "piano.png")))], "图片私密文件名.png"),
      new File([new Uint8Array(await readFile(join(root, "piano-rules.pdf")))], "规则私密文件名.pdf"),
      new File([new Uint8Array(doc)], "私密文件名.docx"),
      new File(["日期,客户,序号\n2026-01-02,真实客户示例,008"], "私密文件名.csv"),
    ];
    const { images, documents } = await sqlMaterial(files, new AbortController().signal);
    expect(images).toHaveLength(1);
    expect(images[0]).toMatch(/^data:image\/jpeg;base64,/);
    expect(documents[0]).toContain("琴房预约规则");
    expect(documents[1]).toBe("营业时间参考");
    expect(documents[2]).toContain("序号");
    expect(JSON.stringify(documents)).not.toMatch(/私密文件名|真实客户示例|008/);
  }, 30000,
);

it("多附件发生任何解码失败时拒绝整批，取消后不再处理材料",
  /** 用真实损坏文件和不满足边界的输入覆盖失败分支。 */
  async (): Promise<void> => {
    const signal = new AbortController().signal, valid = new File(["应用要求"], "a.txt");
    await expect(sqlMaterial([valid, new File(["损坏"], "坏.docx")], signal)).rejects.toMatchObject({ status: 422 });
    await expect(sqlMaterial([new File([new Uint8Array([255, 255])], "a.md")], signal)).rejects.toMatchObject({ status: 422 });
    await expect(sqlMaterial(Array(5).fill(valid), signal)).rejects.toMatchObject({ status: 413 });
    await expect(sqlMaterial([valid], AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  },
);

it("原生工具不能指定外部地址、项目目录、命令、版本或发布动作",
  /** 不存在的运行套接字保证验证过程没有副作用。 */
  async (): Promise<void> => {
    const guard = new AbortController();
    const tools = await sqlTools({
      runtime: createSqlRuntime("/invalid/control.sock"), signal: guard.signal,
      /** 当前轮次保持授权。 */
      authorize(): void { guard.signal.throwIfAborted(); },
      /** 不在边界单测中记录界面提示。 */
      progress(): void {},
    });
    try {
      for (const path of ["https://example.org", "//example.org", "/../other.sql", "/a\\b.sql", "/run.sqlite", "/a.sql?x=#evil"]) {
        expect(operation.safeParse({ path }).success).toBe(false);
      }
      for (const path of ["../private.sql", "sqlpage/sqlpage.json", "migrations/a.sql", "index.html"]) {
        expect((await tools.call("id", "write_project", { files: [{ path, sql: "SELECT 1;" }], run: false })).success).toBe(false);
      }
      expect((await tools.call("id", "browser", { path: "/index.sql", ref: "invalid" })).success).toBe(false);
      expect((await tools.call("id", "publish", {})).success).toBe(false);
      expect((await tools.call("id", "clarify", { question: "请补充可读的资料。" })).success).toBe(true);
      await expect(tools.result()).rejects.toThrow("请补充可读的资料");
      guard.abort();
      await expect(tools.call("id", "read_project", {})).rejects.toMatchObject({ name: "AbortError" });
    } finally { await tools.dispose(); }
  },
);
