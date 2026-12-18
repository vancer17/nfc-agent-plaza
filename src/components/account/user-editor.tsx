/** 本地用户编辑。门店与功能一起授权，需复核时在同一对话框内独立收取管理员密码。 */
import { X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { permissionLabels, permissions, type AccountDashboard, type AccountUser, type Permission } from "@/domain/account";
import { accountRequest, needsPassword, notice } from "./client";
import type { AccountPanelProps } from "./profile";
import styles from "./system.module.css";

/** 未传成员时新建，删除模式需要指定成员。 */
export type EditTarget = { user?: AccountUser; remove?: false } | { user: AccountUser; remove: true };
/** 系统管理与角色权限共用对话框。 */
interface EditorProps extends AccountPanelProps {
  target: EditTarget;
  close: () => void;
}
/** 店员按门店授权，历史摄像头限制由服务端保留。 */
type Scope = Pick<AccountUser, "shopIds" | "permissions">;
/** 确认步骤只保存非敏感摘要，初始密码留在原表单。 */
interface Confirmation {
  username: string;
  prompt: string;
  reset: boolean;
  enabled: boolean;
}

/** 前置权限尚未授予时禁选相关操作，跨店内容需要选中全部门店。 */
function available(key: Permission, granted: Permission[], allShops: boolean): boolean {
  if (key.startsWith("system.")) return false;
  if (key === "store.manage") return granted.includes("store.view");
  if (key === "content.manage") return allShops;
  return key === "monitor.view" || !key.startsWith("monitor.") || granted.includes("monitor.view");
}

/** 收窄门店或撤销前置权限时清理从属功能。 */
export function constrain(scope: Scope, shops: AccountDashboard["shops"]): Scope {
  const shopIds = shops.filter(/** 剔除不再属于当前组织的门店。 */ (shop): boolean => scope.shopIds.includes(shop.id))
    .map(/** 只传递门店标识。 */ (shop): string => shop.id);
  const all = shops.length > 0 && shopIds.length === shops.length;
  const granted = permissions.filter(
    /** 禁止隐式授予前置权限。 */
    (key): boolean => scope.permissions.includes(key) && available(key, scope.permissions, all),
  );
  return { shopIds, permissions: granted };
}

/** 添加或移除单项选择，保留其他已勾选项。 */
function toggle<T extends string>(items: T[], key: T): T[] {
  return items.includes(key) ? items.filter(/** 移除目标项。 */ (item): boolean => item !== key) : [...items, key];
}

/** 监控子权限始终保留在原位置，勾选实时监控只改变可选状态。 */
function Grants({ scope, shops, limited, change }: {
  scope: Scope; shops: AccountDashboard["shops"]; limited: boolean; change: (next: Scope) => void;
}): JSX.Element {
  const all = shops.length > 0 && scope.shopIds.length === shops.length;

  /** 经营与监控功能共用权限定义，系统管理功能只随管理员角色授权。 */
  function options(monitor: boolean): JSX.Element {
    return <div className={styles.checks}>
      {permissions.map(/** 按业务组保留授权清单的定义顺序。 */ (key): JSX.Element | null =>
        key.startsWith("system.") || key.startsWith("monitor.") !== monitor ? null :
          <label key={key}><input type="checkbox" checked={scope.permissions.includes(key)}
            disabled={!available(key, scope.permissions, all)}
            onChange={/** 撤销前置权限后禁用相关操作。 */ (): void =>
              change({ ...scope, permissions: toggle(scope.permissions, key) })} />{permissionLabels[key]}</label>)}
    </div>;
  }

  return <>
    <section className={styles.group}>
      <h3>可访问门店 <small>已选 {scope.shopIds.length} / {shops.length}</small></h3>
      <div className={styles.checks}>
        {shops.map(/** 不自动选择新增门店。 */ (shop): JSX.Element =>
          <label key={shop.id}><input type="checkbox" checked={scope.shopIds.includes(shop.id)}
            onChange={/** 授权仅应用于用户明确选中的门店。 */ (): void =>
              change({ ...scope, shopIds: toggle(scope.shopIds, shop.id) })} />{shop.name}</label>)}
      </div>
      {!shops.length && <p>当前没有可分配的门店，请先在门店管理中创建门店。</p>}
    </section>
    <section className={styles.group}>
      <h3>功能权限</h3>
      {options(false)}
      <p>管理门店需先勾选查看权限。管理内容需选中全部门店。</p>
    </section>
    <section className={styles.group}>
      <h3>门店监控</h3>
      {options(true)}
      <p>{limited ? "此店员原有的摄像头范围限制将保留。" : "实时监控覆盖所选门店已接入和后续新增的全部摄像头。"}</p>
    </section>
  </>;
}

/** 保存时由服务端判断是否需重新验证。返回编辑保留原表单，退出复核销毁管理员密码。 */
export function UserEditor({ data, target, close, refresh }: EditorProps): JSX.Element {
  const { user, remove } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const edit = useRef<HTMLFormElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const save = useRef<HTMLButtonElement>(null);
  const [admin, setAdmin] = useState(user?.role === "admin");
  const [scope, setScope] = useState<Scope>(/** 编辑管理员切换为店员时从空授权开始。 */ (): Scope =>
    constrain(user?.role === "staff" ? user : { permissions: [], shopIds: [] }, data.shops));
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const verifying = remove || !!confirmation;
  const title = remove ? "删除用户" : verifying ? "确认管理员身份" : user ? "编辑用户" : "添加用户";

  useEffect(
    /** 利用原生模态框管理焦点、键盘与页面遮罩。 */
    () => {
      const node = dialog.current;
      node?.showModal();
      /** 离开当前工作台页面时清理对话框。 */
      return (): void => node?.close();
    }, [],
  );

  useEffect(/** 复核开始或验证失败时定位到密码输入。 */ (): void => {
    if (verifying && !busy) password.current?.focus();
  }, [verifying, busy]);

  /** 取消验证仅返回编辑，保留滚动位置与已填资料。 */
  function cancel(): void {
    if (busy) return;
    if (!confirmation) return close();
    setConfirmation(null);
    setError("");
    requestAnimationFrame(/** 表单恢复可见后定位保存按钮。 */ (): void => save.current?.focus());
  }

  /** 初次保存只提交店员资料。复核时随本次请求单独发送管理员密码。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!remove && !admin && (!scope.shopIds.length || !scope.permissions.length)) {
      setError("请至少选择一家门店和一项功能权限。");
      return;
    }
    const currentPassword = password.current?.value;
    if (password.current) password.current.value = "";
    const input = new FormData(edit.current ?? event.currentTarget);
    const username = String(input.get("username")).trim();
    const enabled = input.has("enabled");
    const nextPassword = String(input.get("password") ?? "") || undefined;
    setBusy(true);
    setError("");
    try {
      if (remove) {
        await accountRequest("delete", { id: user.id, currentPassword });
      } else {
        await accountRequest("save", {
          id: user?.id, username, password: nextPassword, role: admin ? "admin" : "staff",
          enabled, currentPassword, ...admin ? { permissions: [], shopIds: [] } : scope,
        });
      }
      refresh(remove ? "用户已删除。" : user ? "用户设置已保存，原登录已失效。" : "用户已添加。");
    } catch (err) {
      if (!verifying && needsPassword(err)) {
        setConfirmation({ username, prompt: notice(err), reset: !!user && !!nextPassword, enabled });
      } else setError(notice(err));
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="member-title" className={styles.dialog} data-confirm={verifying}
    onCancel={/** 允许用 Esc 返回编辑。 */ (event): void => { event.preventDefault(); cancel(); }}>
    <header><h2 id="member-title">{title}</h2>
      <button type="button" className={styles.icon} aria-label="关闭" disabled={busy} onClick={close}><X size={19} /></button>
    </header>
    {!remove && <form ref={edit} id="member-edit" method="post" hidden={verifying} className={styles.scroll}
      onSubmit={/** 保留原生输入校验。 */ (event): void => { void submit(event); }}>
      <fieldset disabled={busy}>
        <div className={styles.fields}>
          <label>用户名
            <input name="username" required minLength={3} maxLength={40} autoComplete="off"
              defaultValue={user?.username} placeholder="3 至 40 个字符" autoCapitalize="off" spellCheck={false} />
          </label>
          <label>{user ? "重置密码" : "初始密码"}
            <input type="password" name="password" autoComplete="new-password" required={!user}
              minLength={12} maxLength={128} placeholder={user ? "留空保持原密码" : "至少 12 个字符"} />
          </label>
        </div>
        <div className={styles.fields}>
          <label>角色
            <select value={admin ? "admin" : "staff"} onChange={/** 分开保存店员勾选状态。 */ (event): void =>
              setAdmin(event.currentTarget.value === "admin")}>
              <option value="staff">店员</option><option value="admin">管理员</option>
            </select>
          </label>
          <label className={styles.enabled}><input type="checkbox" name="enabled" defaultChecked={user?.enabled ?? true} />启用此用户</label>
        </div>
        {admin ? <p className={styles.warning}>管理员可访问全部门店和摄像头，还能管理其他用户及权限。</p> :
          <Grants scope={scope} shops={data.shops} limited={!!user?.limitedCameras}
            change={/** 去除超出已选范围的草稿。 */ (next): void => setScope(constrain(next, data.shops))} />}
        {user && <p>保存后，该用户需在所有设备上重新登录。</p>}
      </fieldset>
    </form>}
    {verifying && <form id="member-confirm" method="post" className={styles.scroll}
      onSubmit={/** 密码仅参与此次确认。 */ (event): void => { void submit(event); }}>
      <fieldset disabled={busy}>
        {remove ? <p>确认删除用户「{user.username}」？该用户的所有设备将立即退出登录，门店资料会保留。</p> :
          confirmation && <div className={styles.summary}>
            <strong>{user ? "修改" : "创建"}{admin ? "管理员" : "店员"}「{confirmation.username}」</strong>
            <p>{admin ? "全部门店及摄像头" : scope.shopIds.length + " 家门店 · " + scope.permissions.length + " 项权限"}
              {confirmation.reset && " · 重置密码"}{!confirmation.enabled && " · 停用账户"}</p>
            <p>{confirmation.prompt}</p>
          </div>}
        <input type="hidden" name="username" value={data.account.username} autoComplete="username" />
        <label>当前管理员密码
          <input type="password" ref={password} name="currentPassword" autoComplete="current-password"
            maxLength={128} required placeholder="请输入你自己的密码以确认操作" />
        </label>
      </fieldset>
    </form>}
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <footer>
      <button type="button" className={styles.secondary} disabled={busy} onClick={cancel}>{confirmation ? "返回编辑" : "取消"}</button>
      <button type="submit" ref={save} form={verifying ? "member-confirm" : "member-edit"}
        className={remove ? styles.danger : styles.primary} disabled={busy}>
        {busy ? "正在提交…" : remove ? "确认删除" : verifying ? "确认保存" : "保存"}
      </button>
    </footer>
  </dialog>;
}
