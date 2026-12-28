/**
 * B2 起草与独立审校共用的静态指令入口。部署预检和生成器读取相同的镜像文件，
 * 不依赖 Next.js、模型客户端或门店数据。保留静态文件路径供构建追踪。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 任一份指令不可用时整轮失败，禁止只凭部分边界起草或审校。 */
export async function loadB2Instructions(): Promise<{ draft: string; review: string }> {
  const [draft, review, boundaries] = await Promise.all([
    readFile(join(process.cwd(), "src/server/b2/review-reply/SKILL.md"), "utf8"),
    readFile(join(process.cwd(), "src/server/b2/review-reply/reference/factual-review.md"), "utf8"),
    readFile(join(process.cwd(), "src/server/b2/review-reply/reference/boundaries.md"), "utf8"),
  ]).catch(/** 部署控制台不输出底层文件系统信息。 */ (): never => {
    throw new Error("无法读取 B2 评价回复指引，请检查工作台镜像");
  });
  if (!draft.trim() || !review.trim() || !boundaries.trim()) throw new Error("B2 评价回复指引为空，请检查工作台镜像");
  return { draft: draft + "\n" + boundaries, review: review + "\n" + boundaries };
}
