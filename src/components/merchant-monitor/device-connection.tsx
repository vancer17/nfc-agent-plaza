/** 视频接入的单次只读授权和通道确认。口令只从提交时的表单读取，预览使用边缘返回的静帧。 */
"use client";

import Image from "next/image";
import { useState, type FormEvent, type ReactElement } from "react";
import { Check, Eye, LoaderCircle } from "lucide-react";
import type {
  MonitorCandidate, MonitorConnection, MonitorConnectRequest, MonitorDevice, MonitorDeviceKind, MonitorDevicePreview,
} from "@/domain/monitor-devices";
import common from "./tree-editor.module.css";
import styles from "./monitor-devices.module.css";

/** 发现的端点不允许被静默替换。旧设备按登记编号更新，手动新增时由用户选择协议。 */
export type ConnectionTarget =
  | { mode: "manual" }
  | { mode: "discovered"; candidate: MonitorCandidate }
  | { mode: "authorize" | "extend"; device: MonitorDevice };

/** 父级只处理一次连接请求，表单不保留提交内容。 */
interface ConnectProps {
  target: ConnectionTarget;
  busy: boolean;
  onConnect: (data: MonitorConnectRequest) => void;
}

/** 表单只接收四段十进制地址，是否在允许网段由边缘端判定。 */
export function validDeviceAddress(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every(/** 排除空段、前导零和越界值。 */ (part): boolean =>
    /^(0|[1-9][0-9]{0,2})$/u.test(part) && Number(part) <= 255);
}

/** 拒绝内嵌用户名和密码的地址，服务端仍会独立校验协议、可达范围和设备归属。 */
function validStream(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "rtsp:" || url.protocol === "rtsps:") && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

/** 选定设备、手动地址和已登记设备复用只读账号输入。返回后销毁表单，不保存到浏览器存储。 */
export function ConnectionForm({ target, busy, onConnect }: ConnectProps): ReactElement {
  const known = "device" in target ? target.device : undefined;
  const found = "candidate" in target ? target.candidate : undefined;
  const [kind, setKind] = useState<MonitorDeviceKind>(known?.kind ?? "onvif");
  const [secure, setSecure] = useState(false);
  const [error, setError] = useState("");
  const manual = target.mode === "manual";

  /** 通过 POST 发送本次授权，旧端点未填时沿用已登记地址。 */
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    /** 仅取命名的文本输入，密码中的空格保持原样。 */
    const text = (key: string): string => String(values.get(key) ?? "");
    const request: MonitorConnectRequest = {
      action: "connect", kind, username: text("username").trim(), password: text("password"),
    };
    if (known) {
      request.deviceId = known.id;
      if (text("host").trim()) request.host = text("host").trim();
    } else if (found) {
      const { host, port, path, https, uuid } = found;
      Object.assign(request, { host, port, path, https, uuid });
    } else if (kind === "onvif") {
      request.host = text("host").trim();
      request.port = Number(text("port"));
      request.https = secure;
    } else {
      request.main = text("main").trim();
      const sub = text("sub").trim();
      if (!validStream(request.main) || (sub && !validStream(sub))) {
        setError("请填写不含账号和密码的 RTSP 或 RTSPS 地址。");
        return;
      }
      if (sub) request.sub = sub;
    }
    if (request.host !== undefined && !validDeviceAddress(request.host)) {
      setError("请填写设备的局域网 IPv4 地址，不含协议或端口。");
      return;
    }
    setError("");
    const field = form.elements.namedItem("password");
    if (field instanceof HTMLInputElement) field.value = "";
    onConnect(request);
  }

  return <form className={styles.stack} method="post" autoComplete="off" onSubmit={submit}>
    {manual ? <div role="group" aria-label="接入方式" className={styles.protocol}>
      <button type="button" aria-pressed={kind === "onvif"}
        onClick={/** 切回局域网设备端点。 */ (): void => { setKind("onvif"); setError(""); }}>ONVIF</button>
      <button type="button" aria-pressed={kind === "rtsp"}
        onClick={/** 显示手动主子码流输入。 */ (): void => { setKind("rtsp"); setError(""); }}>RTSP</button>
    </div> : <div className={styles.identity}>
      <strong>{known?.name || found?.name || "ONVIF 设备"}</strong>
      <small>{known ? known.host : found && `${found.host}:${found.port}`}</small>
    </div>}
    {manual && kind === "onvif" && <>
      <div className={styles.endpoint}>
        <label>设备地址<input name="host" required maxLength={64} inputMode="decimal" placeholder="192.168.1.20" /></label>
        <label>端口<input key={String(secure)} name="port" required type="number" inputMode="numeric" min={1} max={65535}
          defaultValue={secure ? 443 : 80} /></label>
      </div>
      <label className={styles.check}><input type="checkbox" checked={secure}
        onChange={/** 协议切换后给出对应默认端口。 */ (event): void => setSecure(event.target.checked)} />使用 HTTPS</label>
    </>}
    {manual && kind === "rtsp" && <>
      <label>主码流地址<input type="text" name="main" required maxLength={4096} inputMode="url" autoCapitalize="none" spellCheck={false}
        placeholder="rtsp://192.168.1.20:554/main" /></label>
      <label>子码流地址<input type="text" name="sub" maxLength={4096} inputMode="url" autoCapitalize="none" spellCheck={false}
        placeholder="选填，供多画面预览" /></label>
    </>}
    {target.mode === "authorize" && <label>设备地址<input name="host" inputMode="decimal" maxLength={64}
      placeholder={"留空沿用 " + target.device.host} /></label>}
    <div key={kind} className={styles.credential}>
      <label>用户名<input name="username" maxLength={256} autoCapitalize="none" spellCheck={false} autoComplete="off" /></label>
      <label>密码<input type="password" name="password" maxLength={256} autoComplete="new-password" /></label>
    </div>
    <p>建议使用设备的只读账号。无需登录的设备可留空。</p>
    {error && <p className={styles.warning} role="alert">{error}</p>}
    <button type="submit" className={common.primary} disabled={busy}>
      {busy && <LoaderCircle size={15} className={styles.spinner} aria-hidden />}{busy ? "连接中…" : "连接设备"}
    </button>
  </form>;
}

