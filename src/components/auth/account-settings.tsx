"use client";

import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, Laptop, MonitorSmartphone, RefreshCw, Smartphone } from "lucide-react";
import { ConfirmDialog } from "@/components/merchant-shell/confirm-dialog";
import { NewPasswordFields, PasswordField, RecoveryCode } from "./credentials";
import { authRequest, notifyAccountChange, type AccountUser } from "./session";
import styles from "./auth.module.css";

interface Device {
  id: string;
  name: string;
  current: boolean;
  lastActiveAt: number;
  createdAt: number;
  expiresAt: number;
}

function readableTime(timestamp: number) {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

function Devices({ userId }: { userId: string }) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [pending, setPending] = useState<Device | "others" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    authRequest<{ user: AccountUser; devices: Device[] }>("devices", undefined, signal)
      .then(result => {
        if (signal.aborted) return;
        if (result.user.id !== userId) { window.location.reload(); return; }
        setDevices(result.devices);
      })
      .catch(e => { if (!signal.aborted) setError(e.message); })
      .finally(() => { if (!signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [userId, version]);

  function refresh() {
    setError("");
    setNotice("");
    setBusy(true);
    setVersion(n => n + 1);
  }

  async function revoke() {
    if (!pending || busy) return;
    setPending(null);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await authRequest("revoke", { id: pending === "others" ? pending : pending.id });
      setDevices(list => list.filter(device => pending === "others" ? device.current : device.id !== pending.id));
      setNotice(pending === "others" ? "其他设备已全部退出登录。" : "已退出所选设备。");
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  }

  return <section className={styles.section}>
    <div className={styles.row}>
      <h2><MonitorSmartphone size={19} aria-hidden />登录设备</h2>
      <button type="button" className={styles.link} disabled={busy} onClick={refresh}>
        <RefreshCw size={15} aria-hidden />刷新
      </button>
    </div>
    <p className={styles.help}>同一账号可在多台设备上使用。每个浏览器单独列出，发现陌生设备可让它退出登录。</p>
    {busy && !devices.length && <p className={styles.help} role="status">正在读取登录设备…</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
    {notice && <p className={styles.notice} role="status">{notice}</p>}
    <ul>
      {devices.map(device => {
        const Icon = /Android|iPhone|iPad|手机|平板/i.test(device.name) ? Smartphone : Laptop;
        return <li key={device.id} className={styles.device}>
          <Icon size={20} aria-hidden />
          <div>
            <div className={styles.name}><strong>{device.name}</strong>
              {device.current && <span>当前设备</span>}
            </div>
            <p>最近使用 {readableTime(device.lastActiveAt)} · 登录于 {readableTime(device.createdAt)}</p>
            <p>有效期至 {readableTime(device.expiresAt)}</p>
          </div>
          {!device.current && <button type="button" className={styles.logout} disabled={busy}
            aria-label={"退出设备 " + device.name} onClick={() => setPending(device)}>退出</button>}
        </li>;
      })}
    </ul>
    {devices.some(device => !device.current) && <button type="button" className={styles.logout}
      disabled={busy} onClick={() => setPending("others")}>退出其他所有设备</button>}
    {pending && <ConfirmDialog title={pending === "others" ? "退出其他所有设备？" : "退出这台设备？"}
      confirmLabel="确认退出" onConfirm={revoke} onCancel={() => setPending(null)}>
      {pending === "others" ? "除当前浏览器外，所有设备" : pending.name} 将需要重新登录才能访问工作台。当前设备不受影响。
    </ConfirmDialog>}
  </section>;
}

export function AccountSettings({ user }: { user: AccountUser }) {
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function updatePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const password = form.get("password");
    const currentPassword = form.get("currentPassword");
    if (password !== form.get("confirmPassword")) {
      setError("两次输入的新密码不一致，请重新确认。");
      return;
    }
    if (currentPassword === password) {
      setError("请使用与当前密码不同的新密码。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await authRequest<{ recoveryCode: string }>("password", { password, currentPassword });
      setCode(result.recoveryCode);
      notifyAccountChange();
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  }

  if (code) return <main className={styles.stage}>
    <RecoveryCode code={code} username={user.username} next="/account" changed />
  </main>;

  return <main className={styles.account}>
    <h1>账号与安全</h1>
    <p className={styles.profile}><strong>{user.displayName}</strong> @{user.username}</p>
    <section className={styles.section}>
      <div className={styles.row}>
        <h2><KeyRound size={19} aria-hidden />登录密码</h2>
        <button type="button" aria-expanded={editing} className={styles.link} disabled={busy}
          onClick={() => { setEditing(!editing); setError(""); }}>{editing ? "取消" : "修改密码"}</button>
      </div>
      <p className={styles.help}>修改后会更新恢复码，其他设备将退出登录。</p>
      {editing && <form method="post" className={styles.form} onSubmit={updatePassword} aria-busy={busy}>
        <input readOnly hidden name="username" autoComplete="username" value={user.username} />
        <PasswordField current name="currentPassword" label="当前密码" />
        <NewPasswordFields />
        {error && <p role="alert" className={styles.error}>{error}</p>}
        <button type="submit" disabled={busy} className="b-button-primary">{busy ? "正在保存…" : "保存新密码"}</button>
      </form>}
    </section>
    <Devices userId={user.id} />
  </main>;
}
