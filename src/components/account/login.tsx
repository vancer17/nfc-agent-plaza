/**
 * 本地账号首次设置、日常登录及离线恢复。表单切换时销毁旧口令，恢复码只展示一次。
 */
"use client";

import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import Link from "next/link";
import { ArrowRight, Bot, Check, Copy, Eye, EyeOff, KeyRound, LockKeyhole, UserRound } from "lucide-react";
import { accountRequest, nextPage, notice, notifyAccount } from "./client";
import styles from "./login.module.css";

/** 只有未初始化安装允许创建首位管理员。 */
type Stage = "setup" | "login" | "recover";
/** 仅存活于当前组件中的一次性恢复信息。 */
type Backup = { code: string; destination: string };

/** 成功设置或恢复后要求用户先保管好新凭证。 */
function RecoveryCard({ code, destination }: Backup): JSX.Element {
  const [feedback, setFeedback] = useState("");
  const [saved, setSaved] = useState(false);

  /** 只在本人主动点击后使用系统剪贴板，不可写时支持手动选中。 */
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(code);
      setFeedback("已复制");
    } catch { setFeedback("请手动复制"); }
  }
  return <>
    <h1>保存管理员恢复码</h1>
    <p>忘记密码时可用它重设首位管理员密码。恢复码只显示一次，请离线保管，切勿转发。</p>
    <div className={styles.code}>
      <code>{code}</code>
      <button type="button" className={styles.text} onClick={/** 复制新签发的凭证。 */ (): void => { void copy(); }}>
        {feedback === "已复制" ? <Check size={16} /> : <Copy size={16} />}{feedback || "复制恢复码"}
      </button>
    </div>
    <label className={styles.check}><input type="checkbox" checked={saved}
      onChange={/** 确认用户已完成离线保管。 */ (event): void => setSaved(event.currentTarget.checked)} />
      我已妥善保存恢复码
    </label>
    <button type="button" className={styles.primary} disabled={!saved}
      onClick={/** 硬导航后销毁恢复信息。 */ (): void => window.location.replace(destination)}>
      进入工作台<ArrowRight size={17} />
    </button>
  </>;
}

/** 安装凭据仅允许从当前地址的片段中读取。 */
const setupMarker = "#setup=";

/** 打开安装程序给出的链接时，先抹除 URL 片段再在同源请求体内单次兑换。 */
async function claimLink(): Promise<string> {
  const code = location.hash.slice(setupMarker.length);
  window.history.replaceState(window.history.state, "", location.pathname + location.search);
  try {
    await accountRequest("bootstrap", { code });
    return "";
  } catch (err) {
    return notice(err);
  }
}

