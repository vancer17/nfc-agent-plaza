// @vitest-environment node
/** 线程沿用已注册的资料工具，但文件授权不再承载可执行命令。 */
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { analysisInput } from "../../domain/b1/analysis";
import { analysisTool, readProduct } from "./analysis-worker";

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

it("交付只接受本次工作目录中的普通文件",
  /** 复用真实目录核验链接、空文件和目录路径均不会被当作成果。 */
  async (): Promise<void> => {
    const work = await mkdtemp(join(tmpdir(), "b1-output-"));
    try {
      const source = join(work, "计划.txt");
      await writeFile(source, "复查库存");
      expect((await readProduct(work, "计划.txt")).toString()).toBe("复查库存");
      await symlink(source, join(work, "软链接.txt"));
      await link(source, join(work, "硬链接.txt"));
      await mkdir(join(work, "目录.txt"));
      await writeFile(join(work, "空.txt"), "");
      for (const name of ["硬链接.txt", "软链接.txt", "目录.txt", "空.txt", "../计划.txt", "有\u0001误.txt"]) {
        await expect(readProduct(work, name)).rejects.toThrow();
      }
    } finally { await rm(work, { recursive: true, force: true }); }
  },
);
