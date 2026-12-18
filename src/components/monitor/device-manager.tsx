/**
 * 门店监控设备管理。展示授权目录的运行状态，标签草稿与即时设备操作分开提交。
 * 设备接入由网关预先核准，浏览器只提交单次接入码，不读取或存储摄像头来源。
 */
"use client";

import { ArrowDown, ArrowUp, X } from "lucide-react";
import { useContext, useEffect, useId, useRef, useState, type FormEvent, type JSX } from "react";
import { deviceCode, deviceLabel, type DeviceAction, type MonitorChannel } from "@/domain/monitor";
import { PreviewContext } from "./preview-activity";
import { deviceStatus } from "./device-status";
import styles from "./device-manager.module.css";

/** 只接受当前授权目录，保存后由会话重新拉取实际生效的标签。 */
interface Props {
  shopId: string;
  canEdit?: boolean;
  channels: MonitorChannel[];
  onRefresh: () => void;
  onExpired: () => void;
  onClose: () => void;
}

/** 不将在线状态、规则版本或绑定信息写入展示标签。 */
type Draft = Pick<MonitorChannel, "id" | "label" | "group">;

/** 二次确认绑定用户看到的原始通道与策略修订，接入码仅在提交时读取。 */
interface Confirmation {
  channel: MonitorChannel;
  action: Extract<DeviceAction, "disable" | "remove" | "activate">;
}

/** 设备行只发出当前可用的动作，停用及移除仍由上层二次确认。 */
interface CommandsProps {
  channel: MonitorChannel;
  onPick: (action: DeviceAction) => void;
}

/** 按当前绑定、启用与授权状态展示可执行的指令，未获操作授权的会话仍可维护标签。 */
function Commands({ channel, onPick }: CommandsProps): JSX.Element | null {
  const device = channel.device;
  if (!device?.operate || !device.revision) return null;
  const unbound = device.state === "unbound";
  const disabled = device.state === "disabled";
  /** 使用通道名区分同名操作，不将内部编号放入可访问名称。 */
  function command(action: DeviceAction, text: string): JSX.Element | null {
    if (device?.actions && !device.actions.includes(action)) return null;
    return <button type="button" aria-label={text + " " + channel.label} data-action={action}
      onClick={/** 由父组件统一检查操作权限和提交代次。 */ (): void => onPick(action)}>{text}</button>;
  }
  return <div className={styles.actions}>
    {!unbound && !disabled && command("reconnect", "手动重连")}
    {!unbound && (disabled ? command("enable", "启用设备") : command("disable", "停用设备"))}
    {!unbound && !disabled && (device.analysis ? command("pause", "暂停客流分析") : command("analyze", "启用客流分析"))}
    {command("activate", unbound ? "添加设备" : "更新授权")}
    {!unbound && command("remove", "移除设备")}
  </div>;
}

/** 采用浏览器本地时区显示本轮运行中收到的最近一帧，缺失时不给出猜测时间。 */
function lastSeen(value: number | null): string {
  if (value === null || !Number.isFinite(new Date(value).getTime())) return "本次运行尚未收到画面";
  return "上次在线 " + new Date(value).toLocaleString("zh-CN", { hour12: false });
}

