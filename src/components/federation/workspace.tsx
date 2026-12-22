/** 门店管理的客流共享标签。设置常驻，只有已启用的本机节点才允许读取配对目录和短期摘要。 */
"use client";

import { ArrowDownLeft, ArrowUpRight, ScanLine, Send } from "lucide-react";
import { useEffect, useEffectEvent, useState, type JSX } from "react";
import { acknowledgement, CROSSING_LABEL, directory, isEnabled, reason, type Directory, type Invitation, type Relation } from "@/domain/federation";
import { ServiceManagement } from "./service-management";
import { LinkError, localTime, message, send } from "./client";
import { useLocalService } from "./navigation-sync";
import { Dialog } from "./dialog";
import { Pair, Pending, type PairIntent } from "./pairing";
import { Summary } from "./summary";
import styles from "./federation.module.css";

/** 已建立的有向配对。授权、连接及观测独立展示，暂停和断网重试不要求额外密码。 */
function RelationCard({ relation, now, reload }: { relation: Relation; now: number; reload: () => void }): JSX.Element {
  const { direction, state, connected, peer, label, id, epoch, until, problem } = relation;
  const out = direction === "out";
  const [action, setAction] = useState<"remove" | "resume" | "renew" | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = state === "active" && until > now;
  const invalidPeer = problem === "peer_invalid";
  const lostSource = state === "suspended" && (out || invalidPeer || problem === "source_invalid");
  const commandLabel = action === "remove" ? "解除配对" : action === "resume" ? out ? "恢复共享" : "恢复接收" : "续批授权";
  const status = invalidPeer ? "配对失效" : active ? "已授权" : state === "suspended" ? lostSource ? "来源变更" : "接收已停用"
    : state === "paused" ? "已暂停" : "已到期";
  /** 紧急暂停立即提交。重试只提前唤醒本机关联连接。 */
  async function change(op: "pause" | "retry"): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await send({ op, id, epoch, key: crypto.randomUUID() }, acknowledgement);
      reload();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }
  /** 恢复、续批和解除均绑定到用户看到的授权代次，旧页面不得覆盖新状态。 */
  async function confirm(currentPassword: string, key: string, signal: AbortSignal): Promise<void> {
    if (!action) return;
    await send({ op: action, id, epoch, currentPassword, key }, acknowledgement, signal);
    if (!signal.aborted) reload();
  }
  return <article className={styles.panel}>
    <div className={styles.heading}>
      <div className={styles.row}>
        <h2>{out || (active && connected) ? label : "接收的共享"}</h2>
        <span className={active ? styles.good : styles.warning}>{status}</span>
      </div>
      <span className={styles.row}>{out ? <ArrowUpRight size={16} /> : <ArrowDownLeft size={16} />}
        {out ? "共享给" : "来自"} {peer} · {connected ? "已连接" : "未连接"}</span>
    </div>
    <p>{CROSSING_LABEL}<span className={styles.until}>授权至 {localTime(until, true)}（北京时间）</span></p>
    {active && !out && connected && <Summary relation={relation} />}
    {state === "suspended" && !invalidPeer && <p className={styles.note}>{lostSource ? "请核对门线和双方支持的统计口径，解除后重新配对。" : "恢复接收后仍须核实来源端授权。"}</p>}
    {problem && <p className={styles.note}>{reason(problem)}</p>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.bottom}>
      <div className={styles.row}>
        {active && out && <button type="button" disabled={busy}
          onClick={/** 单击停止交付。 */ (): void => { void change("pause"); }}>暂停共享</button>}
        {((out && state === "paused") || (!out && state === "suspended" && !lostSource)) && <button type="button"
          onClick={/** 恢复前要求管理员确认。 */ (): void => setAction("resume")}>{out ? "恢复共享" : "恢复接收"}</button>}
        {out && (state === "expired" || active) && <button type="button"
          onClick={/** 同范围续期。 */ (): void => setAction("renew")}>续批授权</button>}
        {!connected && state !== "suspended" && <button type="button" disabled={busy}
          onClick={/** 请求提前监听。 */ (): void => { void change("retry"); }}>立即重试</button>}
      </div>
      <button type="button" className={styles.remove}
        onClick={/** 明示解除后需要新邀请。 */ (): void => setAction("remove")}>解除配对</button>
    </div>
    {action && <Dialog title={commandLabel} label={commandLabel} password danger={action === "remove"}
      submit={confirm} close={/** 放弃变更。 */ (): void => setAction(null)}>
      <p>{out ? "共享给" : "接收自"} {peer} · {CROSSING_LABEL}</p>
      <p>{action === "remove" ? "解除后立即停止本机交付，如需重新合作须再次配对。" :
        out ? "仅恢复或续批当前范围，授权期限最长七天。" : "仅恢复本机接收，仍需来源端明确授权。"}</p>
    </Dialog>}
  </article>;
}

/** 本机目录传入的单次操作，配对界面卸载后即丢弃。 */
interface FederationProps {
  intent?: PairIntent | null;
  onDismiss?: () => void;
}

/** 开关关闭或尚未确认时仍保留设置；换代时销毁旧表单、轮询和只读结果。 */
export function Federation(props: FederationProps): JSX.Element {
  const service = useLocalService();
  const status = service?.status;
  return <div className={styles.page}>
    <ServiceManagement key={status?.revision} />
    {service && status && isEnabled(status) &&
      <SharingDirectory key={"directory/" + status.revision} {...props} refreshStatus={service.refresh} />}
  </div>;
}

