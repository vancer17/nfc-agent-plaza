/**
 * 单镜标定的同源正式账号入口。不接受现场配对码或媒体票据，不读取摄像头地址。
 * 草稿校验和发布只交给部署好的本机控制器，边缘进程按版本独立读取并核准服务端数据。
 */
import { NextResponse } from "next/server";
import { calibrationCommand, type CalibrationStatus, type Job } from "@/domain/calibration";
import { confirmPassword } from "@/server/account/credentials";
import { localAccounts, readToken } from "@/server/account/session";
import { monitorConfig } from "@/server/monitor/access";
import { calibrationEnabled, calibrationEvents, calibrationRequest } from "@/server/monitor/calibration-bridge";
import {
  acknowledgePublication, calibrationTask, listCalibrationTasks, releaseReservation,
  reservePublication, writeCalibration, type Caller, type TaskCommand, type TaskSnapshot,
} from "@/server/monitor/calibration-store";
import { boundedBody, RequestError } from "@/server/request";

export const runtime = "nodejs";

/** 恢复快照不依赖播放服务。只有边缘确认从未入队且已过等待期，才允许重新编辑。 */
async function status(
  caller: Caller, command: Extract<TaskCommand, { op: "status" }>, current: TaskSnapshot,
): Promise<CalibrationStatus> {
  if (!current.key) return { ...current.task, draft: current.draft, job: null };
  const { session, key } = current;
  let job: Job | null = null;
  try {
    job = await calibrationRequest({ op: "job", session, key, task: command.task });
    if (job.id !== key) throw new RequestError(409, "发布回执与当前任务不符。");
    if (!current.finished) acknowledgePublication(caller, command, job);
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 404) throw error;
    if (!releaseReservation(caller, command, key, false))
      throw new RequestError(503, "正在核实发布回执，请稍后重试。");
  }
  const latest = calibrationTask(caller, command);
  if (latest.key !== (job?.id ?? null)) throw new RequestError(409, "发布任务已更改，请刷新。");
  return { ...latest.task, draft: latest.draft, job };
}

/** 每次核准重新校验管理员本人密码。密码和会话凭据都不能进入边缘命令。 */
async function publish(caller: Caller, command: Extract<TaskCommand, { op: "publish" }>): Promise<Job> {
  await confirmPassword(caller.token, command.currentPassword, true);
  const { task, key, digest, version, base, frameRef } = command;
  const { session, existing } = reservePublication(caller, command);
  let job: Job;
  try {
    job = existing ? await calibrationRequest({ op: "job", session, task, key }) :
      await calibrationRequest({ op: "publish", session, task, key, digest, version, base, frameRef });
  } catch (error) {
    // 无法核实是否入队时保留锁，防止重试导致双重发布。
    if (!existing && error instanceof RequestError && [400, 403, 404, 409, 422, 423].includes(error.status))
      releaseReservation(caller, command, key, true);
    throw error;
  }
  acknowledgePublication(caller, command, job);
  return job;
}

/** 阶段变化逐次复核当前任务和授权。保活不触库，终态确认沿用短请求的幂等事务。 */
function subscribe(
  caller: Caller, command: Extract<TaskCommand, { op: "watch" }>, current: TaskSnapshot, signal: AbortSignal,
): ReadableStream<Uint8Array> {
  const { source } = command;
  if ("key" in source && source.key !== current.key) throw new RequestError(409, "当前发布任务已变化，请刷新。");
  const abort = new AbortController();
  const events = calibrationEvents(command, current.session, AbortSignal.any([signal, abort.signal]));
  const encoder = new TextEncoder();
  return new ReadableStream({
    /** 下游需要下一行时再读取，慢连接不构建无界队列。 */
    async pull(controller): Promise<void> {
      try {
        const event = await events.next();
        if (event.done) return controller.close();
        const data = event.value;
        if (data === null) return controller.enqueue(encoder.encode("\n"));
        if ("id" in data) {
          if (!("key" in source) || data.id !== source.key) throw new RequestError(409, "发布回执与任务不符。");
          acknowledgePublication(caller, command, data);
        } else calibrationTask(caller, command);
        controller.enqueue(encoder.encode(JSON.stringify({ data }) + "\n"));
      } catch (cause) {
        abort.abort();
        await events.return(undefined);
        if (signal.aborted) return;
        const failure = cause instanceof RequestError ? cause : new RequestError(503, "暂时无法核实标定任务。");
        controller.enqueue(encoder.encode(JSON.stringify({ status: failure.status, error: failure.message }) + "\n"));
        controller.close();
      }
    },
    /** 页面离开时立刻关闭本机连接，服务端已受理的发布继续执行。 */
    async cancel(): Promise<void> {
      abort.abort();
      await events.return(undefined);
    },
  });
}

