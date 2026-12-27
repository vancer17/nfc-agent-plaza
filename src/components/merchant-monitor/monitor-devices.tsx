/** 门店监控的标准设备接入。只向当前门店的工作台接口请求授权，发现、验证和共享都需商户明确触发。 */
"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactElement } from "react";
import { ArrowLeft, Cctv, ChevronRight, Copy, HardDrive, LoaderCircle, Plus, Radar, RefreshCw, Share2, X } from "lucide-react";
import type {
  MonitorCandidate, MonitorConnection, MonitorDevice, MonitorDeviceChannel, MonitorDeviceList, MonitorDevicePreview,
  MonitorDeviceRequest, MonitorDiscovery,
} from "@/domain/monitor-devices";
import { useModal } from "@/components/merchant-shell/use-modal";
import { useUnloadWarning } from "@/components/merchant-shell/use-unsaved-guard";
import { copyText } from "@/lib/clipboard";
import { ChannelPicker, ConnectionForm, validDeviceAddress, type ConnectionTarget } from "./device-connection";
import common from "./tree-editor.module.css";
import styles from "./monitor-devices.module.css";

/** 接入和展示偏好分别保存，接入完成后通知父级重新读取本店视频墙。 */
interface MonitorDevicesProps {
  shopId: string;
  shopName: string;
  onChanged: () => void;
  onClose: () => void;
  onLocked: (status: number) => void;
}

/** 登记后对单个通道可用的操作。移除通道不删除历史客流。 */
type ChannelAction = Extract<MonitorDeviceRequest, { id: string }>["action"];

/** 仅在本店当前对话中保留发现结果、连接票据与待确认操作，切店时全部销毁。 */
type Step =
  | { page: "list" | "search" }
  | { page: "connect"; target: ConnectionTarget }
  | { page: "channels"; target: ConnectionTarget; connection: MonitorConnection }
  | { page: "operation"; action: ChannelAction; device: MonitorDevice; channel: MonitorDeviceChannel };

/** 终态请求按返回的版本替换整份清单，不自动重放提交。 */
type Pending = MonitorDeviceRequest["action"] | "list";

/** 通道状态由边缘端给出，未检测的通道不能推断在线。 */
const statusLabel: Record<MonitorDeviceChannel["status"], string> = {
  /** 成功取到视频画面。 */
  ready: "在线",
  /** 当前无法读取。 */
  offline: "离线",
  /** 仅停用本店的接入。 */
  disabled: "已停用",
  /** 设备要求更新授权。 */
  auth: "需重新授权",
  /** 尚未获取有效状态。 */
  unknown: "待检测",
};

/** 按当前动作区分仅授权、增加通道与更新已登记设备。 */
function heading(step: Step): string {
  if (step.page === "search") return "添加设备";
  if (step.page === "connect") {
    if (step.target.mode === "manual") return "手动添加";
    if (step.target.mode === "authorize") return "重新授权";
    return step.target.mode === "extend" ? "添加通道" : "连接设备";
  }
  if (step.page === "channels") return step.target.mode === "authorize" ? "核对设备" : "选择通道";
  if (step.page === "operation") {
    if (step.action === "share") return "局域网共享";
    return step.action === "remove" ? "移除通道" : step.action === "disable" ? "停用通道" : "启用通道";
  }
  return "视频接入";
}

