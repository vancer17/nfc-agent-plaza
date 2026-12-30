/**
 * B1 表格子进程入口。只访问本次任务的固定临时文件，正常结果和可纠正错误均用一条 JSON 返回，
 * 不把第三方异常、原始表格或路径写入标准输出。
 */
import { readFile } from "node:fs/promises";
import { DatasetError, datasetJobSchema } from "./dataset-schema.ts";

/** 从独立目录读取一次工作任务。按操作加载解析器或查询引擎，不向子进程注入商户信息或模型密钥。 */
async function execute(): Promise<object> {
  const job = datasetJobSchema.parse(JSON.parse(await readFile("job.json", "utf8")));
  const bytes = await readFile("source");
  if (job.kind === "parse") {
    const { parseSheets } = await import("./dataset-parse.ts");
    try { return { sheets: await parseSheets(bytes, job.format, job.preview) }; }
    catch (error) {
      if (error instanceof DatasetError) throw error;
      throw new DatasetError("无法解析表格，请检查 CSV 的编码和行列格式或 Excel 文件完整性。");
    }
  }
  const { analyzeDataset } = await import("./dataset-analysis.ts");
  return { result: await analyzeDataset(bytes, job.kind, job.input, job.windows) };
}

try {
  process.stdout.write(JSON.stringify(await execute()));
} catch (error) {
  if (error instanceof DatasetError) process.stdout.write(JSON.stringify({ status: error.status, message: error.message }));
  else process.exitCode = 1;
}
