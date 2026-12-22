/** 工作台自动授权或独立监控配对的会话生命周期。浏览器只持有 HttpOnly 凭据，刷新从服务端确认权限。 */
"use client";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { ArrowRight, Cctv, LockKeyhole, Store } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useCallback, useTransition, type FormEvent, type JSX } from "react";
import type { z } from "zod";
import { monitorDirectory } from "@/domain/monitor";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { MERCHANT_ROUTES } from "@/components/merchant-shell/navigation-items";
import { MonitorHeader } from "./monitor-header";
import { MonitorWall } from "./monitor-wall";
import { PreviewActivity, PreviewContext } from "./preview-activity";
import styles from "./monitor-gate.module.css";

const InstallView = dynamic(
  /** 普通预览不加载现场维护面板。 */
  async () => (await import("./install-view")).InstallView,
);

/** 选店前后共享的显示数据，不含设备目录或配对信息。 */
export interface MonitorShop {
  id: string;
  name: string;
}

/** 选店页仅消费本标签页刚刚完成的退出提示，不能据此判断授权。 */
const logoutNotice = "monitor.logged-out-at";

/** 栏目无参入口只列出所属门店，单店授权和切换均在监控详情内完成。 */
export function MonitorSelection({ shops, authenticated }: { shops: MonitorShop[]; authenticated?: boolean }): JSX.Element {
  const [showNotice, setShowNotice] = useState(false);
  useEffect(
    /** 跳转完成后一次性消费短时提示，存储不可用不影响导航。 */
    () => {
      const timer = window.setTimeout(
        /** 仅保存注销时间，不在浏览器存储任何凭据或门店信息。 */
        (): void => {
          try {
            const age = Date.now() - Number(sessionStorage.getItem(logoutNotice));
            sessionStorage.removeItem(logoutNotice);
            if (age >= 0 && age < 10_000) setShowNotice(true);
          } catch { /* 禁用标签页存储时省略提示。 */ }
        },
        0,
      );
      /** 取消已离开页面的提示。 */
      return (): void => window.clearTimeout(timer);
    },
    [],
  );
  return (
    <div className="b-workspace-page">
      <MerchantPageHeader title="门店监控" />
      <section className={styles.selection}>
        <h2>{shops.length ? "选择要查看的门店" : authenticated ? "暂无可查看的监控设备" : "尚未登记门店"}</h2>
        {showNotice && <p role="status" className={styles.notice}>已结束本浏览器监控授权。</p>}
        {authenticated && !shops.length && <p>请联系管理员核对门店设备和通道权限。</p>}
        {!authenticated && !shops.length && <Link className={styles.row} href={MERCHANT_ROUTES.STORES}>
          前往门店管理<ArrowRight size={16} />
        </Link>}
        {shops.map(
          /** 只有明确选店后才检查设备授权。 */
          ({ id, name }): JSX.Element => (
            <Link key={id} className={styles.row}
              href={{ pathname: MERCHANT_ROUTES.MONITOR, query: { shop: id } }}>
              <Store size={18} /><span>{name}</span><ArrowRight size={16} />
            </Link>
          ),
        )}
      </section>
    </div>
  );
}

/** 单店授权状态。退出失败与普通离线分开，避免重试注销时重新发起预览。 */
type GateState =
  | { kind: "watch" | "calibrating"; directory: z.infer<typeof monitorDirectory>; ttl: number; checkedAt: number }
  | { kind: "check" | "locked" | "offline" | "exiting" | "logoutFailed"; message?: string };

/** 门店监控提供选店范围；现场任务没有商家导航和门店列表。 */
type MonitorGateProps = {
  shopId: string;
  shopName: string;
  enabled: boolean;
  sessionId?: string;
} & ({ install: true; shops?: never } | { install?: false; shops: MonitorShop[] });