/** 清单按设备分组。授权用设备编号，启停和共享用通道编号，不使用设备树的显示序号。 */
function DeviceRows({ list, navigate }: { list: MonitorDeviceList; navigate: (step: Step) => void }): ReactElement {
  return <div className={styles.stack}>
    {list.devices.map(/** 录像机的操作入口可一次授权所有通道。 */ (device): ReactElement => {
      const Camera = device.channels.length > 1 ? HardDrive : Cctv;
      return <article key={device.id} className={styles.device} aria-label={device.name}>
        <div className={styles.deviceHead}>
          <Camera size={20} aria-hidden />
          <div className={styles.identity}><strong>{device.name}</strong><small>{device.host} · {device.kind.toUpperCase()}</small></div>
          <div className={styles.actions}>
            {device.kind === "onvif" && <button type="button" onClick={/** 复用本设备的端点。 */ (): void =>
              navigate({ page: "connect", target: { mode: "extend", device } })}>添加通道</button>}
            <button type="button" onClick={/** 不向客户端返回原用户名、口令。 */ (): void =>
              navigate({ page: "connect", target: { mode: "authorize", device } })}>重新授权</button>
          </div>
        </div>
        {device.channels.map(/** 通道操作均在新页面明确确认。 */ (channel): ReactElement => {
          const disabled = channel.status === "disabled";
          /** 固定目标，防止后续操作误用另一个设备的通道。 */
          function edit(action: ChannelAction): void {
            navigate({ page: "operation", action, device, channel });
          }
          return <div key={channel.id} className={styles.deviceRow} role="group" aria-label={channel.label}>
            <div className={styles.identity}>
              <span>{channel.label}<small className={styles.status} data-status={channel.status}>{statusLabel[channel.status]}</small></span>
              <small>{[
                channel.codec.toUpperCase(), channel.width && channel.height ? `${channel.width} × ${channel.height}` : "",
                channel.fps ? channel.fps + " fps" : "", channel.hasSub ? "含子码流" : "",
              ].filter(Boolean).join(" · ")}</small>
            </div>
            <div className={styles.actions}>
              {((list.canShare && !disabled) || channel.share) && <button type="button" aria-label="局域网共享"
                onClick={/** 仅允许显式登记的局域网读者。 */ (): void => edit("share")}>
                <Share2 size={14} aria-hidden />{channel.share ? "已共享" : "局域网共享"}
              </button>}
              <button type="button" onClick={/** 不改变真实录像机端设置。 */ (): void =>
                edit(disabled ? "enable" : "disable")}>{disabled ? "启用" : "停用"}</button>
              <button type="button" className={styles.remove}
                onClick={/** 二次确认后才移除。 */ (): void => edit("remove")}>移除</button>
            </div>
          </div>;
        })}
      </article>;
    })}
  </div>;
}

/** 只展示明确对外发布的本机地址，不能用来复制上游摄像头的私有地址。 */
function ShareAddress({ label, address }: { label: string; address: string }): ReactElement {
  const [notice, setNotice] = useState("");
  /** 支持浏览器剪贴板和局域网访问的选择复制回退。 */
  async function copy(): Promise<void> {
    const ok = await copyText(address);
    setNotice(ok ? "已复制" : "请手动复制");
  }
  return <div className={styles.line}>
    <div className={styles.identity}><small>{label}</small><span>{address}</span></div>
    <button type="button" aria-label={"复制 " + label} onClick={copy}>
      <Copy size={15} aria-hidden /><span role="status">{notice || "复制"}</span>
    </button>
  </div>;
}

/** 共享只对指定的一个局域网读者生效，不能在首次接入时自动开启。 */
function Sharing({ channel, enabled, apply }: {
  channel: MonitorDeviceChannel; enabled: boolean; apply: (reader: string) => void;
}): ReactElement {
  const { share } = channel;
  const [reader, setReader] = useState(share?.reader ?? "");
  const [invalid, setInvalid] = useState(false);
  return <>
    {share && <div className={styles.stack}>
      <p>允许访问的设备　{share.reader}</p>
      {share.onvif && <ShareAddress label="ONVIF" address={share.onvif} />}
      {share.h264 && <ShareAddress label="RTSP H.264" address={share.h264} />}
      {share.h265 && <ShareAddress label="RTSP H.265" address={share.h265} />}
    </div>}
    {enabled && <>
      <label>允许访问的 IP<input inputMode="decimal" autoComplete="off" maxLength={15} placeholder="例如 192.168.1.30"
        value={reader} aria-invalid={invalid} onChange={/** 只保存待确认的局域网读者。 */ (event): void => {
          setReader(event.target.value);
          setInvalid(false);
        }} /></label>
      {invalid && <p role="alert" className={styles.warning}>请填写允许访问的单个 IPv4 地址。</p>}
      <p>指定设备可免密查看此通道。请勿将录像机输出的画面再接回同一台录像机。</p>
    </>}
    <div className={styles.actions}>
      {share && <button type="button" className={styles.remove}
        onClick={/** 清空读者将撤销局域网共享。 */ (): void => apply("")}>关闭共享</button>}
      {enabled && <button className={common.primary} type="button" disabled={!reader.trim() || reader.trim() === share?.reader}
        onClick={/** 新读者替换旧授权。 */ (): void => {
          if (!validDeviceAddress(reader.trim())) { setInvalid(true); return; }
          apply(reader.trim());
        }}>{share ? "更新共享" : "开启共享"}</button>}
    </div>
  </>;
}

