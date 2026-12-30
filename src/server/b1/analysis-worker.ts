/** B1 独立分析工具。Worker 按轮取件，子进程只能读到编号文件，不继承凭证、运行时状态、网络或业务目录。 */
import { execFile, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { exportTable, analysisInput, type AnalysisCommand, type analysisResult } from "../../domain/b1/analysis.ts";
import { executionLimits, storeToolHeader } from "../../domain/b1/execution.ts";
import { workspaceFileLimit } from "../../domain/b1/workspace.ts";
import { boundedBody } from "../request.ts";
import type { ToolReply } from "./app-server-protocol.ts";

/** 独立注册到原生工具循环，不将工作台的下载接口、调用签名或沙箱路径作为可选参数。 */
export const analysisTool = {
  name: "analyze_files",
  description: "在一次性离线沙箱执行 Python 3，适合跨文件、复杂工作簿、原始结构、长文档或数值计算。"+
    "预置 files 是按 fileIds 排列的只读路径字符串列表，files[0] 为首份。必须直接使用这些变量，例如 pd.read_excel(files[0], sheet_name=None)，文件名、编号或 /tmp 路径均不可用。图片使用获准的视觉输入，旧 DOC/PPT 先用资料阅读工具。"+
    "可用 pandas、openpyxl、xlrd、docx、pptx、PyPDF2、PIL、sqlite3（内存 SQL）。不联网、不安装、不执行附件或宏。"+
    "仅用户要求导出或作图时设置 outputName 并用 export_rows(rows) 交付含表头的等宽二维列表，限普通值、8192数据行、40列、32768单元格、512KiB。"+
    "趋势图 .png 限两列（标签和数字）、2至80个点，同时生成源数据 .xlsx。不写文件、不要另给链接，成功后界面展示成果卡。"+
    "请按实际结构编写程序并 print 精简结果和位置，避免输出顾客明细。失败可调整代码、编码或缩小范围重试。",
  inputSchema: z.toJSONSchema(analysisInput, { target: "draft-7" }),
};

/** 沙箱只返回有限的诊断或标准输出。 */
type Result = z.infer<typeof analysisResult>;

/** 每次独立启动并清空环境。只读根加独立限额内存盘，停止时强制销毁整个进程命名空间。 */
export function computeIsolated(directory: string, code: string, signal: AbortSignal, outputName?: string): Promise<Result> {
  const args = [
    "--unshare-all", "--die-with-parent", "--new-session",
    "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/usr/share", "/usr/share",
    "--ro-bind-try", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind", "/usr/bin/python3", "/usr/bin/python3",
    "--ro-bind", "/etc/alternatives", "/etc/alternatives", "--ro-bind", "/etc/ld.so.cache", "/etc/ld.so.cache",
    "--ro-bind", "/dev/null", "/dev/null", "--ro-bind", "/dev/urandom", "/dev/urandom",
    "--ro-bind", resolve("scripts/b1-worker/analysis.py"), "/analysis.py",
    "--ro-bind", directory, "/input", "--size", "33554432", "--tmpfs", "/tmp", "--chdir", "/tmp", "--remount-ro", "/",
    "--", "/usr/bin/python3", "-I", "-B", "/analysis.py",
  ];
  return new Promise(
    /** 子进程所有回执和内存均有上限。异常只取程序内错误，不将宿主路径、启动参数或调用栈返回给模型。 */
    (done: (result: Result) => void): void => {
      const child = execFile("/usr/bin/bwrap", args, {
        env: { NODE_ENV: "production", LANG: "C.UTF-8", HOME: "/tmp", TZ: "Asia/Shanghai", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1" },
        timeout: 30000, signal, killSignal: "SIGKILL", maxBuffer: outputName ? 512 * 1024 : 24 * 1024, encoding: "utf8",
      },
      /** 只向模型返回能用于修正下一次计算的有限结果。 */
      (error: ExecFileException | null, stdout: string, stderr: string): void => {
        let artifact: Result["artifact"];
        if (!error && outputName) {
          const frame = /\n\x1e([^\n]+)\n/.exec(stdout);
          try {
            if (!frame) throw new Error("未提交数据");
            artifact = { name: outputName, rows: exportTable.parse(JSON.parse(frame[1])) };
            stdout = stdout.slice(0, frame.index) + stdout.slice(frame.index + frame[0].length);
          } catch {
            return done({ ok: false, output: "请用 export_rows 提交含表头、等宽且在限制内的二维列表，日期请转为文本。" });
          }
        }
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || stdout.length > 16000 ||
            Buffer.byteLength(JSON.stringify(stdout)) > executionLimits.receiptBytes - 2048) {
          done({ ok: false, output: "输出超过限制，请缩小读取范围并只打印必要的汇总。" });
        } else if (error) {
          const reason = stderr.startsWith("Traceback") ? stderr.trim().slice(-1400) : "执行未完成，请检查资源上限或更换读取方式。";
          done({ ok: false, output: reason + "\n原件请通过 files[0] 等只读路径变量读取。先 print(files) 核对顺序，修正后重试。" });
        } else done({ ok: true, output: stdout.trim(), artifact });
      });
      // 启动失败或被停止时管道可能比回调更早关闭，统一由进程回调处理错误。
      child.stdin?.on("error",
        /** 已结束的子进程不再接收程序。 */
        (): void => { child.stdin?.destroy(); },
      );
      child.stdin?.end(code);
    },
  );
}

/** 先验权和预留本轮额度，再按顺序取回有限字节，结算成功才向模型交付程序输出。 */
export async function analyzeFiles(
  config: { origin: string; token: string }, access: string, callId: string, args: unknown, signal: AbortSignal,
): Promise<ToolReply> {
  const parsed = analysisInput.safeParse(args);
  if (!parsed.success) return { success: false, text: "请提供 fileIds 和独立的 Python 程序 code。" };
  const { code, fileIds } = parsed.data;
  const body = JSON.stringify(parsed.data);
  const bytes = Buffer.byteLength(body);
  if (bytes > executionLimits.toolInputBytes) return { success: false, text: "请缩短程序并分次计算。" };
  const digest = createHash("sha256").update(body).digest("hex");
  const active = AbortSignal.any([signal, AbortSignal.timeout(85000)]);
  /** 不接受模型指定的目标地址或请求头，也不跟随重定向。 */
  async function send(action: AnalysisCommand["action"]): Promise<Response> {
    const request: AnalysisCommand = { callId, fileIds, digest, bytes, action };
    const response = await fetch(config.origin + "/api/internal/b1/analysis", {
      method: "POST", redirect: "error", signal: active, body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json", [storeToolHeader]: access },
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("计算请求被拒绝");
    }
    return response;
  }
  try {
    await send({ op: "start" });
    const directory = await mkdtemp("/tmp/b1-analysis-");
    let result: Result;
    try {
      for (let index = 0; index < fileIds.length; index++) {
        const response = await send({ op: "read", index });
        const extension = z.string().regex(/^\.[a-z0-9]{1,8}$/).parse(response.headers.get("X-File-Extension"));
        await writeFile(resolve(directory, String(index + 1) + extension), await boundedBody(response, workspaceFileLimit),
          { flag: "wx", mode: 0o400, signal: active });
      }
      result = await computeIsolated(directory, code, active, parsed.data.outputName);
    } catch {
      active.throwIfAborted();
      result = { ok: false, output: "未取得全部原件，请核对授权或分别读取。" };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const reply = await send({ op: "finish", result });
    const text = (await boundedBody(reply, executionLimits.receiptBytes)).toString("utf8");
    return { success: result.ok, text };
  } catch {
    signal.throwIfAborted();
    return { success: false, text: "本次计算未获准或未完成。请核对文件编号、类型、授权范围和可用额度。图片仅通过本轮视觉输入查看。" };
  }
}