/** 读取受信安装状态，完成口令确认后依照服务端授权选择工作台首页。 */
export function Login({ next }: { next?: string }): JSX.Element {
  const claim = useRef<Promise<string> | null>(null);
  const [setup, setSetup] = useState<"pending" | "trusted" | "manual">("pending");
  const [stage, setStage] = useState<Stage | null>(null);
  const [backup, setBackup] = useState<Backup | null>(null);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(
    /** 只询问服务端安装状态，不根据前端输入决定是否允许初始化。 */
    () => {
      let checking: AbortController | undefined;
      /** 已登录的终端直接返回获准页面。 */
      async function load(): Promise<void> {
        checking?.abort();
        const controller = new AbortController();
        checking = controller;
        try {
          // 重复挂载时共用正在兑换的请求。链接已被清除，刷新后从临时 Cookie 恢复。
          if (location.hash.startsWith(setupMarker)) claim.current = claimLink();
          const warning = await claim.current;
          if (controller.signal.aborted) return;
          const data = await accountRequest("status", undefined, controller.signal);
          if (controller.signal.aborted) return;
          if (data.account) window.location.replace(nextPage(data.account, next));
          else if (data.initialized) setStage("login");
          else {
            setStage("setup");
            if (data.setupReady) {
              setSetup("trusted");
              setError("");
            } else {
              setSetup("pending");
              setError(warning || "请从安装程序提供的一次性链接进入，或使用备用初始化码。");
            }
          }
        } catch (err) {
          if (!controller.signal.aborted) setError(notice(err));
        }
      }
      /** 在已经打开的登录页粘贴同路径初始化链接只会触发片段变化。 */
      function changed(): void {
        if (location.hash.startsWith(setupMarker)) void load();
      }
      if (backup) return;
      window.addEventListener("hashchange", changed);
      void load();
      /** 页面切换时取消未完成的检查。 */
      return (): void => {
        window.removeEventListener("hashchange", changed);
        checking?.abort();
      };
    }, [next, backup],
  );

  /** 将提交限定为当前步骤，清理敏感输入，失败后不显示旧的错误信息。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!stage || busy) return;
    const form = event.currentTarget;
    const input = new FormData(form);
    const username = String(input.get("username")).trim();
    const password = String(input.get("password"));
    if (stage !== "login" && password !== input.get("confirm")) {
      setError("两次输入的密码不一致。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      if (stage === "login") {
        const result = await accountRequest("login", { username, password, trusted: input.has("trusted") });
        notifyAccount();
        window.location.replace(nextPage(result.account, next));
      } else {
        const code = String(input.get("code") ?? "").trim();
        const result = stage === "recover"
          ? await accountRequest("recover", { username, password, code })
          : await accountRequest("setup", { username, password, code: setup === "manual" ? code : undefined });
        form.reset();
        setBackup({ code: result.recoveryCode, destination: nextPage(result.account, next) });
        notifyAccount();
      }
    } catch (err) {
      setError(notice(err));
      setBusy(false);
    }
  }

  const entering = stage === "login";
  return <main className={styles.page}>
    <section className={styles.card}>
      <Link href="/" className="b-brand" aria-label="返回 AI 超市首页">
        <span className="b-brand-mark"><Bot size={20} /></span>
        <span><strong>AI 超市</strong><small>Agent Plaza</small></span>
      </Link>
      {backup ? <RecoveryCard {...backup} /> : stage === "setup" && setup === "pending" ? <>
        <h1>创建管理员账户</h1>
        <p role="status">{error}</p>
        <button className={styles.primary} type="button"
          onClick={/** 安装终端无法直接打开链接时使用备用码。 */ (): void => {
            setError("");
            setSetup("manual");
          }}>
          手动输入初始化码<ArrowRight size={17} />
        </button>
      </> : stage ? <>
        <h1>{entering ? "登录工作台" : stage === "setup" ? "创建管理员账户" : "重设管理员密码"}</h1>
        {!entering && <p>{stage === "setup"
          ? "设置用于管理门店和设备的首个账户。"
          : "使用首位管理员的用户名和恢复码重设密码。店员请联系管理员。"}</p>}
        <form key={stage} method="post"
          onSubmit={/** 保留原生必填和长度校验。 */ (event): void => { void submit(event); }}>
          <fieldset disabled={busy}>
            {(stage === "recover" || (stage === "setup" && setup === "manual")) && <label>{stage === "setup" ? "初始化码" : "恢复码"}
              <span className={styles.field}><KeyRound size={17} aria-hidden="true" />
                <input name="code" type="password" placeholder={stage === "setup" ? "请输入初始化码" : "请输入恢复码"}
                  autoComplete="off" autoCapitalize="off" required />
              </span>
            </label>}
            <label>用户名
              <span className={styles.field}><UserRound size={17} aria-hidden="true" />
                <input name="username" required minLength={3} maxLength={40} autoComplete="username" spellCheck={false}
                  autoCapitalize="off" placeholder={entering ? "请输入用户名" : "3 至 40 个字符"} />
              </span>
            </label>
            <div>
              <label htmlFor="account-password">{entering ? "密码" : "新密码"}</label>
              <div className={styles.field}><LockKeyhole size={17} aria-hidden="true" />
                <input name="password" id="account-password" required minLength={12} maxLength={128}
                  type={visible ? "text" : "password"} autoComplete={entering ? "current-password" : "new-password"}
                  placeholder={entering ? "请输入密码" : "至少 12 个字符"} />
                <button type="button" aria-label={visible ? "隐藏密码" : "显示密码"}
                  onClick={/** 只切换可见性，不持有密码内容。 */ (): void => setVisible(!visible)}>
                  {visible ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>
            {!entering && <label>确认密码
              <span className={styles.field}><LockKeyhole size={17} aria-hidden="true" />
                <input name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={128}
                  placeholder="请再次输入新密码" />
              </span>
            </label>}
            {stage !== "setup" && <div className={styles.options}>
              {entering && <label className={styles.check}><input type="checkbox" name="trusted" />信任此设备</label>}
              <button type="button" className={styles.text}
                onClick={/** 切换表单同时销毁原有密码和确认信息。 */ (): void => {
                  setVisible(false);
                  setError("");
                  setStage(entering ? "recover" : "login");
                }}>{entering ? "忘记密码？" : "返回登录"}</button>
            </div>}
            {entering && <p className={styles.safety}>仅在私人设备上勾选信任。共用电脑请在使用后退出登录。</p>}
            {error && <div role="alert" className={styles.error}>{error}</div>}
            <button type="submit" className={styles.primary} disabled={busy}>
              {busy ? "正在验证…" : entering ? "登录" : stage === "setup" ? "创建管理员" : "重设密码"}<ArrowRight size={17} />
            </button>
          </fieldset>
        </form>
      </> : error ? <>
        <p role="alert">{error}</p>
        <button className={styles.primary} onClick={/** 重新核验安装状态。 */ (): void => location.reload()}>重试</button>
      </> : <p role="status">正在确认登录状态…</p>}
    </section>
  </main>;
}