/** 每秒核实目录和授权。隐藏、撤权或读取异常都先清空，不持久化任何客流值。 */
function SharingDirectory({ intent, onDismiss, refreshStatus }: FederationProps & {
  refreshStatus: () => Promise<void>;
}): JSX.Element {
  const [data, setData] = useState<Directory | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(0);
  const [revision, refresh] = useState(0);
  const [action, setAction] = useState<PairIntent | null>(null);
  const [value, setValue] = useState<Invitation | null>(null);
  const form = intent ?? action;
  /** 不在工作台导航或存储中保留一次性配对意图。 */
  function dismiss(): void { setAction(null); onDismiss?.(); }
  const invalidate = useEffectEvent(/** 文件选择期间仅保留接收表单。 */ (keepReceiver: boolean): void => {
    if (!keepReceiver || form?.direction !== "in") dismiss();
  });

  /** 写入后立即重新核实目录，禁止与旧轮询竞争。 */
  function reload(): void { refresh(/** 上一轮请求由 effect 清理。 */ (counter): number => counter + 1); }
  useEffect(/** 不在后台续期或保持显示许可。 */ () => {
    let request: AbortController | undefined;
    let timer: number | undefined;
    /** 每次请求完成后再安排下一次，防止节点繁忙时堆积。 */
    async function poll(): Promise<void> {
      if (document.hidden) return;
      const current = new AbortController();
      request = current;
      try {
        const { data, serverTime } = await send({ op: "list" }, directory, current.signal);
        if (current.signal.aborted || document.hidden) return;
        setData(data);
        setError("");
        setNow(serverTime);
        if (!data.pending || data.pending.stage !== "waiting" || serverTime >= data.pending.expiresAt) setValue(null);
      } catch (err) {
        if (current.signal.aborted) return;
        setData(null);
        setValue(null);
        setError(message(err));
        invalidate(false);
        if (err instanceof LinkError && err.status === 404) {
          // 其他终端已停用时先核实本机开关，不跳转或代替管理员执行启用。
          await refreshStatus();
        }
      }
      if (!current.signal.aborted) timer = window.setTimeout(poll, 1000);
    }
    /** 取消定时器及在途读取，切出页面后旧结果不能写回。 */
    function stop(): void { request?.abort(); window.clearTimeout(timer); }
    /** 可见性、跨标签授权变更和页面缓存恢复均须从头核实。 */
    function recheck(event: Event): void {
      stop();
      setData(null);
      setValue(null);
      // Android 文件选择器会短暂隐藏网页，保留空接收表单供原图返回；账号变更直接销毁。
      invalidate(event.type === "visibilitychange");
      if (!document.hidden) void poll();
    }
    // 账号和跨标签开关变更由门店页共用的 ServiceProvider 先清空状态，触发本组件卸载。
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("pageshow", recheck);
    void poll();
    /** 切走栏目、重读目录和退出登录都销毁旧轮询。 */
    return (): void => {
      stop();
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("pageshow", recheck);
    };
  }, [revision, refreshStatus]);

  /** 仅保留本标签刚刚生成、尚未过期的邀请。 */
  function issued(invitation?: Invitation): void { setValue(invitation ?? null); reload(); }
  const pending = data?.pending;
  const occupied = !!pending || !!data?.relations.length;
  const canShare = !!data?.sources.length;
  return <>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    {!data && !error && <p role="status">正在核实互联状态…</p>}
    {pending && <Pending key={pending.id} data={pending} value={value} now={now} done={reload} />}
    {data?.relations.map(/** 授权代次改变强制销毁之前的摘要。 */ (item): JSX.Element =>
      <RelationCard key={item.id + "/" + item.epoch} relation={item} now={now} reload={reload} />)}
    {data && !occupied && <section className={styles.panel}>
      <h2>尚未建立共享关系</h2>
      <p>{canShare ? "选择一家本地门店的一条门线，共享最近已结束的五分钟进入人次估算。也可以接收同一经营主体的邀请。"
        : "本机暂无可共享入口。可直接接收其他门店的邀请，无需先登记门店或接入摄像头。"}</p>
      <div className={styles.row}>
        {canShare && <button type="button" className={styles.primary}
          onClick={/** 只列出本机已核实的门店和门线。 */ (): void => setAction({ direction: "out" })}>
          <Send size={16} aria-hidden="true" />共享本店客流
        </button>}
        <button type="button" className={canShare ? undefined : styles.primary}
          onClick={/** 总部可以直接扫码、导入原图或粘贴邀请。 */ (): void => setAction({ direction: "in" })}>
          <ScanLine size={16} aria-hidden="true" />接收邀请
        </button>
      </div>
      <div className={styles.bottom}>{canShare ? "试点期间本机仅支持一份单向配对。"
        : "需要共享本店客流时，请核对设备绑定、入口门线标定和客流分析开关。"}</div>
    </section>}
    {form && (data || form.direction === "in") && <Pair intent={form} sources={data?.sources ?? []}
      existing={pending ? "pending" : occupied ? "paired" : null} done={issued} close={dismiss} />}
  </>;
}
