/** 个人中心与管理栏目共用服务端授权后的数据，切换栏目时重新核对授权。 */
"use client";

import { RefreshCw } from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import type { AccountDashboard, AuditEntry } from "@/domain/account";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { systemSections } from "@/components/merchant-shell/navigation-items";
import { accountRequest, notice } from "./client";
import { Profile, Terminals, dateTime } from "./profile";
import { Members, Roles } from "./members";
import styles from "./system.module.css";

/** 按服务端记录顺序展示操作摘要，日志不含密码和令牌。 */
function Audit({ entries }: { entries: AuditEntry[] }): JSX.Element {
  return <section className={styles.panel}>
    <header><h2>最近操作</h2><span>最多显示最近 200 条</span></header>
    <table className={styles.table}>
      <thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>对象</th></tr></thead>
      <tbody>{entries.map(/** 使用审计编号区分同秒操作。 */ (entry): JSX.Element =>
        <tr key={entry.id}>
          <td data-label="时间">{dateTime(entry.at)}</td>
          <td data-label="操作人">{entry.actor}</td>
          <td data-label="操作">{entry.kind}</td>
          <td data-label="对象">{entry.target || "—"}</td>
        </tr>)}</tbody>
    </table>
    {!entries.length && <p className={styles.empty}>暂无操作记录</p>}
  </section>;
}

/** 切换用户、提交变更或手动刷新均以服务端最新数据为准。 */
export function SystemDashboard({ tab }: { tab: string }): JSX.Element {
  const [data, setData] = useState<AccountDashboard | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [revision, setRevision] = useState(0);

  useEffect(
    /** 终止离开页面前发起的请求，防止旧数据覆盖最新权限。 */
    () => {
      const controller = new AbortController();
      /** 切换标签时服务器只返回当前用户可见的信息。 */
      async function load(): Promise<void> {
        try {
          const payload = await accountRequest("dashboard", undefined, controller.signal);
          if (!controller.signal.aborted) setData(payload);
        } catch (err) {
          if (!controller.signal.aborted) setError(notice(err));
        }
      }
      void load();
      /** 切换栏目或重新拉取时作废前一次读取。 */
      return (): void => controller.abort();
    }, [revision],
  );

  useEffect(
    /** 资料异步加载后，完成从用户菜单到个人密码或设备区域的定位。 */
    (): void => {
      if (!data || tab !== "profile") return;
      const hash = window.location.hash;
      if (hash === "#password" || hash === "#devices") document.querySelector(hash)?.scrollIntoView();
    }, [data, tab],
  );

  /** 写入成功后清空旧的终端及权限视图，避免误用已被撤销的资料。 */
  function refresh(feedback = ""): void {
    setData(null);
    setError("");
    setMessage(feedback);
    setRevision(revision + 1);
  }
  const section = data && systemSections(data.account).find(
    /** 即使切换标签时权限发生变化，未授权的管理栏目也不渲染。 */
    (item): boolean => item.tab === tab,
  );
  const selected = section?.tab ?? "profile";

  return <div className={"b-workspace-page " + styles.page}>
    <MerchantPageHeader title={data ? section?.label ?? "个人中心" : "账户与权限"}>
      <button type="button" className={styles.secondary} disabled={!data && !error}
        onClick={/** 重新获取当前授权下的设备和用户。 */ (): void => refresh()}><RefreshCw size={15} />刷新</button>
    </MerchantPageHeader>
    {error ? <p role="alert" className={styles.error}>{error}</p> :
      !data ? <p role="status" className={styles.empty}>正在读取账户信息…</p> : <>
        {message && <p role="status" className={styles.success}>{message}</p>}
        {selected === "profile" && <Profile data={data} refresh={refresh} />}
        {selected === "users" && <Members data={data} refresh={refresh} />}
        {selected === "roles" && <Roles data={data} refresh={refresh} />}
        {selected === "terminals" && <Terminals data={data} refresh={refresh} />}
        {selected === "audit" && <Audit entries={data.audit} />}
      </>}
  </div>;
}
