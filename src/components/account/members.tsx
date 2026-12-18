/** 管理员按用户或角色核查授权范围，编辑统一进入同一授权表单。 */
import Link from "next/link";
import { Check, Pencil, Plus, Trash2 } from "lucide-react";
import { useState, type JSX } from "react";
import { can, permissionLabels, permissions, type AccountUser } from "@/domain/account";
import { systemHref } from "@/components/merchant-shell/navigation-items";
import { UserEditor, type EditTarget } from "./user-editor";
import type { AccountPanelProps } from "./profile";
import styles from "./system.module.css";

/** 用户列表不显示密码，初始管理员和本人没有直接编辑或删除入口。 */
export function Members({ data, refresh }: AccountPanelProps): JSX.Element {
  const [target, setTarget] = useState<EditTarget | null>(null);
  return <section className={styles.panel}>
    <header>
      <h2>工作台用户 <small>{data.users.length}</small></h2>
      <button type="button" className={styles.primary}
        onClick={/** 新用户默认为未勾选任何业务权限的店员。 */ (): void => setTarget({})}>
        <Plus size={17} />添加用户
      </button>
    </header>
    <table className={styles.table}>
      <thead><tr><th>用户名</th><th>角色</th><th>授权范围</th><th>状态</th><th>操作</th></tr></thead>
      <tbody>{data.users.map(/** 管理员权限自动覆盖全部门店。 */ (user): JSX.Element => {
        const admin = user.role === "admin";
        const self = user.id === data.account.userId;
        const monitoring = user.permissions.includes("monitor.view");
        return <tr key={user.id}>
          <td data-label="用户名">
            <strong className={styles.name}>
              <span className={styles.avatar}>{Array.from(user.username)[0]}</span>{user.username}
            </strong>
          </td>
          <td data-label="角色">{user.founder ? "初始管理员" : admin ? "管理员" : "店员"}</td>
          <td data-label="授权范围">{admin ? "全部门店及摄像头" :
            user.shopIds.length + " 家门店" + (monitoring ? user.limitedCameras ? " · 部分摄像头" : " · 门店监控" : "")}</td>
          <td data-label="状态"><span className={user.enabled ? styles.good : styles.muted}>{user.enabled ? "已启用" : "已停用"}</span></td>
          <td data-label="操作">
            {self ? <Link className={styles.link} href={systemHref("profile")}>个人中心</Link> :
              user.founder ? "受保护" : <div className={styles.actions}>
                <button type="button" className={styles.link}
                  onClick={/** 打开指定成员的权限表单。 */ (): void => setTarget({ user })}><Pencil size={14} />编辑</button>
                <button type="button" className={styles.dangerLink}
                  onClick={/** 删除需管理员本人另行确认。 */ (): void => setTarget({ user, remove: true })}>
                  <Trash2 size={14} />删除
                </button>
              </div>}
          </td>
        </tr>;
      })}</tbody>
    </table>
    {target && <UserEditor data={data} target={target} refresh={refresh}
      close={/** 卸载对话框销毁密码输入。 */ (): void => setTarget(null)} />}
  </section>;
}

/** 展示管理员固定权限与某位店员的授权差异，允许直接切换和编辑店员。 */
export function Roles({ data, refresh }: AccountPanelProps): JSX.Element {
  const staff = data.users.filter(/** 管理员固定为全权。 */ (user): boolean => user.role === "staff");
  const [id, setId] = useState(staff[0]?.id ?? "");
  const [editing, setEditing] = useState(false);
  const selected = staff.find(/** 仅使用当前管理快照中的成员。 */ (user): boolean => user.id === id);
  return <section className={styles.panel}>
    <header>
      <h2>功能权限</h2>
      <div className={styles.actions}>
        {selected && <select value={id} aria-label="选择店员"
          onChange={/** 切换店员时重新展示勾选结果。 */ (event): void => setId(event.currentTarget.value)}>
          {staff.map(/** 同名限制由服务端统一处理。 */ (user: AccountUser): JSX.Element =>
            <option value={user.id} key={user.id}>{user.username}{user.enabled ? "" : "（已停用）"}</option>)}
        </select>}
        <button type="button" className={styles.primary}
          onClick={/** 无店员时允许直接新增。 */ (): void => setEditing(true)}>
          {selected ? <><Pencil size={15} />编辑权限</> : <><Plus size={15} />添加店员</>}
        </button>
      </div>
    </header>
    <div className={styles.body}>
      <p>管理员可以访问全部门店。店员的功能权限仅适用于选中的门店。</p>
    </div>
    {selected?.limitedCameras && <div className={styles.body}><p>此店员原有的摄像头范围限制将保留。</p></div>}
    <table className={styles.matrix}>
      <thead><tr><th>功能</th><th>管理员</th><th>店员</th></tr></thead>
      <tbody>{permissions.map(/** 未选店员时显示店员可被授权的功能范围。 */ (permission): JSX.Element =>
        <tr key={permission}>
          <td>{permissionLabels[permission]}</td>
          <td><Check aria-label="已授权" size={16} /></td>
          <td>{selected ? can(selected, permission) ? <Check aria-label="已授权" size={16} /> : "—" :
            permission.startsWith("system.") ? "—" : "可授权"}</td>
        </tr>)}</tbody>
    </table>
    {editing && <UserEditor data={data} target={{ user: selected }} refresh={refresh}
      close={/** 关闭时保留原选择。 */ (): void => setEditing(false)} />}
  </section>;
}