/** 选择结果只包含本次新接入的通道编号，原有通道由边缘服务保留。 */
interface ChannelsProps {
  connection: MonitorConnection;
  reauthorizing: boolean;
  pending: "preview" | "add" | null;
  onPreview: (key: string, accept: (result: MonitorDevicePreview) => void) => void;
  onConfirm: (keys: string[]) => void;
}

/** 验证与选择共用一张通道列表，每次只展示一张用户主动请求的预览。 */
export function ChannelPicker({ connection, reauthorizing, pending, onPreview, onConfirm }: ChannelsProps): ReactElement {
  const available = connection.channels.filter(/** 添加时跳过已有通道。 */ (channel): boolean => !channel.added);
  const [selected, setSelected] = useState<string[]>(!reauthorizing && available.length === 1 ? [available[0].key] : []);
  const [preview, setPreview] = useState<{ key: string; image: string }>();
  const [checking, setChecking] = useState("");
  const full = selected.length >= 8;
  const channels = reauthorizing
    ? connection.channels.filter(/** 重新授权只针对已登记通道。 */ (channel): boolean => channel.added) : connection.channels;

  /** 预览回执仅在所属页面仍有效时展示，等待期间保留用户当前选择。 */
  function inspect(key: string): void {
    if (preview?.key === key) { setPreview(undefined); return; }
    setPreview(undefined);
    setChecking(key);
    onPreview(key, /** 只接收本次验证的截图。 */ ({ image }): void => setPreview({ key, image }));
  }

  return <div className={styles.stack}>
    <div className={styles.identity}><strong>{connection.name}</strong>
      {reauthorizing ? <small>仅更新已登记通道的授权</small> : !!available.length && <small>已选 {selected.length} 个通道</small>}
    </div>
    {!reauthorizing && available.length > 8 && <p>一次最多接入 8 个通道，其余通道可稍后添加。</p>}
    {!reauthorizing && !available.length && <p role="status">未找到可新增的通道。</p>}
    <div className={styles.channels}>
      {channels.map(/** 每路只提交本次授权返回的通道标识。 */ (channel): ReactElement => {
        const { key, added } = channel;
        const checked = added || selected.includes(key);
        const viewing = preview?.key === key;
        return <div key={key} className={styles.channel}>
          <div className={styles.line}>
            <label className={styles.check}>
              {!reauthorizing && <input type="checkbox" aria-label={channel.label} checked={checked} disabled={added || (full && !checked)}
                onChange={/** 预览操作与勾选相互独立。 */ (event): void => setSelected(event.target.checked
                  ? [...selected, key] : selected.filter(/** 只取消本路。 */ (value): boolean => value !== key))} />}
              <span>{channel.label}{channel.hasSub && <small>含子码流</small>}</span>
            </label>
            {added && !reauthorizing && <small>已接入</small>}
            <button type="button" aria-label={(viewing ? "收起预览" : "预览") + channel.label} aria-expanded={viewing}
              onClick={/** 只读取当前通道的一张画面。 */ (): void => inspect(key)}>
              {pending === "preview" && checking === key
                ? <LoaderCircle size={15} className={styles.spinner} aria-hidden /> : <Eye size={15} aria-hidden />}
              {viewing ? "收起" : "预览"}
            </button>
          </div>
          {viewing && <Image className={styles.preview} src={preview.image} width={480} height={270}
            alt={channel.label + "预览画面"} unoptimized />}
        </div>;
      })}
    </div>
    {(reauthorizing || available.length > 0) && <button type="button" className={common.primary} disabled={pending !== null || (!reauthorizing && !selected.length)}
      onClick={/** 确认前不会登记设备或开放共享。 */ (): void => onConfirm(reauthorizing ? [] : selected)}>
      {pending === "add" ? <LoaderCircle className={styles.spinner} size={16} aria-hidden /> : <Check size={16} aria-hidden />}
      {pending === "add" ? "正在验证通道…" : reauthorizing ? "确认更新授权" : "确认接入"}
    </button>}
  </div>;
}
