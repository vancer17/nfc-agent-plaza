"use client";

import { useState, type FormEvent } from "react";
import { KeyRound, MonitorCog } from "lucide-react";
import { NewPasswordFields, PasswordField, RecoveryCode } from "./credentials";
import { authRequest, clearWorkspaceData, notifyAccountChange, type AuthResult } from "./session";
import styles from "./auth.module.css";

type Mode = "login" | "register" | "recover";
const titles = { login: "登录工作台", register: "注册账号", recover: "重设密码" };
const actions = { login: "登录", register: "注册并登录", recover: "重设密码并登录" };
const descriptions = {
  login: "登录后即可管理门店、查看监控和客流数据。",
  register: "新账号拥有独立的工作台。已有门店请使用原账号登录。",
  recover: "重设密码后，其他设备将退出登录。",
};

export function LoginForm({ setup, canSetup, next, expired, macDemo = false }: {
  setup: boolean; canSetup: boolean; next: string; expired: boolean; macDemo?: boolean;
}) {
  const [mode, setMode] = useState<Mode>(setup ? "register" : "login");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AuthResult | null>(null);

  function switchMode(target: Mode) {
    setMode(target);
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const username = String(form.get("username")).trim();
    if (!/^[a-z\d_.-]{3,32}$/i.test(username)) {
      setError("用户名需为 3–32 位，可使用英文字母、数字、下划线、点和短横线。");
      return;
    }
    const password = form.get("password");
    if (mode !== "login" && form.get("confirmPassword") !== password) {
      setError("两次输入的新密码不一致，请重新确认。");
      return;
    }

    setError("");
    setBusy(true);
    try {
      const data = await authRequest<AuthResult>(mode, {
        username, password, remember: form.has("remember"),
        ...(mode === "register" ? { displayName: String(form.get("displayName")).trim() } : {}),
        ...(mode === "recover" ? { recoveryCode: String(form.get("recoveryCode")).trim() } : {}),
      });
      clearWorkspaceData();
      notifyAccountChange();
      if (data.recoveryCode) setResult(data);
      else window.location.replace(next);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (result?.recoveryCode) return <RecoveryCode code={result.recoveryCode} username={result.user.username}
    next={next} changed={mode === "recover"} />;

  if (setup && !canSetup) return <section className={styles.panel}>
    <MonitorCog className={styles.mark} size={28} aria-hidden />
    <h1>工作台尚未初始化</h1>
    <p className={styles.help}>请先在部署 AI 超市的设备上，用本机地址打开登录页，创建首个账号并绑定已有门店。完成后，可在这台设备上登录。</p>
    <button className="b-button-secondary mt-5 w-full" type="button" onClick={() => window.location.reload()}>已完成初始化，刷新页面</button>
  </section>;

  const setupHelp = macDemo ? "门店和演示数据保存在这台 Mac 上。创建账号后即可添加门店。" :
    "已有门店、监控配置和历史客流数据将归入此账号。其他设备可使用同一账号登录。";
  const setupAction = macDemo ? "创建账号" : "创建账号并绑定门店";
  return <section className={styles.panel}>
    <h1>{setup ? "创建首个账号" : titles[mode]}</h1>
    <p className={styles.help}>{setup ? setupHelp : descriptions[mode]}</p>
    {expired && mode === "login" && <p className={styles.notice} role="status">登录已失效，请重新登录。</p>}
    <form key={mode} method="post" className={styles.form} onSubmit={submit} aria-busy={busy}>
      {mode === "register" && <label className={styles.field}>显示名称
        <input name="displayName" autoComplete="nickname" maxLength={32} required placeholder="请输入姓名或商家名称" />
      </label>}
      <label className={styles.field}>用户名
        <input name="username" autoCapitalize="none" autoComplete="username" spellCheck={false} required
          minLength={3} maxLength={32} placeholder={mode === "register" ? "3–32 位，支持英文、数字和 _ . -" : "请输入用户名"} />
      </label>
      {mode === "recover" && <label className={styles.field}>恢复码
        <input name="recoveryCode" type="password" autoComplete="off" required placeholder="请输入上次保存的恢复码" />
      </label>}
      {mode === "login" ? <PasswordField current label="密码" name="password" /> : <NewPasswordFields />}
      <div className={styles.row}>
        <label className={styles.check}><input type="checkbox" name="remember" />保持登录 30 天</label>
        {mode === "login" && <button type="button" disabled={busy} className={styles.link}
          onClick={() => switchMode("recover")}>忘记密码？</button>}
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <button type="submit" disabled={busy} className="b-button-primary">
        {busy ? "正在提交…" : setup ? setupAction : actions[mode]}
      </button>
    </form>
    {!setup && <div className={styles.footer}>
      {mode === "login" ? <>还没有账号？<button type="button" className={styles.link} disabled={busy}
        onClick={() => switchMode("register")}>注册账号</button></> :
        <button type="button" className={styles.link} disabled={busy} onClick={() => switchMode("login")}>
          <KeyRound size={15} aria-hidden />返回登录
        </button>}
    </div>}
  </section>;
}