/** 选择本店设备后才申请授权。关闭、切换页面及会话失效都会中止尚未结束的查询。 */
export function MonitorDevices({ shopId, shopName, onChanged, onClose, onLocked }: MonitorDevicesProps): ReactElement {
  const dialog = useModal();
  const title = useId();
  const endpoint = "/api/merchant/shops/" + encodeURIComponent(shopId) + "/monitor/devices";
  const active = useRef<AbortController | null>(null);
  const panel = useRef<HTMLFieldSetElement>(null);
  const [step, setStep] = useState<Step>({ page: "list" });
  const [list, setList] = useState<MonitorDeviceList>();
  const [candidates, setCandidates] = useState<MonitorCandidate[]>();
  const [pending, setPending] = useState<Pending | null>("list");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(false);
  const [notice, setNotice] = useState("");
  const busy = pending !== null;
  const locked = pending === "add" || pending === "enable" || pending === "disable" || pending === "remove" || pending === "share";
  useUnloadWarning(locked);

  /** 只接受当前页面仍有效的请求结果。变更超时或遇到版本冲突时由商户主动重读。 */
  const request = useCallback(async <T,>(body: MonitorDeviceRequest | null, accept: (output: T) => void): Promise<void> => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const action = body?.action ?? "list";
    const writing = body !== null && "version" in body;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(
      action === "add" ? 115000 : action === "connect" ? 40000 : 22000)]);
    setPending(action);
    setError("");
    setNotice("");
    setReload(false);
    try {
      const response = await fetch(endpoint, {
        method: body ? "POST" : "GET", signal, cache: "no-store",
        ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      if (controller.signal.aborted) return;
      if (response.status === 401) { onLocked(401); return; }
      if (!response.ok) {
        const failure: unknown = await response.json().catch(/** 非 JSON 错误不展示响应内容。 */ (): null => null);
        if (controller.signal.aborted) return;
        setError(failure && typeof failure === "object" && "error" in failure && typeof failure.error === "string"
          ? failure.error : "暂时无法完成设备操作，请稍后重试。");
        // 门店解绑或失去清单权限时，立即销毁旧设备详情、临时票据和预览。
        if (response.status === 403 || (response.status === 404 && action === "list")) {
          setList(undefined);
          setCandidates(undefined);
          setStep({ page: "list" });
          return;
        }
        setReload(writing && [404, 409, 503].includes(response.status));
        return;
      }
      const output: T = await response.json();
      if (!controller.signal.aborted) accept(output);
    } catch {
      if (controller.signal.aborted) return;
      setError(writing ? "未收到操作结果，请刷新设备清单核对。" : "无法连接设备接入服务，请检查边缘主机。");
      setReload(writing);
    } finally {
      if (active.current === controller) { active.current = null; setPending(null); }
    }
  }, [endpoint, onLocked]);

  /** 首次只读取已登记的设备，空站点直接展示两种添加方式，不自动探测。 */
  const readList = useCallback((): void => {
    void request<MonitorDeviceList>(null, /** 重新读取后清理陈旧授权结果。 */ (data): void => {
      setList(data);
      setCandidates(undefined);
      setStep({ page: data.devices.length ? "list" : "search" });
    });
  }, [request]);

  useEffect(/** 隔离不同门店的接入请求，跳过严格模式的首次挂载探测。 */ (): (() => void) => {
    let mounted = true;
    queueMicrotask(/** 清单访问始终由打开弹窗触发。 */ (): void => { if (mounted) readList(); });
    return /** 在切换账号或门店时忽略所有迟到响应。 */ (): void => {
      mounted = false;
      active.current?.abort();
      active.current = null;
    };
  }, [readList]);

  useEffect(/** 进入新步骤后让标题下方的首项可见。 */ (): void => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [step]);

  /** 返回上一步或主动关闭时撤销读取，已开始的写入必须等回执。 */
  function navigate(next: Step): void {
    if (locked) return;
    active.current?.abort();
    active.current = null;
    setPending(null);
    setNotice("");
    setError("");
    setReload(false);
    setStep(next);
  }

  /** 重试连接必须重新输入凭据。发现列表只保留本次结果，返回清单时不复用旧端点。 */
  function back(): void {
    if (step.page === "channels") navigate({ page: "connect", target: step.target });
    else if (step.page === "connect" && !("device" in step.target)) navigate({ page: "search" });
    else { setCandidates(undefined); navigate({ page: "list" }); }
  }

  /** 接入、共享或启停成功后立即更新已登记设备与视频墙。 */
  function change(body: Extract<MonitorDeviceRequest, { version: number }>, message: string): void {
    void request<MonitorDeviceList>(body, /** 只在收到最终清单后提示成功。 */ (data): void => {
      setList(data);
      setCandidates(undefined);
      // 开通共享后原位展示地址，方便直接复制到指定设备。
      const device = step.page === "operation" && body.action === "share" && body.reader
        ? data.devices.find(/** 由本次提交的设备标识匹配。 */ (item): boolean => item.id === step.device.id) : undefined;
      const channel = device && body.action === "share"
        ? device.channels.find(/** 必须为已确认的通道。 */ (item): boolean => item.id === body.id) : undefined;
      setStep(device && channel?.share ? { page: "operation", action: "share", device, channel } : { page: "list" });
      setNotice(message);
      onChanged();
    });
  }

  /** 仅在明确操作后由本门店边缘主机搜索 ONVIF 设备。 */
  function discover(): void {
    setCandidates(undefined);
    void request<MonitorDiscovery>({ action: "discover" }, /** 展示本次的有限候选。 */ (output): void =>
      setCandidates(output.candidates));
  }

  /** 只有经过本店授权代理返回的单张 JPEG 才可显示。 */
  function preview(key: string, accept: (result: MonitorDevicePreview) => void): void {
    if (step.page !== "channels") return;
    void request<MonitorDevicePreview>({ action: "preview", ticket: step.connection.ticket, key },
      /** 避免把任意地址交给浏览器加载。 */ (result): void => {
        if (/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/u.test(result.image)) accept(result);
        else setError("未能读取该通道的预览画面。");
      });
  }

  const showBack = step.page !== "list" && (step.page !== "search" || !!list?.devices.length);
  return <dialog ref={dialog} className={common.dialog + " " + styles.dialog} aria-labelledby={title}
    onCancel={/** 显式阻止提交中关闭。 */ (event): void => { event.preventDefault(); if (!locked) onClose(); }}>
    <header>
      {showBack && <button type="button" aria-label="返回上一步" disabled={locked} onClick={back}>
        <ArrowLeft size={18} aria-hidden />
      </button>}
      <div className={styles.identity}><h2 id={title}>{heading(step)}</h2><small>{shopName}</small></div>
      <button type="button" disabled={locked} aria-label="关闭视频接入" onClick={onClose}><X size={18} aria-hidden /></button>
    </header>
    <fieldset ref={panel} className={common.body + " " + styles.body} disabled={busy || reload} aria-busy={busy}>
      {pending === "list" && <p role="status">正在读取设备清单…</p>}
      {notice && <p role="status" className={styles.success}>{notice}</p>}
      {step.page === "list" && list && <>
        <div className={styles.tools}>
          <button type="button" className={common.primary}
            onClick={/** 新增时从干净的搜索页开始。 */ (): void => navigate({ page: "search" })}>
            <Plus size={16} aria-hidden />添加设备
          </button>
          <button type="button" onClick={readList}><RefreshCw size={15} aria-hidden />刷新清单</button>
        </div>
        {list.devices.length > 0 && <DeviceRows list={list} navigate={navigate} />}
      </>}
      {step.page === "search" && <div className={styles.stack}>
        <p>已有录像机时，优先从录像机接入，减少摄像头的并发连接。</p>
        <div className={styles.actions}>
          <button type="button" className={common.primary} onClick={discover}>
            {pending === "discover" ? <LoaderCircle size={16} className={styles.spinner} aria-hidden /> : <Radar size={17} aria-hidden />}
            {pending === "discover" ? "搜索中…" : candidates ? "重新搜索" : "搜索局域网设备"}
          </button>
          <button type="button" onClick={/** 手动添加不要求事先发现设备。 */ (): void =>
            navigate({ page: "connect", target: { mode: "manual" } })}>手动添加</button>
        </div>
        {candidates && (!candidates.length ? <p role="status">未发现 ONVIF 设备，可检查网络或手动添加。</p> :
          candidates.map(/** 只在用户点选后才进入设备授权。 */ (candidate): ReactElement =>
            <button className={styles.candidate} type="button" key={candidate.host + ":" + candidate.port + candidate.path}
              onClick={/** 接入端点来自本次选中的设备。 */ (): void =>
                navigate({ page: "connect", target: { mode: "discovered", candidate } })}>
              <Cctv size={19} aria-hidden />
              <span className={styles.identity}><strong>{candidate.name || "ONVIF 设备"}</strong>
                <small>{candidate.host}:{candidate.port}</small></span><ChevronRight size={16} aria-hidden />
            </button>))}
      </div>}
      {step.page === "connect" && <ConnectionForm target={step.target} busy={busy} onConnect={
        /** 票据只能用于本次返回的设备通道。 */ (input): void => {
          void request<MonitorConnection>(input, /** 不保留表单凭据。 */ (connection): void =>
            setStep({ page: "channels", target: step.target, connection }));
        }} />}
      {step.page === "channels" && list && <ChannelPicker connection={step.connection}
        pending={pending === "add" || pending === "preview" ? pending : null}
        reauthorizing={step.target.mode === "authorize"} onPreview={preview}
        onConfirm={/** 票据和清单版本绑定本次操作。 */ (keys): void =>
          change({ action: "add", ticket: step.connection.ticket, keys, version: list.version },
            keys.length ? `已接入 ${keys.length} 个通道` : "已更新设备授权")} />}
      {step.page === "operation" && list && <div className={styles.stack}>
        <div className={styles.identity}><strong>{step.channel.label}</strong><small>{step.device.name} · {step.device.host}</small></div>
        {step.action === "share" ? <Sharing key={list.version} channel={step.channel} enabled={list.canShare && step.channel.status !== "disabled"}
          apply={/** 单个 IP 授权变更或撤销。 */ (reader): void =>
            change({ action: "share", id: step.channel.id, version: list.version, reader }, reader ? "已更新局域网共享" : "已关闭局域网共享")} /> : <>
          {step.action === "remove" && <p>移除后将停止此通道的接入、客流分析和共享，保留历史统计。
            {step.device.channels.length === 1 && "这是最后一个通道，将同时清除该设备的授权。"}</p>}
          {step.action === "disable" && <p>本店将暂停此通道的画面和分析，不更改录像机设置。
            {step.channel.share && "局域网共享将关闭，启用后需重新授权共享。"}</p>}
          {step.action === "enable" && <p>本店将恢复此通道的接入，请确认设备允许新增连接。</p>}
          <button type="button" className={step.action === "enable" ? common.primary : styles.remove}
            onClick={/** 启停和移除只作用于所选的单一通道。 */ (): void => {
              if (step.action === "share") return;
              change({ action: step.action, id: step.channel.id, version: list.version },
                step.action === "enable" ? "已启用通道" : step.action === "disable" ? "已停用通道" : "已移除通道");
            }}>{step.action === "remove" ? "确认移除" : step.action === "enable" ? "确认启用" : "确认停用"}</button>
        </>}
      </div>}
    </fieldset>
    {locked && pending !== "add" && <p role="status" className={styles.working}>正在更新设备设置…</p>}
    {error && <div className={common.error + " " + styles.failure} role="alert">
      <span>{error}</span>
      {(!list || reload) && <button type="button" onClick={readList}>{reload ? "刷新清单" : "重试"}</button>}
    </div>}
  </dialog>;
}
