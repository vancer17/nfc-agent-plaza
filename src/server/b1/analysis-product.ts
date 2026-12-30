/** B1 成果接收。仅处理执行服务明确交付的单件字节，耗时校验在业务写事务外完成。 */
import { execFile } from "node:child_process";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { productName } from "@/domain/b1/analysis";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { imageMimeFromBytes, staticPng } from "./image-mime";

/** 可以交给资料仓储的静态文件。只含显示标题、系统判定的类型和校验后的内容。 */
export interface Product { title: string; mime: string; bytes: Buffer }

/** 重编码实际像素并剥离附带内容，保留图表原始分辨率和 PNG 透明通道。 */
async function cleanImage(bytes: Buffer, mime: string): Promise<Buffer> {
  if (imageMimeFromBytes(bytes) !== mime || (mime === "image/png" && !staticPng(bytes))) throw new Error("图像格式不符");
  const image = sharp(bytes, { limitInputPixels: 24_000_000, failOn: "warning" });
  const info = await image.metadata();
  if ("image/" + info.format !== mime || (info.pages ?? 1) !== 1 || info.width > 12000 || info.height > 12000) {
    throw new Error("图像尺寸或页数超限");
  }
  image.rotate().timeout({ seconds: 5 });
  return (mime === "image/png" ? image.png() : image.jpeg({ quality: 95 })).toBuffer();
}

/** 解析器只读依赖和标准输入。校验超时、输出超限或进程异常时不得保存任何片段。 */
async function cleanDocument(extension: string, bytes: Buffer, signal: AbortSignal): Promise<Buffer> {
  const task = promisify(execFile)(process.execPath, [
    "--max-old-space-size=192", "--permission", "--allow-fs-read=" + join(process.cwd(), "node_modules"),
    "--allow-fs-read=" + join(process.cwd(), "package.json"), join(process.cwd(), "scripts/b1-worker/validate-product.mts"), extension,
  ], { encoding: "buffer", signal, timeout: 12000, maxBuffer: workspaceFileLimit, killSignal: "SIGKILL", env: { NODE_ENV: "production" } });
  task.child.stdin?.on("error",
    /** 对端提前退出时中断未完成的传输，不回显资料内容。 */
    (): void => { task.child.kill("SIGKILL"); },
  );
  task.child.stdin?.end(bytes);
  return (await task).stdout;
}

/** 标题不得指向路径或伪装后缀。类型、格式和读写预算均由工作台核对，不采信沙箱自报结果。 */
export async function prepareProduct(title: string, bytes: Buffer, signal: AbortSignal): Promise<Product> {
  signal.throwIfAborted();
  const extension = extname(title).toLowerCase();
  const mime = workspaceMimes[extension];
  if (!mime || !productName.safeParse(title).success) {
    throw new ShopError(422, "请用简短的普通文件名，支持 PNG、JPEG、XLSX、DOCX、PPTX、PDF、CSV 和 TXT。");
  }
  if (!bytes.length || bytes.length > workspaceFileLimit) throw new ShopError(413, "请交付非空且不超过 16 MiB 的文件。");
  let data: Buffer;
  try {
    data = mime.startsWith("image/") ? await cleanImage(bytes, mime) : await cleanDocument(extension, bytes, signal);
  } catch {
    signal.throwIfAborted();
    throw new ShopError(422, mime.startsWith("image/")
      ? "请生成真实的单帧 PNG 或 JPEG，长宽均不超过 12000，像素总量不超过 2400 万。"
      : "成果未通过静态文件检查。请核对格式并移除公式、宏、脚本和外链，文本和 CSV 请用 UTF-8。");
  }
  signal.throwIfAborted();
  if (!data.length || data.length > workspaceFileLimit) throw new ShopError(413, "成果处理后为空或超过 16 MiB，请拆分后重新生成。");
  return { title, mime, bytes: data };
}