/** 模态设备目录编辑，关闭时中止尚未返回的更新请求。 */
export function DeviceManager({ shopId, channels, canEdit = true, onRefresh, onExpired, onClose }: Props): JSX.Element {
  const activity = useContext(PreviewContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const code = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const groupId = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<Confirmation>();
  const directory = new Map<string, MonitorChannel>();
  for (const channel of channels) directory.set(channel.id, channel);
  const target = pending && directory.get(pending.channel.id);
  const valid = pending && target && target.device?.operate && target.device.revision &&
    (!target.device.actions || target.device.actions.includes(pending.action)) &&
    pending.channel.version === target.version && pending.channel.device?.revision === target.device.revision;
  const activating = pending?.action === "activate";
  const adding = target?.device?.state === "unbound";
  const operation = activating ? (adding ? "添加设备" : "更新授权") : pending?.action === "disable" ? "停用设备" : "移除设备";
  const [rows, setRows] = useState(
    /** 初次打开时拍下可编辑字段，状态轮询不能覆盖用户草稿。 */
    (): Draft[] => channels.map(
      /** 保留稳定的授权通道号。 */
      ({ id, label, group }): Draft => ({ id, label, group }),
    ),
  );
  const groups = new Set<string>();
  for (const row of rows) if (row.group.trim()) groups.add(row.group.trim());

  useEffect(
    /** 浏览器提供对话框聚焦、遮罩和 Escape 支持。 */
    (): (() => void) => {
      const current = dialog.current;
      current?.showModal();
      /** 取消更新及焦点锁定，不让上一批编辑结果影响后续会话。 */
      return (): void => {
        current?.close();
        request.current?.abort();
      };
    }, [],
  );

  /** 只更改当前行的可编辑字段。 */
  function edit(index: number, values: Partial<Pick<Draft, "label" | "group">>): void {
    const result = [...rows];
    result[index] = { ...rows[index], ...values };
    setRows(result);
  }

  /** 通过按钮换序，触屏和键盘都可独立操作。 */
  function move(index: number, offset: -1 | 1): void {
    const next = index + offset;
    if (!rows[next]) return;
    const result = [...rows];
    [result[index], result[next]] = [result[next], result[index]];
    setRows(result);
  }

  /** 同一对话框内串行提交。接入码只随本次 POST 发送，网络异常不自动重复指令。 */
  async function submit(body: object, action?: DeviceAction): Promise<void> {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await fetch(action ? "/api/monitor/device" : "/api/monitor/labels", {
        method: "POST", headers: { ...activity?.headers, "Content-Type": "application/json" },
        cache: "no-store", redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        body: JSON.stringify({ shop: shopId, ...body }),
      });
      if (controller.signal.aborted) return;
      if (result.status === 401) {
        onExpired();
        return;
      }
      if (result.status === 403 || result.status === 409) {
        setError(result.status === 403 ? "当前授权不足，请刷新后核对设备权限。"
          : action === "activate" ? "接入码无效或设备已变化，请核对后使用新的接入码。"
          : "设备信息已变化，请核对刷新后的状态再操作。");
        await onRefresh();
        return;
      }
      if (!result.ok || (action && result.status !== 204)) {
        setError("操作未确认，请刷新列表核对后重试。");
        return;
      }
      if (action) {
        setPending(undefined);
        setNotice("指令已提交，设备状态将自动更新。");
      } else onClose();
      await onRefresh();
    } catch {
      if (!controller.signal.aborted) setError("操作未确认，请刷新列表核对后重试。");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  /** 保存完整标签草稿，不向标签接口发送设备状态、操作版本或接入码。 */
  function save(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!canEdit) return;
    const parsed = deviceLabel.array().safeParse(rows);
    if (!parsed.success) {
      setError("请填写设备名称，并检查名称和分组是否包含无效字符。");
      return;
    }
    void submit({ devices: parsed.data });
  }

  /** 将即时操作绑定到当前设备版本。服务端会再次校验门店、配对、机位及策略。 */
  function operate(channel: MonitorChannel, action: DeviceAction, input?: string): void {
    if (!channel.device?.operate || !channel.device.revision ||
        (channel.device.actions && !channel.device.actions.includes(action))) return;
    void submit({
      channel: channel.id, version: channel.version, revision: channel.device.revision, action, code: input,
    }, action);
  }

  /** 危险动作先进入确认界面，其他动作在选择后即时生效。 */
  function pick(channel: MonitorChannel, action: DeviceAction): void {
    setError("");
    setNotice("");
    if (action === "disable" || action === "remove" || action === "activate") setPending({ channel, action });
    else operate(channel, action);
  }

  /** 只提交确认时仍有效的授权版本。原生输入框在校验后立即清空，不将接入码写入组件状态。 */
  function confirm(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!valid || !pending || !target || request.current) return;
    if (pending.action !== "activate") {
      operate(target, pending.action);
      return;
    }
    const field = code.current;
    if (!field) return;
    const parsed = deviceCode.safeParse(field.value.trim());
    field.value = "";
    if (!parsed.success) {
      setError("请输入网关签发的 24 位接入码。");
      field.focus();
      return;
    }
    operate(target, "activate", parsed.data);
  }

  /** 取消确认只返回列表，未保存的标签与分组保留在当前弹窗中。 */
  function back(): void {
    setPending(undefined);
    setError("");
  }

  return <dialog aria-label="管理设备" className={styles.dialog} ref={dialog}
    onCancel={/** 先退出操作确认，再关闭设备管理。 */ (event): void => {
      if (pending) {
        event.preventDefault();
        if (!busy) back();
      } else onClose();
    }}>
    <header><h2>{pending ? operation : "管理设备"}</h2>
      <button type="button" aria-label="关闭管理设备" onClick={onClose}><X size={18} /></button>
    </header>
    {pending ? <form onSubmit={confirm} autoComplete="off" className={styles.confirm}>
      {!valid ? <p role="alert">设备信息已变化，请返回列表重新核对。</p> : <>
        <strong>{target?.label}</strong>
        {activating ? <>
          <p>请在本机网关核准这台摄像头后，输入一次性接入码。</p>
          <label>接入码<input ref={code} type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
            placeholder="输入 24 位接入码" disabled={busy} /></label>
        </> : <p>{pending.action === "disable"
          ? "停用后将中断该摄像头的实时预览和客流统计。需要时可重新启用。"
          : "移除后将解除当前机位的摄像头绑定并停止预览和统计。重新添加需要新的接入码。"}</p>}
      </>}
      {error && valid && <p role="alert">{error}</p>}
      <footer>
        <button type="button" disabled={busy} onClick={back}>返回列表</button>
        {valid && <button type="submit" disabled={busy} data-danger={!activating}>
          {busy ? "提交中…" : activating ? (adding ? "确认添加" : "确认更新") : pending.action === "disable" ? "确认停用" : "确认移除"}
        </button>}
      </footer>
    </form> : <form onSubmit={save}>
      {canEdit && <p>名称、分组和顺序需保存。输入相同名称即可归为一组。</p>}
      <datalist id={groupId}>{Array.from(groups,
        /** 复用已有分组并允许键入新名称。 */
        (group): JSX.Element => <option key={group} value={group} />)}
      </datalist>
      <div className={styles.entries}>
        <fieldset disabled={busy}>
          {rows.map(
            /** 同一设备在重新排序后继续持有独立的输入状态，运行信息随目录刷新。 */
            (row, index): JSX.Element | null => {
              const channel = directory.get(row.id);
              if (!channel) return null;
              const device = channel.device;
              const unbound = device?.state === "unbound";
              return <section key={row.id} className={styles.row} aria-label={channel.label}>
                <div className={styles.summary}>
                  <strong>{channel.label}</strong>
                  <span data-online={channel.online}>{deviceStatus(channel)}</span>
                  {device && !unbound && <small>{lastSeen(device.lastSeen)}</small>}
                </div>
                {canEdit && !unbound && <div className={styles.labels}>
                  <label>设备名称
                    <input required maxLength={40} value={row.label}
                      onChange={/** 只更新名称。 */ (e): void => edit(index, { label: e.currentTarget.value })} />
                  </label>
                  <label>分组
                    <input list={groupId} maxLength={24} value={row.group} placeholder="未分组"
                      onChange={/** 可清空分组。 */ (e): void => edit(index, { group: e.currentTarget.value })} />
                  </label>
                  <div className={styles.order}>
                    <button type="button" disabled={index === 0} aria-label={"上移 " + row.label}
                      onClick={/** 向前一位。 */ (): void => move(index, -1)}><ArrowUp size={16} /></button>
                    <button type="button" disabled={index === rows.length - 1} aria-label={"下移 " + row.label}
                      onClick={/** 向后一位。 */ (): void => move(index, 1)}><ArrowDown size={16} /></button>
                  </div>
                </div>}
                <Commands channel={channel} onPick={/** 从对应设备发起操作。 */ (action): void => pick(channel, action)} />
              </section>;
            })}
        </fieldset>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <footer>
        <button type="button" onClick={onClose}>取消</button>
        {canEdit && <button type="submit" disabled={busy}>{busy ? "提交中…" : "保存设置"}</button>}
      </footer>
    </form>}
  </dialog>;
}
