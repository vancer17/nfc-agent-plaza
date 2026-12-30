/** 自建应用的版本、发布和停用确认。标题及历史只读当前经营者有权看到的快照。 */
import type { FormEvent, ReactElement } from "react";
import { FolderOpen, History, Menu, Pencil } from "lucide-react";
import type { SqlApp, SqlOperation } from "@/domain/app-factory/sql-model";
import { Modal } from "./modal";
import { projectVisual } from "./project-art";
import s from "./workspace.module.css";

/** 仅在单一模态框中切换，避免焦点和返回操作混淆。 */
export type Panel = "versions" | "publish" | "pause" | "rename";

/** 真实写操作统一交到项目页，始终携带阅读时的版本号。 */
type Props = {
  app: SqlApp; busy: boolean; panel: Panel; live: boolean; label: string;
  setPanel: (next?: Panel) => void; run: (action: SqlOperation,title?: string) => Promise<void>;
  toggleMode: () => void; exit: () => void;
};

/** 当前营业版和开发草稿的入口、明示的对外变更以及最近发布记录。 */
export function ProjectSettings({app,busy,panel,live,label,setPanel,run,toggleMode,exit}: Props): ReactElement {
  const {icon:Icon,color}=projectVisual(app.draftTitle);
  /** 关闭面板，不写入版本。 */
  function close(): void { setPanel(); }
  /** 从设置子页返回版本列表。 */
  function versions(): void { setPanel("versions"); }
  /** 新名称只作用于草稿，发布更新后再同步侧栏。 */
  function rename(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const title=String(new FormData(event.currentTarget).get("title")??"").trim();
    if (title) void run("rename",title);
  }

  if (panel==="publish") return <Modal title={label} close={close}>
    <div className={s.row}><Icon color={color} size={24}/>
      <div className={s.grow}><h3>{app.draftTitle}</h3><p className={s.tiny}>V{app.version+1}</p></div>
      <span className={s.stamp+" "+s.ok}>检查通过</span></div>
    <div>
      <div className={s.dimrow}><span>使用门店</span><span>{app.shopName}</span></div>
      <div className={s.dimrow}><span>使用权限</span><span>仅本店经营者</span></div>
      <div className={s.dimrow}><span>营业记录</span><span>{app.version ? "保留已有记录" : "从空库开始"}</span></div>
    </div>
    <p className={s.tip+" "+s.caution}>试用记录不会带入营业版。请先试用关键操作，确认符合门店需求再启用。</p>
    <p className={s.row}><Menu size={16}/>{app.active ? "侧栏「我的应用」将同步更新。" : "启用后可从侧栏「我的应用」直接打开。"}</p>
    <div className={s.actions}><button className={s.out} onClick={close}>继续试用</button>
      <button className={s.primary} disabled={busy} onClick={/** 只有最终确认才发起发布。 */ (): void => {void run("publish");}}>
        {app.active ? "确认更新" : "确认启用"}</button></div>
  </Modal>;

  if (panel==="pause") return <Modal title="停用应用？" close={close}>
    <p>「{app.title}」将从侧栏「我的应用」移除。已有营业记录和草稿会保留，可在应用管理中重新启用。</p>
    <div className={s.actions}><button className={s.out} onClick={versions}>返回</button>
      <button className={s.danger} disabled={busy}
        onClick={/** 保留正式记录，只移除入口。 */ (): void => {void run("pause");}}>确认停用</button></div>
  </Modal>;

  if (panel==="rename") return <Modal title="重命名应用" close={close}>
    <form className={s.col} onSubmit={rename}><label className={s.field}>草稿名称
      <input type="text" name="title" defaultValue={app.draftTitle} required maxLength={20} pattern=".*\S.*" />
    </label><p className={s.tiny}>启用或发布更新后，侧栏显示新名称。</p>
      <div className={s.actions}><button type="button" className={s.out} onClick={versions}>返回</button>
        <button type="submit" disabled={busy} className={s.primary}>保存名称</button></div>
    </form>
  </Modal>;

  return <Modal title="版本与设置" close={close}>
    <div className={s.row}><Icon color={color} size={22}/><div className={s.grow}>
      <h3>{app.draftTitle}</h3><p className={s.tiny}>{app.shopName} · 开发草稿</p></div>
      {!live && app.hasDraft && <button className={s.out} onClick={/** 只重命名草稿。 */ (): void => setPanel("rename")}>
        <Pencil size={15}/>重命名</button>}
    </div>
    {app.versions.length ? <div>{[...app.versions].reverse().map(/** 将正在使用的版本标记清楚。 */ item =>
      <div key={item.version} className={s.item}>
        <History size={16}/>V{item.version}<span className={s.grow}>{item.title}</span>
        <span className={s.tiny}>{item.version===app.version ? app.active ? "使用中" : "已停用" : "历史版本"}</span>
      </div>)}</div> : <p className={s.tip}>尚未启用，仅能试用草稿。</p>}
    {app.active && <><button className={s.primary} onClick={toggleMode}>{live ? "进入开发草稿" : "打开营业版"}</button>
      <button className={s.danger} disabled={busy || (!!app.task && !app.task.error)}
        onClick={/** 打开停用二次确认。 */ (): void => setPanel("pause")}>停用应用</button></>}
    <button className={s.out} onClick={exit}><FolderOpen size={16}/>应用管理</button>
  </Modal>;
}