/** 限制草稿体积，拒绝跨站、查询串和旧终端。每个异步响应都须再次通过原任务授权。 */
async function handle(request: Request): Promise<unknown> {
  if (!localAccounts()) throw new RequestError(404, "本机未启用正式账户。");
  if (!monitorConfig()) throw new RequestError(503, "未配置受信站点。");
  const token = readToken(request);
  if (!token) throw new RequestError(401, "请先登录工作台。");
  if (request.headers.has("sec-fetch-site") && request.headers.get("sec-fetch-site") !== "same-origin")
    throw new RequestError(403, "请从当前工作台访问。");
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json" || new URL(request.url).search)
    throw new RequestError(400, "请检查标定请求格式。");
  const parsed = calibrationCommand.safeParse(JSON.parse((await boundedBody(request, 192 * 1024)).toString("utf8")));
  if (!parsed.success) throw new RequestError(400, "请核对任务、坐标、区域和版本信息。");
  const command = parsed.data;
  const caller = { token, shop: command.shop, marker: request.headers.get("X-Preview-Session") };
  if (command.op === "list") return listCalibrationTasks(caller, calibrationEnabled());
  const current = calibrationTask(caller, command);
  const { session } = current;
  const { task } = command;
  if (command.op === "status") return status(caller, command, current);
  if (command.op === "watch") return subscribe(caller, command, current, request.signal);
  if (command.op === "overlay") {
    if (!current.draft || current.task.maintenance) throw new RequestError(409, "当前无法对照草稿。");
    const { version } = await calibrationRequest({
      op: "overlay", session, task, version: command.version, base: current.draft.base,
    });
    const latest = calibrationTask(caller, command);
    if (!latest.draft || latest.task.maintenance || latest.draft.base !== current.draft.base)
      throw new RequestError(409, "机位或草稿已变化。");
    const { geometry: { door, zones }, submitted, names } = latest.draft;
    return {
      version, submitted, door: door && { line: door.line, outside: door.outside, inside: door.inside },
      zones: zones.map(/** 仅使用本次草稿的显示名。 */ (zone) => ({
        ...zone, name: Object.hasOwn(names, zone.key) ? names[zone.key] : undefined,
      })),
    };
  }
  if (command.op === "frame" || command.op === "check") {
    const data = command.op === "frame" ? await calibrationRequest({ op: "frame", session, task }) :
      await calibrationRequest({ op: "check", session, task, frameRef: command.frameRef });
    calibrationTask(caller, command);
    return data;
  }
  if (command.op === "publish") return publish(caller, command);
  const { version, base, frameRef } = command;
  if (command.op === "save") {
    if (Object.keys(command.names).length > 17) throw new RequestError(400, "统计项名称数量超限。");
    try {
      await calibrationRequest({ op: "check", session, task, frameRef, base });
    } catch (error) {
      // 断线时允许续存已经核验过基础版本的草稿，不能改换依据、提升授权或跳过发布前复核。
      if (!(error instanceof RequestError) || error.status !== 503 || current.draft?.base !== base) throw error;
    }
    return writeCalibration(caller, command);
  }
  const result = await calibrationRequest({ op: "validate", session, task, frameRef, version, base });
  if (command.op === "submit") {
    if (!result.changed || command.digest !== result.digest)
      throw new RequestError(409, "标定未变化或预检结果已失效，请重新核对。");
    return writeCalibration(caller, command);
  }
  calibrationTask(caller, command);
  return result;
}

/** 不缓存任何响应。内部数据库、运行路径、校验堆栈与请求正文不返回客户端。 */
export async function POST(request: Request): Promise<Response> {
  const headers = {
    "Cache-Control": "private, no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  };
  try {
    const data = await handle(request);
    if (data instanceof ReadableStream) return new Response(data, { headers: {
      ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no",
      "Cache-Control": "private, no-store, no-transform",
    } });
    return NextResponse.json({ data }, { headers });
  } catch (error) {
    if (error instanceof RequestError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "标定数据格式错误。" }, { status: 400, headers });
    console.error("[标定任务] 无法完成请求", error instanceof Error ? error.name : "unknown");
    return NextResponse.json({ error: "暂时无法核实标定任务，请稍后重试。" }, { status: 503, headers });
  }
}
