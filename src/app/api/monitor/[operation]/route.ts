/** 单店监控 HTTP 边界。本地账户与登记通道求交集，安装任务独立配对。 */
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { cameraAccess, can, type AccountIdentity } from "@/domain/account";
import { type DeviceAction, channelId, deviceAction, deviceCode, deviceLabel, deviceRevision, heatMetric, heatPeriod, monitorVersion } from "@/domain/monitor";
import { legacyOwner } from "@/server/account/legacy";
import { localAccounts, recordAction, requireAccount } from "@/server/account/session";
import {
  accountPreview,
  endSession,
  previewValid,
  loadLabels,
  monitorConfig,
  redeem,
  saveLabels,
  sessionFor,
  type MonitorConfig,
  type MonitorSession,
} from "@/server/monitor/access";
import { frameCursor, readBridge } from "@/server/monitor/bridge";
import { boundedBody, RequestError } from "@/server/request";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const store = z.object({ shop: z.string().regex(/^[A-Za-z0-9_-]{1,90}$/) }).strict();
const channel = store.extend({ channel: channelId, version: monitorVersion });
const preview = channel.extend({ after: frameCursor.or(z.literal("")) });
const tracking = channel.extend({ control: z.string().regex(/^[A-Za-z0-9_-]{32}$/), stream: z.string().uuid() });
const heat = channel.extend({ metric: heatMetric, period: heatPeriod });
const pairing = store.extend({ code: z.string().trim().min(1).max(64) });
const operationInput = channel.extend({
  revision: deviceRevision,
  action: deviceAction,
  code: deviceCode.optional(),
});
const devices = deviceLabel.array().min(1).max(64);
const preferences = store.extend({ devices });
const expired = "请重新配对后查看该门店。";

/** 审计记录只包含明确的业务动作与门店通道编号。 */
const auditActions: Record<DeviceAction, string> = {
  /** 新增或更换来源。 */
  activate: "接入监控设备",
  /** 从停用状态恢复采集。 */
  enable: "启用监控设备",
  /** 停止当前通道的采集。 */
  disable: "停用监控设备",
  /** 重新建立采集连接。 */
  reconnect: "重连监控设备",
  /** 解除来源绑定。 */
  remove: "移除监控设备",
  /** 恢复当前机位的客流分析。 */
  analyze: "启用客流分析",
  /** 暂停分析，保留实时画面。 */
  pause: "暂停客流分析",
};

/** 限制同源和受信入口。反向代理必须保留外部 Host 并只在指定可信入口转发。 */
function checkOrigin(request: NextRequest, config: MonitorConfig): void {
  const origin = request.headers.get("origin"),
    site = request.headers.get("sec-fetch-site");
  if (
    request.headers.get("host") !== new URL(config.origin).host ||
    (site && site !== "same-origin") ||
    (origin && origin !== config.origin) ||
    (request.method === "POST" &&
      (origin !== config.origin ||
        request.headers.get("content-type")?.split(";")[0].trim() !== "application/json"))
  ) {
    throw new RequestError(403, "请从可信的工作台入口访问监控。");
  }
}

/** 写入短时、不可供脚本读取的站点专属配对 Cookie。 */
function cookie(config: MonitorConfig, name: string, token: string, expires: number): Response {
  const response = new NextResponse(null, { status: 204 });
  response.cookies.set(name, token, {
    httpOnly: true,
    sameSite: "strict",
    secure: config.secure,
    path: "/",
    expires: new Date(expires),
  });
  return response;
}

/** 限制字段、重复参数及请求体大小，凭据只接受 JSON 请求体。 */
async function payload(request: NextRequest): Promise<unknown> {
  const params = request.nextUrl.searchParams;
  if (request.method === "GET") {
    if (new Set(params.keys()).size !== params.size) throw new RequestError(400, "请求参数重复。");
    return Object.fromEntries(params);
  }
  if (params.size) throw new RequestError(400, "请检查请求参数。");
  return JSON.parse((await boundedBody(request, 32768)).toString("utf8"));
}

/** 异步读取边缘结果后在交付前复核会话，撤销和到期同样影响在途请求。 */
function requireSession(config: MonitorConfig, token: string, shop: string): MonitorSession {
  const scope = sessionFor(config, token, shop);
  if (!scope) throw new RequestError(401, expired);
  return scope;
}

/** 终端标记只用于拦截换号前的迟到请求。实际身份始终取自 HttpOnly 会话。 */
function accountScope(
  request: NextRequest, config: MonitorConfig, shop: string, account: AccountIdentity,
): MonitorSession {
  const marker = request.headers.get("X-Preview-Session");
  if (marker !== null && marker !== account.sessionId) throw new RequestError(401, "登录状态已变化。");
  if (!can(account, "monitor.view", shop)) throw new RequestError(403, "没有该门店的监控权限。");
  requireOwnedShop(account.owner, shop);
  const scope = accountPreview(config, shop, {
    userId: account.userId,
    sessionId: account.sessionId,
    channels: cameraAccess(account, shop),
    heat: can(account, "monitor.heatmap", shop),
    analyze: can(account, "monitor.analysis.view", shop),
    manage: can(account, "monitor.device.edit", shop),
    actions: deviceAction.options.filter(/** 确保移除、启停和客流分析彼此独立。 */ (action): boolean => {
      if (action === "remove") return can(account, "monitor.device.remove", shop);
      if (action === "analyze" || action === "pause") return can(account, "monitor.analysis.manage", shop);
      return can(account, "monitor.device.operate", shop);
    }),
  });
  if (!scope) throw new RequestError(403, "当前账号没有获准监控的设备。");
  return scope;
}

