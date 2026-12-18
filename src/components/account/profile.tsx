/** 个人登录安全与终端操作。本人只能下线自己的终端，管理员另有全店列表。 */
import { LogOut, ShieldCheck } from "lucide-react";
import { useState, type FormEvent, type JSX } from "react";
import { permissionLabels, type AccountDashboard, type AccountTerminal } from "@/domain/account";
import { accountRequest, notice, signedOut } from "./client";
import styles from "./system.module.css";

/** 个人中心、管理面板共享的授权投影及提交反馈。 */
export interface AccountPanelProps {
  data: AccountDashboard;
  refresh: (feedback: string) => void;
}

const formatter = new Intl.DateTimeFormat("zh-CN", {
  dateStyle: "medium", timeStyle: "short", hourCycle: "h23",
});

/** 设备和日志按当前浏览器的本地时区显示。 */
export function dateTime(at: number): string {
  return formatter.format(at);
}

/** 查看可见的登录终端，已撤销终端不能通过旧会话恢复。 */
export function Terminals({ data, refresh, personal }: AccountPanelProps & { personal?: boolean }): JSX.Element {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const rows = personal ? data.sessions.filter(
    /** 个人视图始终只包含自己的终端。 */
    (item): boolean => item.userId === data.account.userId,
  ) : data.sessions;

  /** 终止其他浏览器会话，当前会话则完整退出工作台。 */
  async function revoke(item: AccountTerminal): Promise<void> {
    const active = item.id === data.account.sessionId;
    if (!window.confirm(active ? "确认退出当前设备？" : "确认让 " + item.username + " 在 " + item.device + " 上退出登录？")) return;
    setBusy(true);
    setError("");
    try {
      if (active) {
        await accountRequest("logout", {});
        signedOut();
      } else {
        await accountRequest("revoke", { id: item.id });
        refresh("该设备已下线。");
      }
    } catch (err) {
      setBusy(false);
      setError(notice(err));
    }
  }

  return <section id="devices" className={styles.panel}>
    <header><h2>{personal ? "登录设备" : "在线终端"}</h2><span>共 {rows.length} 台</span></header>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <table className={styles.table}>
      <thead><tr><th>设备</th>{!personal && <th>用户</th>}<th>登录时间</th><th>最近活跃</th><th>登录有效期至</th><th>操作</th></tr></thead>
      <tbody>{rows.map(/** 终端编号仅用于撤销，自身设备以文字明确标识。 */ (item): JSX.Element => {
        const active = item.id === data.account.sessionId;
        return <tr key={item.id}>
          <td data-label="设备"><strong>{item.device}</strong>
            <div className={styles.labels}>
              {active && <span className={styles.good}>当前设备</span>}
              <span className={styles.tag}>{item.trusted ? "已信任" : "普通登录"}</span>
            </div>
          </td>
          {!personal && <td data-label="用户">{item.username}</td>}
          <td data-label="登录时间">{dateTime(item.createdAt)}</td>
          <td data-label="最近活跃">{dateTime(item.lastSeen)}</td>
          <td data-label="有效期至">{dateTime(item.expiresAt)}</td>
          <td data-label="操作">
            <button type="button" className={styles.link} disabled={busy}
              onClick={/** 提交前二次确认设备及用户。 */ (): void => { void revoke(item); }}>
              <LogOut size={14} />{active ? "退出登录" : "下线"}
            </button>
          </td>
        </tr>;
      })}</tbody>
    </table>
    {!rows.length && <p className={styles.empty}>暂无登录设备</p>}
  </section>;
}

/** 密码更新仅使用表单瞬时值。成功后原有终端全部失效。 */
function ChangePassword({ username }: { username: string }): JSX.Element {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  /** 提交本人原口令，切勿跨用户复用。 */
  async function change(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const input = new FormData(form);
    const password = String(input.get("password"));
    if (password !== input.get("confirm")) {
      setError("两次输入的新密码不一致。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await accountRequest("password", { currentPassword: String(input.get("currentPassword")), password });
      form.reset();
      signedOut();
    } catch (err) {
      setError(notice(err));
      setBusy(false);
    }
  }

  return <section className={styles.panel} id="password">
    <header><h2>修改密码</h2><span>保存后所有设备都需要重新登录</span></header>
    <form method="post" className={styles.body} onSubmit={/** 保留浏览器表单验证。 */ (event): void => { void change(event); }}>
      <input type="hidden" autoComplete="username" value={username} />
      <div className={styles.fields}>
        <label>当前密码<input type="password" name="currentPassword" maxLength={128} required autoComplete="current-password" /></label>
        <label>新密码<input type="password" name="password" minLength={12} maxLength={128}
          required autoComplete="new-password" placeholder="至少 12 个字符" /></label>
        <label>确认新密码<input type="password" name="confirm" minLength={12} maxLength={128} required autoComplete="new-password" /></label>
      </div>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <button type="submit" className={styles.primary} disabled={busy}>{busy ? "正在保存…" : "保存新密码"}</button>
    </form>
  </section>;
}

/** 登录者可在个人中心查看自己的权限，无需系统管理权限。 */
export function Profile({ data, refresh }: AccountPanelProps): JSX.Element {
  const { account } = data;
  const admin = account.role === "admin";
  return <>
    <section className={styles.panel}>
      <header>
        <h2 className={styles.name}><span className={styles.avatar}>{Array.from(account.username)[0]}</span>{account.username}</h2>
        <span className={styles.tag}><ShieldCheck size={14} />{admin ? "管理员" : "店员"}</span>
      </header>
      <div className={styles.body}>
        {admin ? <p>可管理全部门店、摄像头及工作台用户。</p> : <>
          <p>可访问 {account.shopIds?.length ?? 0} 家门店。需要变更权限时，请联系管理员。</p>
          <div className={styles.labels}>{account.permissions.map(
            /** 仅展示当前会话授予的功能。 */
            (key): JSX.Element => <span key={key} className={styles.tag}>{permissionLabels[key]}</span>,
          )}</div>
        </>}
      </div>
    </section>
    <ChangePassword username={account.username} />
    <Terminals data={data} refresh={refresh} personal />
  </>;
}
