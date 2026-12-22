/** 邀请发放与接收。对端指纹、操作方向和截止时间均来自经过核验的当前申请。 */
"use client";

import Image from "next/image";
import { Copy, Download, Maximize2 } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { acknowledgement, CROSSING_LABEL, invitation, invitationLink, reason, type Directory, type Invitation } from "@/domain/federation";
import { localTime, message, send } from "./client";
import { Dialog } from "./dialog";
import { Scanner } from "./scanner";
import styles from "./federation.module.css";

/** 共享方向在邀请建立前确定。 */
export type PairIntent = { direction: "in" } | { direction: "out"; shopId?: string };

/** 只有本机登记的来源可以用于签发邀请。 */
interface PairProps {
  intent: PairIntent;
  existing: "pending" | "paired" | null;
  sources: Directory["sources"];
  done: (result?: Invitation) => void;
  close: () => void;
}

/** 新建邀请与申请接收不会自动批准业务授权。 */
export function Pair({ intent, sources: all, existing, done, close }: PairProps): JSX.Element {
  const out = intent.direction === "out";
  const sources = out ? all.filter(/** 仅显示所选门店已核准的入口。 */ (item): boolean => intent.shopId === undefined || item.shopId === intent.shopId) : [];
  const [source, select] = useState(sources.length === 1 ? sources[0].id : "");
  const [link, paste] = useState("");
  const [sending, setSending] = useState(false);
  const selected = sources.find(/** 只提交仍在目录中的门线及其登记门店。 */ (item): boolean => item.id === source);
  const valid = out ? !!selected
    : invitationLink.safeParse(link).success;
  useEffect(/** 离开页面时清空上次邀请，保留 Android 文件选择器正在使用的输入节点。 */ () => {
    if (out) return;
    /** 返回前台后只使用新粘贴或新导入的邀请。 */
    function clear(): void { if (document.hidden) paste(""); }
    document.addEventListener("visibilitychange", clear);
    return (): void => { document.removeEventListener("visibilitychange", clear); };
  }, [out]);

  /** 只有来源端可以发起授权。接收方仍需在下一步单独批准。 */
  async function submit(currentPassword: string, key: string, signal: AbortSignal): Promise<void> {
    // 节点可能先在目录中公开本次申请，再返回二维码或接收回执。等待期间不能被轮询换掉表单。
    setSending(true);
    try {
      if (out) {
        if (!selected) throw new Error("source_invalid");
        const { data } = await send({ op: "invite", key, currentPassword, shopId: selected.shopId, source }, invitation, signal);
        if (!signal.aborted) done(data);
      } else {
        await send({ op: "join", key, link }, acknowledgement, signal);
        if (!signal.aborted) done();
      }
    } catch (error) {
      if (!signal.aborted) setSending(false);
      throw error;
    }
  }
  if (existing && !sending) {
    const pending = existing === "pending";
    return <Dialog key="existing" title={pending ? "已有配对申请" : "已有共享关系"} close={close}>
      <p>试用期间仅支持一条单向配对。{pending ? "请先处理当前申请。" : "可在此查看或恢复原有授权。连接其他门店前需解除原配对。"}</p>
      <button type="button" className={styles.primary} onClick={close}>{pending ? "查看申请" : "查看配对"}</button>
    </Dialog>;
  }
  return <Dialog title={out ? "发出共享邀请" : "接收邀请"} label={out ? "生成邀请" : "提交配对申请"}
    close={close} password={out} submit={submit} disabled={!valid}>
    {out ? <>
      <label>共享门店及入口
        <select required value={source} onChange={/** 选择一条已标定门线。 */ (event): void => select(event.target.value)}>
          <option value="">请选择入口</option>
          {sources.map(/** 资源引用与实际通道无关。 */ (item): JSX.Element =>
            <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>
      {!sources.length && <p role="alert" className={styles.note}>该门店已无可共享入口，请检查门线标定及客流分析开关。</p>}
      {selected && <p>{CROSSING_LABEL}</p>}
      <p>仅共享最近已结束的一个完整授权窗口。重复通过可能多次计入。邀请五分钟有效，双方确认后才开始授权，最长七天。</p>
    </> : <>
      <label>邀请链接
        <textarea rows={3} value={link} autoComplete="off" spellCheck={false} maxLength={3000}
          placeholder="粘贴另一家门店发来的完整邀请"
          onChange={/** 本地检查，绝不访问粘贴的地址。 */ (event): void => paste(event.target.value)} />
      </label>
      {link && !valid && <p role="alert" className={styles.error}>邀请格式不正确，请检查是否完整。</p>}
      <Scanner onRead={paste} />
      <p>只接收同一经营主体的可信邀请。请核对门线口径，进入人次估算可能包含重复通过。扫码和图片识别都在本机完成。</p>
    </>}
  </Dialog>;
}

/** 展示本次发放的一次性原图，刷新或离开页面不会恢复密钥。 */
function Code({ value }: { value: Invitation }): JSX.Element {
  const [feedback, setFeedback] = useState("");
  const full = useRef<HTMLDialogElement>(null);
  const src = "data:image/png;base64," + value.png;
  /** 复制仅由明确手势发起；剪贴板不可用时仍可转交原图。 */
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value.link);
      setFeedback("邀请已复制，请通过可信渠道转交。");
    } catch { setFeedback("浏览器无法写入剪贴板，请下载原图。"); }
  }
  const image = <Image src={src} width={1110} height={1110} alt="一次性邀请二维码" unoptimized />;
  return <div className={styles.code}>
    <button type="button" aria-label="放大二维码" onClick={/** 使用原图展示大尺寸二维码。 */ (): void => full.current?.showModal()}>
      {image}<Maximize2 size={16} />
    </button>
    <dialog ref={full} className={styles.large} aria-label="放大邀请二维码">
      {image}<button type="button" onClick={/** 返回核对卡片。 */ (): void => full.current?.close()}>收起</button>
    </dialog>
    <div>
      <h3>请对方在「门店管理 → 客流共享」中选择「接收邀请」扫码</h3>
      <p>本页只显示一次。请勿公开转发，交接后及时清理剪贴板或下载文件。</p>
      <div className={styles.row}>
        <button type="button" onClick={copy}><Copy size={16} />复制邀请</button>
        <a href={src} download="门店互联邀请.png"><Download size={16} />下载原图</a>
      </div>
      {feedback && <p role="status">{feedback}</p>}
    </div>
  </div>;
}