/** 按授权过滤目录后再合并人工标签；移动设备或改组不改动算法数据。 */
async function directory(config: MonitorConfig, scope: MonitorSession, signal: AbortSignal, proof?: string) {
  const data = await readBridge(scope, { op: "list", proof, store: proof && scope.account ? scope.shop : undefined }, signal);
  if (data.kind !== "list") throw new RequestError(503, "设备目录不可用。");
  const labels = deviceLabel.array().parse(loadLabels(config, scope));
  const ids = new Map(
    data.channels.map(
      /** 维持网关缺省顺序。 */
      (item) => {
        const { device } = item;
        const operate = !!scope.operate && !!proof && (!!scope.account || scope.manage);
        return [item.id, {
          ...item, group: "", heatmap: scope.heat && item.heatmap,
          device: device && { ...device, operate, actions: operate ? scope.account?.actions : undefined, revision: operate ? device.revision : undefined },
        }] as const;
      },
    ),
  );
  const ordered = [];
  for (const row of labels) {
    const item = ids.get(row.id);
    if (item) {
      ordered.push({ ...item, ...row });
      ids.delete(row.id);
    }
  }
  return [...ordered, ...ids.values()];
}

/** 分派门店操作，浏览器不可指定来源路径、地址或上传设备凭据。 */
async function handle(request: NextRequest, operation: string): Promise<Response> {
  const config = monitorConfig();
  if (!config) throw new RequestError(503, "门店尚未配置受控预览。");
  checkOrigin(request, config);
  const install = operation.startsWith("install-");
  if (install) {
    operation = operation.slice("install-".length);
    if (!["pair", "logout", "frame", "channels"].includes(operation))
      throw new RequestError(403, "取景任务仅供预览。");
  }
  const account = !install && localAccounts() ? requireAccount(request) : undefined;
  if (account && (operation === "pair" || operation === "logout")) {
    throw new RequestError(403, "请使用工作台账号管理监控访问。");
  }
  const name =
    (config.secure ? "__Host-" : "") +
    (install ? "plazaInstaller" : "plazaMonitor") +
    (config.secure ? "" : "Local");
  const token = account ? "" : request.cookies.get(name)?.value ?? "";
  const input = await payload(request);
  if (operation === "logout" && request.method === "POST") {
    const result = endSession(config, token, install, install ? undefined : store.parse(input).shop);
    if (result === "changed") throw new RequestError(409, "本浏览器的监控授权已切换门店，请重新确认。");
    // 已过期、已撤销或没有令牌的商家请求只确认结束，避免迟到的清除指令覆盖新配对。
    if (!install && result === "absent") return new Response(null, { status: 204 });
    return cookie(config, name, "", 0);
  }
  const { shop } = store.strip().parse(input);
  const owner = account?.owner ?? legacyOwner();
  if (operation === "pair" && request.method === "POST") {
    const { code } = pairing.parse(input);
    if (!install) requireOwnedShop(owner, shop);
    const session = redeem(config, shop, code, install);
    if (!session) throw new RequestError(401, "配对码无效、已使用或已过期，请核对所选门店。");
    if (install) requireOwnedShop(owner, shop);
    endSession(config, token, install);
    console.info("[监控] 单店配对成功");
    return cookie(config, name, session.token, session.expires);
  }
  const scope = account ? accountScope(request, config, shop, account) : requireSession(config, token, shop);
  if (scope.install !== install) throw new RequestError(403, "当前配对不适用于此入口。");
  const legacyShop = !account ? requireOwnedShop(owner, shop) : undefined;
  /** 避免网络在途结果送往已撤权或更换站点绑定的终端。 */
  const confirm = (): void => {
    if (scope.account) {
      if (!previewValid(config, scope)) {
        requireAccount(request);
        throw new RequestError(403, "监控授权已变更。");
      }
    } else requireSession(config, token, shop);
  };
  const stream = !install && process.env.MONITOR_STREAM === "1";
  const proof = stream ? scope.account?.proof ?? createHash("sha256").update(token).digest("hex") : undefined;
  if (operation === "tracks" && request.method === "POST") {
    if (!proof || !scope.account?.analyze) throw new RequestError(403, "无权查看跟踪框。");
    const { channel, version, control, stream } = tracking.parse(input);
    const result = await readBridge(scope, { op: "tracks", proof, channel, version, control, stream }, request.signal);
    confirm();
    if (result.kind === "unchanged") return new Response(null, { status: 204 });
    if (result.kind === "tracks") return Response.json(result.tracks);
    throw new RequestError(503, "跟踪结果暂不可用。");
  }
  if (operation === "ticket" && request.method === "POST" && proof) {
    store.parse(input);
    const data = await readBridge(scope, { op: "ticket", proof, store: shop }, request.signal);
    confirm();
    if (data.kind !== "ticket") throw new RequestError(503, "暂时无法连接实时预览。");
    return Response.json({ ticket: data.ticket });
  }
  if (operation === "device" && request.method === "POST") {
    if (!proof || !scope.operate) throw new RequestError(403, "当前授权不可操作设备。");
    const { channel, version, revision, action, code } = operationInput.parse(input);
    if (scope.account && !scope.account.actions.includes(action))
      throw new RequestError(403, "当前授权不允许该操作。");
    if ((action === "activate") !== !!code) throw new RequestError(400, "请核对接入码。");
    await readBridge(scope, { op: "device", proof, store: shop, channel, version, revision, action, code }, request.signal);
    confirm();
    if (account) recordAction(account, auditActions[action], shop + "/" + channel);
    return new Response(null, { status: 204 });
  }
  if (operation === "labels" && request.method === "POST") {
    if (!scope.manage) throw new RequestError(403, "当前授权不可编辑设备。");
    const submitted = preferences.parse(input).devices;
    const visible = await directory(config, scope, request.signal);
    const allowed = new Set(
      visible.map(
        /** 只有本次可见的设备可改名。 */
        (item) => item.id,
      ),
    );
    for (const row of submitted) if (!allowed.delete(row.id)) throw new RequestError(409, "设备清单已变化。");
    if (allowed.size) throw new RequestError(409, "请先刷新设备清单。");
    if (!saveLabels(config, token, scope, submitted)) throw new RequestError(401, account ? "监控授权已失效。" : expired);
    if (account) recordAction(account, "修改监控设备标签", shop);
    return new Response(null, { status: 204 });
  }
  if (request.method !== "GET") throw new RequestError(405, "请求方法无效。");
  if (operation === "channels") {
    store.parse(input);
    const channels = await directory(config, scope, request.signal, proof);
    confirm();
    return Response.json({
      channels, canManage: scope.manage || !!(scope.account && scope.operate && stream),
      canOverlay: account ? true : undefined, canAnalyze: scope.account?.analyze,
      canEdit: account ? scope.manage : undefined, expiresAt: scope.expiresAt, stream,
      installShopName: install ? legacyShop?.merchant.name : undefined,
    });
  }
  if (operation === "overlay") {
    const { channel: key, version } = channel.parse(input);
    const result = await readBridge(scope, { op: "overlay", channel: key, version }, request.signal);
    confirm();
    if (result.kind === "overlay") return Response.json(result.overlay);
    throw new RequestError(503, "标线暂不可用。");
  }
  if (operation === "frame" || operation === "analysis") {
    const { channel, version, after } = preview.parse(input);
    const result = await readBridge(scope, { op: operation, channel, version, after }, request.signal);
    confirm();
    if (result.kind === "unchanged") return new Response(null, { status: 204 });
    if (result.kind !== "frame") throw new RequestError(503, "画面暂不可用。");
    const { cursor, ageMs, width, height } = result.info;
    return new Response(new Uint8Array(result.image), {
      headers: {
        "Content-Type": "image/jpeg",
        ...("boxes" in result.info && result.info.boxes ? { "X-Analysis-Boxes": JSON.stringify(result.info.boxes) } : {}),
        ...("analysisVersion" in result.info && result.info.analysisVersion === 2 && "tracking" in result.info
          ? { "X-Analysis-Version": "2", "X-Analysis-Tracking": JSON.stringify(result.info.tracking) } : {}),
        "X-Frame-Cursor": cursor,
        "X-Frame-Age": String(ageMs),
        "X-Source-Width": String(width),
        "X-Source-Height": String(height),
      },
    });
  }
  if (operation === "heat") {
    const { channel, version, metric, period } = heat.parse(input);
    const result = await readBridge(scope, { op: "heat", channel, version, metric, period }, request.signal);
    confirm();
    if (result.kind === "heat") return Response.json(result.heat);
  }
  throw new RequestError(404, "未找到该监控操作。");
}

/** 统一监控请求的敏感信息边界，包括失败与未更新响应。 */
async function endpoint(
  request: NextRequest,
  context: { params: Promise<{ operation: string }> },
): Promise<Response> {
  let response: Response;
  try {
    response = await handle(request, (await context.params).operation);
  } catch (error) {
    const invalid = error instanceof z.ZodError || error instanceof SyntaxError;
    if (error instanceof RequestError)
      response = Response.json({ error: error.message }, { status: error.status });
    else {
      if (!invalid) console.error("[监控] 本机预览异常", error instanceof Error ? error.name : "unknown");
      response = Response.json(
        { error: invalid ? "请检查监控参数。" : "监控服务暂不可用。" },
        { status: invalid ? 400 : 503 },
      );
    }
  }
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Cross-Origin-Resource-Policy", "same-origin");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Vary", "Cookie");
  return response;
}
export { endpoint as GET, endpoint as POST };