/** 配对随页面取消。主动注销在离页时仍限时提交，完成后仅原页面可处理结果。 */
async function changeAccess(
  base: string,
  body: { shop: string; code?: string },
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(6000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  /** 等前一次写入 Cookie 的响应到达后再发送。排队和网络请求共用超时。 */
  function send(): Promise<Response> {
    return fetch(base + (body.code === undefined ? "logout" : "pair"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      keepalive: !signal,
      signal: deadline,
    });
  }
  // 同源标签共享授权。按入口区分商家与现场任务，跨店共用同一把锁。
  return navigator.locks
    ? navigator.locks.request("plaza-access:" + base, { signal: deadline }, send)
    : send();
}

/** 恢复或续租期间只对网络中断和临时服务异常做有限退避。权限拒绝立即交回会话层。 */
async function readDirectory(
  base: string, shop: string, signal: AbortSignal, retry: boolean, headers: Record<string, string>,
): Promise<{ response: Response; start: number }> {
  const url = base + "channels?" + new URLSearchParams({ shop });
  for (let attempt = 0; ; attempt++) {
    const start = performance.now();
    try {
      const response = await fetch(url, {
        headers,
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      });
      if (!retry || response.status < 500 || attempt === 2) return { response, start };
      await response.body?.cancel();
    } catch (error) {
      if (!retry || signal.aborted || attempt === 2) throw error;
    }
    await new Promise<void>(
      /** 切店、离页或撤权时同步取消重试。 */
      (resolve, reject): void => {
        signal.throwIfAborted();
        /** 取消尚未发出的请求。 */
        function cancel(): void {
          window.clearTimeout(timer);
          reject(signal.reason);
        }
        const timer = window.setTimeout(
          /** 到达退避时限，允许再次尝试。 */
          (): void => { signal.removeEventListener("abort", cancel); resolve(); },
          1000 * 2 ** attempt,
        );
        signal.addEventListener("abort", cancel, { once: true });
      },
    );
  }
}

/** 只在当前页面保留上次已确认的店铺，取消配对时仍由服务端核验原店。 */
export function MonitorGate(props: MonitorGateProps): JSX.Element {
  const router = useRouter();
  const [switching, startSwitch] = useTransition();
  const [destination, setDestination] = useState<{ target: string; source?: string }>();
  const { shopId, shops } = props;
  const previous = destination?.target === shopId
    ? shops?.find(/** 门店归属发生变化时丢弃原店。 */ (shop): boolean => shop.id === destination.source)
    : undefined;

  /** 先卸载旧门店的订阅，保留工作台标题栏，在新页面完成归属校验后再挂载独立会话。 */
  function switchShop(target: string, source?: string): void {
    if (!shops?.some(/** 仅可导航到所属门店。 */ (shop): boolean => shop.id === target)) return;
    setDestination({ target, source: source === target ? undefined : source });
    startSwitch(
      /** 仅传递目的门店编号，原店和配对状态不写入 URL。 */
      (): void => router.replace(MERCHANT_ROUTES.MONITOR + "?" + new URLSearchParams({ shop: target }), { scroll: false }),
    );
  }

  if (switching && destination && shops) return (
    <div className="b-workspace-page">
      <MonitorHeader shopId={destination.target} shops={shops}
        onSwitch={/** 连续切店保留最初的已授权来源。 */ (id): void => switchShop(id, destination.source)} />
      <section className={styles.gate}><p role="status">正在切换门店…</p></section>
    </div>
  );
  return <MonitorSession key={(props.sessionId ?? "") + ":" + shopId} {...props} previous={previous} switchShop={switchShop} />;
}

/** 单店作用域随目标门店重建，避免旧请求、计时器和播放器跨店复用。 */
type SessionProps = MonitorGateProps & {
  previous?: MonitorShop;
  switchShop: (target: string, source?: string) => void;
};

/** 配对前只显示门店和解释文字。请求串行替换，旧会话不能恢复已清除的画面。 */
function MonitorSession({
  shopId,
  shopName,
  enabled,
  sessionId,
  install,
  shops,
  previous,
  switchShop,
}: SessionProps): JSX.Element {
  const { replace } = useRouter();
  const base = install ? "/api/monitor/install-" : "/api/monitor/";
  const [state, setState] = useState<GateState>({ kind: enabled ? "check" : "locked" });
  const [hasAccess, setHasAccess] = useState(false);
  const calibrating = useRef(false);
  const [activity] = useState(/** 每个商家门店单独管理页面可见性。 */ (): PreviewActivity => new PreviewActivity(sessionId));
  const origin = hasAccess ? undefined : previous;
  const current = useRef<AbortController | null>(null);
  const exiting = useRef(false);
  const expired = useCallback(
    /** 过期后移除播放器、在途请求和设备目录。 */
    (): void => {
      if (exiting.current) return;
      current.current?.abort();
      if (sessionId) {
        exiting.current = true;
        setState({ kind: "locked", message: "登录已失效，正在返回登录页…" });
        replace("/login?next=" + encodeURIComponent(MERCHANT_ROUTES.MONITOR + "?" + new URLSearchParams({ shop: shopId })));
      } else setState({ kind: "locked", message: "授权已结束，请重新配对。" });
    },
    [sessionId, replace, shopId],
  );
  const refresh = useCallback(
    /** 初次确认、定时验证及管理员修改标签后都读取授权过滤后的最新目录。 */
    async (reason?: "authorizationChanged" | "resume" | "renew"): Promise<void> => {
      if (exiting.current || calibrating.current) return;
      current.current?.abort();
      const controller = new AbortController();
      current.current = controller;
      try {
        const { response, start } = await readDirectory(base, shopId, controller.signal, reason === "resume" || reason === "renew", activity.headers);
        if (controller.signal.aborted) return;
        if (response.status === 423) {
          setState({ kind: "offline", message: "机位维护中。请在管理员核准新机位后重试。" });
          return;
        }
        if (sessionId && response.status === 401) return expired();
        if (sessionId && (response.status === 403 || response.status === 404)) {
          setState({ kind: "locked", message: "暂无该门店的监控权限，请联系管理员核对设备及通道。" });
          return;
        }
        if (response.status === 401 || response.status === 403) {
          setState({
            kind: "locked",
            message: reason === "authorizationChanged" ? "本浏览器的监控授权已切换到其他门店，原门店需重新配对。"
              : response.status === 403 ? "该入口或通道未获授权。" : undefined,
          });
          return;
        }
        if (!response.ok) throw new Error("无法读取目录");
        const directory = monitorDirectory.parse(await response.json());
        const server = Date.parse(response.headers.get("date") ?? "");
        const ttl =
          directory.expiresAt -
          (Number.isFinite(server) ? server + 1000 : Date.now()) -
          (performance.now() - start);
        if (!controller.signal.aborted) {
          if (ttl <= 0) expired();
          else {
            setHasAccess(true);
            setState({ kind: "watch", directory, ttl, checkedAt: Date.now() - (performance.now() - start) });
          }
        }
      } catch {
        if (!controller.signal.aborted)
          setState({ kind: "offline", message: "暂时无法连接监控服务，请检查边缘端后重试。" });
      }
    },
    [shopId, base, expired, activity, sessionId],
  );
  const watching = !install && state.kind === "watch";
  useLayoutEffect(
    /** 注册早于播放器订阅。页面回前台只允许一次当前店的目录复核。 */
    () => {
      if (!watching) return;
      return activity.attach(
        /** 复核期间保留视频墙状态，停止取票与媒体访问。 */
        (): void => { void refresh("resume"); },
        /** 停止在途续租，不影响主动注销。 */
        (): void => { if (!exiting.current) current.current?.abort(); },
      );
    },
    [activity, watching, refresh],
  );
  useLayoutEffect(
    /** 授权目录渲染后才通知播放器，避免复用旧的机位版本。 */
    (): void => { if (watching) activity.verified(state.checkedAt); },
    [activity, state, watching],
  );
  useEffect(
    /** 未启用预览时不发起任何设备请求。 */
    () => {
      const timer = enabled ? window.setTimeout(refresh, 0) : undefined;
      /** 换店与卸载均撤销在途请求。 */
      return () => {
        window.clearTimeout(timer);
        current.current?.abort();
      };
    },
    [enabled, refresh],
  );
  useEffect(
    /** 已挂起时停止续租，凭据自身的有效期独立生效。 */
    () => {
      if (state.kind !== "watch") return;
      const timer = window.setTimeout(
        /** 取景维持原校验策略，商家后台仅在宽限期内续租。 */
        (): void => {
          if (install) void refresh();
          else if (activity.canRenew()) void refresh("renew");
        },
        10000,
      );
      // 同一终端可能已在其他页面续期。工作台预览在前台复核当前有效期，后台恢复时统一复核。
      const expiration = window.setTimeout(
        /** 只有绝对截止的旧配对直接过期。 */
        (): void => {
          if (!sessionId) expired();
          else if (activity.canRenew()) void refresh("renew");
        },
        state.ttl,
      );
      /** 其他来源的刷新成功后替换倒计时。 */
      return () => {
        window.clearTimeout(timer);
        window.clearTimeout(expiration);
      };
    },
    [state, refresh, expired, activity, install, sessionId],
  );
  /** 仅在主动提交时读取配对码，成功后重新向服务端确认授权目录。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get("code") ?? "").trim();
    event.currentTarget.reset();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setState({ kind: "check" });
    try {
      const result = await changeAccess(base, { shop: shopId, code }, controller.signal);
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setState({
          kind: "locked",
          message: result.status === 401
            ? "配对码无效、已使用或已过期，请核对门店。"
            : "请核对可信站点和配对配置。",
        });
      } else {
        setHasAccess(true);
        await refresh();
      }
    } catch {
      if (!controller.signal.aborted) setState({ kind: "offline", message: "无法确认配对状态，请重试。" });
    }
  }
  /** 先卸载播放器并阻止刷新抢占注销请求。商家确认注销后回选店，安装任务留在原入口。 */
  async function logout(): Promise<void> {
    if (exiting.current && state.kind !== "logoutFailed") return;
    exiting.current = true;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setState({ kind: "exiting", message: install ? "正在结束配对…" : "正在退出监控…" });
    try {
      const result = await changeAccess(base, { shop: shopId });
      if (controller.signal.aborted) return;
      if (!install && result.status === 409) {
        exiting.current = false;
        setState({ kind: "check" });
        await refresh("authorizationChanged");
        return;
      }
      if (!result.ok) throw new Error("注销请求未成功");
    } catch {
      if (!controller.signal.aborted)
        setState({ kind: "logoutFailed", message: "无法确认授权是否已结束，请重试退出或联系管理员撤销授权。" });
      return;
    }
    if (install) {
      exiting.current = false;
      setState({ kind: "locked", message: "已结束配对。" });
      return;
    }
    try {
      sessionStorage.setItem(logoutNotice, String(Date.now()));
    } catch { /* 禁用标签页存储时仍须返回选店。 */ }
    replace(MERCHANT_ROUTES.MONITOR);
  }
  if ("directory" in state) {
    if (install) return (
      <InstallView
        shopId={shopId}
        shopName={state.directory.installShopName ?? shopName}
        channels={state.directory.channels}
        onExpired={expired}
        onLogout={logout}
        onRefresh={refresh}
      />
    );
    return (
      <PreviewContext value={activity}><MonitorWall
        shopId={shopId}
        shops={shops}
        onSwitch={/** 已授权门店作为取消切店时的返回目标。 */ (id: string): void => switchShop(id, shopId)}
        stream={state.directory.stream}
        channels={state.directory.channels}
        canManage={state.directory.canManage}
        canEdit={state.directory.canEdit}
        canOverlay={!!sessionId && state.directory.canOverlay}
        canAnalyze={!!sessionId && state.directory.canAnalyze}
        calibration={sessionId ? {
          sessionId, paused: state.kind === "calibrating",
          pause: /** 标定期间由任务独立验权，发布切换时目录的临时维护状态不能打断编辑。 */ (): void => {
            calibrating.current = true;
            current.current?.abort();
            setState({ ...state, kind: "calibrating" });
          },
          resume: /** 先更新目录和机位版本，完成前不恢复旧播放器。 */ async (): Promise<void> => {
            calibrating.current = false;
            await refresh("resume");
          },
        } : undefined}
        onExpired={expired}
        onLogout={sessionId ? undefined : logout}
        onRefresh={refresh}
      /></PreviewContext>
    );
  }
  /** 从预览切入时返回原店复核，首次选店或单店深链则回栏目首页。 */
  function cancel(): void {
    if (origin) switchShop(origin.id);
    else replace(MERCHANT_ROUTES.MONITOR);
  }
  const access = (
    <>
      <p role="status">
        {!enabled
          ? "此入口尚未启用门店预览。请从管理员配置的可信站点访问。"
          : state.kind === "check"
            ? "正在确认授权…"
            : state.message ||
              (install
                ? "输入安装任务专用配对码，查看授权机位。"
                : "输入门店管理员签发的一次性配对码，查看获准的摄像头。")}
      </p>
      {!sessionId && enabled && state.kind === "locked" && (
        <form onSubmit={submit}>
          <input
            name="code"
            aria-label="一次性配对码"
            type="password"
            autoComplete="one-time-code"
            placeholder="一次性配对码"
            maxLength={64}
            required
          />
          <button type="submit" className="b-button-primary">
            <LockKeyhole size={16} />
            配对并查看
          </button>
          {!install && <button type="button" className={styles.cancel} onClick={cancel}>取消</button>}
        </form>
      )}
      {!sessionId && !install && enabled && state.kind === "locked" && (
        <p className={styles.hint}>
          {origin ? "配对成功后，本浏览器对「" + origin.name + "」的监控授权将结束。"
            : "若已配对其他门店，配对成功后将结束本浏览器对原门店的监控授权。"}
        </p>
      )}
      {state.kind === "offline" && (
        <div className={styles.actions}>
          <button className="b-button-primary" onClick={/** 重新检查本店授权。 */ (): Promise<void> => refresh()}>
            重试
          </button>
          {install ? <button onClick={logout}>结束配对</button> :
            !sessionId && <button className={styles.cancel} onClick={cancel}>取消</button>}
        </div>
      )}
      {state.kind === "logoutFailed" && (
        <button className="b-button-primary" onClick={logout}>重试退出</button>
      )}
      {!install && !enabled && <button className={styles.cancel} onClick={cancel}>返回</button>}
    </>
  );
  return (
    <div className={install ? styles.task : "b-workspace-page"}>
      {!install && state.kind !== "exiting" && state.kind !== "logoutFailed" ? (
        <MonitorHeader shopId={shopId} shops={shops}
          onSwitch={/** 来自预览的连续切换可返回最初获准查看的门店。 */ (id): void => switchShop(id, origin?.id)}
          onLogout={!sessionId && state.kind === "offline" ? logout : undefined} />
      ) : <MerchantPageHeader title={install ? "现场取景" : "门店监控"} />}
      <section className={styles.gate}>
        <span className={styles.icon}>
          <Cctv size={28} aria-hidden="true" />
        </span>
        {install && shopName && <h2>{shopName}</h2>}
        {!sessionId && !install && state.kind === "locked" && enabled && <h2>配对后查看本店监控</h2>}
        {access}
      </section>
    </div>
  );
}