/** 当前唯一申请。待确认时仅当前申请能发起批准，过期或状态改变时关闭确认框。 */
export function Pending({ data, value, now, done }: {
  data: NonNullable<Directory["pending"]>; value: Invitation | null; now: number; done: () => void;
}): JSX.Element {
  const [show, setShow] = useState(false);
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const seconds = Math.max(0, Math.ceil((data.expiresAt - now) / 1000));
  const out = data.direction === "out";
  const review = data.stage === "review" && !!data.code && !!data.peer && !!data.until && !!seconds;
  const title = data.stage === "failed" ? "配对未完成" : !seconds ? "邀请已过期" : review ? "请核对配对指纹"
    : data.stage === "approved" ? "本机已确认，等待双方完成配对" : out ? "等待对方申请" : "等待来源端响应";
  /** 取消待确认的申请不会删除其他已生效关系。 */
  async function cancel(): Promise<void> {
    try {
      await send({ op: "cancel", id: data.id, key: crypto.randomUUID() }, acknowledgement);
      done();
    } catch (err) { setError(message(err)); }
  }
  /** 确认时再次提交当前指纹，服务端核对申请、范围和管理员密码。 */
  async function approve(currentPassword: string, key: string, signal: AbortSignal): Promise<void> {
    if (!data.code || !review || !checked) return;
    await send({ op: "approve", id: data.id, code: data.code, currentPassword, key }, acknowledgement, signal);
    if (!signal.aborted) done();
  }
  const scope = <>
    <p>{out ? "本机共享给 " + (data.peer ?? "待配对节点") : "接收自 " + (data.peer ?? "待配对节点")}
     　·　{data.label}</p>
    {(out || data.until !== null) && <p>{CROSSING_LABEL}，仅限最近已结束的一窗。</p>}
    {data.until && <p>授权至 {localTime(data.until, true)}（北京时间）</p>}
  </>;
  return <section className={styles.panel}>
    <div className={styles.heading}><h2>{title}</h2>
      {seconds > 0 && data.stage !== "failed" && <span className={styles.tag}>剩余 {seconds} 秒</span>}
    </div>
    {scope}
    {data.problem && <p className={styles.error}>{reason(data.problem)}</p>}
    {out && data.stage === "waiting" && seconds > 0 && (value && value.expiresAt === data.expiresAt
      ? <Code value={value} /> : <p>当前页面没有邀请原文。若尚未交接，请取消后重新生成。</p>)}
    {review && <><p>请通过独立通话或当面逐组核对，任一组不同请取消申请。</p>
      <strong className={styles.fingerprint}>{data.code}</strong></>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <div className={styles.row}>
      {review && <button type="button" className={styles.primary}
        onClick={/** 每次都必须主动确认。 */ (): void => { setChecked(false); setShow(true); }}>核对并批准</button>}
      <button type="button" onClick={cancel}>{seconds && data.stage !== "failed" ? "取消配对" : "清除申请"}</button>
    </div>
    {show && review && <Dialog title="确认单向授权" label="批准配对" password disabled={!checked} submit={approve}
      close={/** 关闭不会触发批准。 */ (): void => setShow(false)}>
      {scope}<strong className={styles.fingerprint}>{data.code}</strong>
      <label className={styles.check}>
        <input type="checkbox" checked={checked} required
          onChange={/** 核对范围与完整指纹。 */ (event): void => setChecked(event.target.checked)} />
        已通过独立渠道核对双方指纹和授权范围
      </label>
    </Dialog>}
  </section>;
}
