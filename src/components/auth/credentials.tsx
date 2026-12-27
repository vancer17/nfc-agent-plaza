"use client";

import { useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import styles from "./auth.module.css";

export function PasswordField({ label, name, current = false }: {
  label: string;
  name: string;
  current?: boolean;
}) {
  const [show, setShow] = useState(false);
  return <div className={styles.field}>
    <label htmlFor={name}>{label}</label>
    <div className={styles.password}>
      <input id={name} name={name} required type={show ? "text" : "password"}
        autoComplete={current ? "current-password" : "new-password"}
        minLength={current ? undefined : 10} maxLength={128}
        placeholder={current ? "请输入" + label : name === "confirmPassword" ? "请再次输入新密码" : "10–128 位字符"} />
      <button type="button" aria-label={(show ? "隐藏" : "显示") + label} onClick={() => setShow(!show)}>
        {show ? <EyeOff size={18} aria-hidden /> : <Eye size={18} aria-hidden />}
      </button>
    </div>
  </div>;
}

export function NewPasswordFields() {
  return <>
    <PasswordField name="password" label="新密码" />
    <PasswordField name="confirmPassword" label="确认新密码" />
  </>;
}

/** 恢复码只留在本页内存中。在不支持剪贴板的局域网 HTTP 环境下也可以手动选中复制。 */
export function RecoveryCode({ code, username, next, changed }: {
  code: string; username: string; next: string; changed: boolean;
}) {
  const [saved, setSaved] = useState(false);
  const [copy, setCopy] = useState<"ready" | "copied" | "manual">("ready");
  const value = useRef<HTMLElement>(null);
  useUnsavedGuard(saved ? "" : "离开后将无法再次查看恢复码。确定离开吗？");

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(code);
      setCopy("copied");
    } catch {
      const selection = window.getSelection();
      if (value.current && selection) selection.selectAllChildren(value.current);
      setCopy("manual");
    }
  }
  return <section className={styles.panel} aria-label="保存恢复码">
    <KeyRound className={styles.mark} size={28} aria-hidden />
    <h1>{changed ? "请保存新的恢复码" : "请保存恢复码"}</h1>
    <p className={styles.help}>账号 <strong>{username}</strong> {changed ? "已更新密码，旧恢复码已失效。" : "已创建。"}
      忘记密码时，可用恢复码重设密码。恢复码只显示这一次，请妥善保管，勿转发给他人。</p>
    <div className={styles.form}>
      <code ref={value} className={styles.code}>{code}</code>
      <button className="b-button-secondary" type="button" onClick={copyCode}>
        {copy === "copied" ? <><Check size={16} aria-hidden />已复制</> : <><Copy size={16} aria-hidden />复制恢复码</>}
      </button>
      {copy === "manual" && <p role="status" className={styles.help}>当前浏览器无法自动复制，请手动复制或抄下恢复码。</p>}
      <label className={styles.check}>
        <input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} />我已保存恢复码
      </label>
      <button type="button" className="b-button-primary" disabled={!saved} onClick={() => window.location.replace(next)}>继续</button>
    </div>
  </section>;
}
