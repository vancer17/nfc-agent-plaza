/** 仅服务正式标定任务的本机命令与阶段订阅。凭据、候选配置及摄像头地址不经过本接口。 */
import "server-only";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  frameSchema, jobSchema, previewSchema, type CalibrationCommand, type CalibrationEvent,
} from "@/domain/calibration";
import { monitorVersion } from "@/domain/monitor";
import { RequestError } from "@/server/request";

const formats = {
  overlay: z.strictObject({ version: monitorVersion }),
  frame: frameSchema,
  check: z.object({ valid: z.literal(true) }),
  validate: previewSchema,
  publish: jobSchema,
  job: jobSchema,
};
type Operation = keyof typeof formats;
interface Message<K extends Operation> {
  op: K;
  session: string;
  task: string;
  key?: string;
  frameRef?: string;
  version?: number;
  base?: string;
  digest?: string;
}
const failure = z.object({ status: z.number().int(), error: z.string().max(240) });
/** 只接受明确的本机路径；读写目标由部署时指定。 */
export function calibrationEnabled(): boolean {
  const path = process.env.MONITOR_CALIBRATION_SOCKET;
  return !!path && isAbsolute(path) && Buffer.byteLength(path) <= 107;
}

/** 发布只入队。长任务不依赖 Web 超时，按同一任务标识查询最终回执。 */
export function calibrationRequest<K extends Operation>(command: Message<K>): Promise<z.output<(typeof formats)[K]>>;
/** 每个请求选择同名的响应校验器，拒绝未在工作台契约内登记的字段。 */
export async function calibrationRequest(command: Message<Operation>): Promise<z.output<(typeof formats)[Operation]>> {
  if (!calibrationEnabled()) throw new RequestError(503, "本机尚未配置标定服务。");
  const socket = createConnection({ path: process.env.MONITOR_CALIBRATION_SOCKET!, signal: AbortSignal.timeout(4500) });
  try {
    const packets: Buffer[] = [];
    let length = 0;
    socket.write(JSON.stringify(command) + "\n");
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk) || (length += chunk.length) > 1_200_000) throw new Error("标定响应超限");
      packets.push(chunk);
    }
    const body: unknown = JSON.parse(Buffer.concat(packets).toString("utf8"));
    checkFailure(body);
    return formats[command.op].parse(body);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, "无法核实标定服务，请稍后重试。");
  } finally {
    socket.destroy();
  }
}

/** 只公开控制器定义的业务错误，拒绝原始堆栈与本机连接错误。 */
function checkFailure(body: unknown): void {
  const problem = failure.safeParse(body);
  if (problem.success && [400,403,404,409,422,423,503].includes(problem.data.status))
    throw new RequestError(problem.data.status, problem.data.error);
}

/** 每次连接先取得当前快照。只解析完整有界行，断开浏览器或超时立即释放本机监听。 */
export async function* calibrationEvents(
  command: Extract<CalibrationCommand, { op: "watch" }>, session: string, signal: AbortSignal,
): AsyncGenerator<CalibrationEvent | null> {
  if (!calibrationEnabled()) throw new RequestError(503, "本机尚未配置标定服务。");
  const socket = createConnection({ path: process.env.MONITOR_CALIBRATION_SOCKET!, signal });
  const format = "key" in command.source ? jobSchema : formats.check;
  try {
    socket.on("timeout", /** 首包或保活失联，不回退定时查询。 */ (): void => { socket.destroy(); });
    socket.setTimeout(4500);
    socket.setEncoding("utf8");
    socket.write(JSON.stringify({ op: "watch", session, task: command.task, ...command.source }) + "\n");
    let pending = "";
    for await (const chunk of socket) {
      if (typeof chunk !== "string" || (pending += chunk).length > 16384) throw new Error("标定通知超限");
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        socket.setTimeout(35000);
        if (!line) {
          yield null;
          continue;
        }
        const value: unknown = JSON.parse(line);
        checkFailure(value);
        yield format.parse(value);
      }
    }
    if (pending) throw new Error("标定通知不完整");
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, "标定订阅已断开，请重新核实任务。");
  } finally {
    socket.destroy();
  }
}
