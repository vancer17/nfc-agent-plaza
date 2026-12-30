/** 应用工厂的核验回执、版本差异与正式操作确认。任何真实发布都需要独立确认。 */
import { CircleCheck, LockKeyhole, Rocket, ShieldCheck, TriangleAlert, WandSparkles } from "lucide-react";
import type { ReactElement } from "react";
import type { FactoryApp, FactoryOperation } from "@/domain/app-factory/model";
import s from "./workspace.module.css";

/** 工作区覆盖页。核验、确认与完成分别对应不同的服务器事实。 */
export type ReleasePage = "checks" | "changes" | "publish" | "success" | "pause" | "paused" | "rollback" | "restored";

/** 上层负责提交带版本的请求，此处只负责当前经营者确认的操作。 */
type Props = {
  app: FactoryApp; page: ReleasePage; select: (page: ReleasePage) => void; back: () => void;
  library: () => void; openLive: () => void; run: (action: FactoryOperation) => Promise<void>;
  busy: boolean; check: () => void;
};

/** 对比正式与草稿稳定键，展示新增字段、改名及收紧的可见范围。 */
function Changes({ app }: {app: FactoryApp}): ReactElement {
  const { live, spec } = app;
  const items: [string, string][] = [
    ["当前版本", app.version ? "v" + app.version + (app.active ? " · 已启用" : " · 已停用") : "尚未发布"],
    ["应用内容", "登记、列表、详情和进度修改"],
  ];
  if (live && live.title !== spec.title) items.push(["名称", live.title + " → " + spec.title]);
  const added: string[] = [];
  for (const column of spec.fields) {
    const old = live?.fields.find(/** 忽略展示顺序和可变标签。 */ (field): boolean => field.key === column.key);
    if (!old) added.push(column.label + (column.internal ? "（仅店内）" : ""));
    else {
      if (old.label !== column.label) items.push(["改名", old.label + " → " + column.label]);
      if (!old.internal && column.internal) items.push(["仅店内", column.label]);
    }
  }
  if (added.length) items.push([live ? "新增选填" : "登记字段", added.join("、")]);
  items.push(["试用样例", "不带入正式应用"], ["正式记录", live ? "保留已有记录，新增字段留空" : "新应用从空表开始"]);
  return <div>{items.map(/** 标题和详情均来自本次发布的快照。 */ ([label, detail], i): ReactElement =>
    <div className={s.dimrow} key={i}><span>{label}</span><span>{detail}</span></div>)}</div>;
}

/** 将检查失败、复测、明确授权和完成回执分开，避免对话触发正式写入。 */
export function Release({ app, page, select, back, library, openLive, run, busy, check }: Props): ReactElement {
  const report = app.check;
  const laundry = app.spec.kind === "laundry";
  const changed = !app.active || app.changed;
  const cancel = <button type="button" disabled={busy} className={s.out} onClick={back}>返回预览</button>;
  const directory = <button type="button" disabled={busy} className={s.out} onClick={library}>我的应用</button>;
  const launch = <button type="button" disabled={busy} className={s.primary} onClick={openLive}>打开应用</button>;
  const publishing = page === "publish";
  const paused = page === "paused";
  const rollback = page === "rollback";
  return <div className={s.scroll}><section className={s.inner}>
    {page === "checks" && report ? <div className={s.panel + " " + s.col}>
      <div className={s.spread}>
        <h2>{report.passed ? "内部试用检查通过" : "检查未通过"}</h2>
        <span className={s.stamp + " " + (report.passed ? s.ok : s.pending)}>{report.passed ? "已通过" : "发布已暂停"}</span>
      </div>
      <div>{report.items.map(/** 只呈现已经执行过的检查和可核对的结果。 */ (item): ReactElement =>
        <div className={s.step} key={item.label}>
          {item.ok ? <CircleCheck size={16} className={s.green} aria-label="通过" /> :
            <TriangleAlert size={16} className={s.amber} aria-label="未通过" />}
          <div className={s.grow}><strong>{item.label}</strong><p className={s.muted}>{item.detail}</p></div>
        </div>)}</div>
      <p className={s.tip + (report.passed ? "" : " " + s.caution)}>
        {!report.passed ? "将重新同步单号约束和字段绑定，再次检查。若原列被删除，请联系管理员恢复数据。" :
          laundry ? "店员授权、顾客查单和 NFC 不在本次发布范围。" : "本场景仅支持试用，不能发布。"}
      </p>
      <div className={s.actions}>
        {cancel}
        {!report.passed ? <button type="button" className={s.primary} disabled={busy}
          onClick={/** 由工作台重新同步绑定并复跑检查。 */ (): void => { void run("repair"); }}>
          <WandSparkles size={15} />修复并重测</button> : !laundry ? directory : changed ?
          <button type="button" className={s.primary} disabled={busy}
            onClick={/** 先核对发布范围。 */ (): void => select("publish")}><ShieldCheck size={16} />确认发布范围</button>
          : launch}
      </div>
    </div> : page === "success" || paused || page === "restored" ? <div className={s.panel + " " + s.col + " " + s.center}>
      <CircleCheck className={s.green} size={34} />
      <h2>{paused ? "正式入口已停用" : (page === "restored" ? "已回退至 v" : "已发布 v") + app.version}</h2>
      <p>{app.live?.title} · {app.shopName}</p>
      <p className={s.tip}>{paused ? "已保留草稿和已有正式记录，重新启用需再次确认。" :
        "仅本店经营者可用。试用样例与正式记录分别保存。"}</p>
      <div className={s.actions}>{directory}{paused ? cancel : launch}</div>
    </div> : page === "pause" || rollback ? <div className={s.panel + " " + s.col}>
      <h2>{rollback ? "回退至 v" + (app.version - 1) + "？" : "停用正式入口？"}</h2>
      <p>{app.live?.title} · {app.shopName} · v{app.version}</p>
      <p className={s.tip + " " + s.caution}>{rollback ? "正式入口将恢复上一版配置。保留业务记录和新增列，当前草稿仍可编辑。" :
        "停用后无法再打开正式应用。工单和草稿会保留，重新启用前需再次检查。"}</p>
      <div className={s.actions}>
        <button type="button" disabled={busy} className={s.out} onClick={/** 不改变当前正式版本。 */ (): void => select("changes")}>取消</button>
        <button type="button" disabled={busy} className={s.out + " " + s.danger}
          onClick={/** 确认后只执行当前版本操作。 */ (): void => { void run(rollback ? "rollback" : "pause"); }}>
          {rollback ? "确认回退" : "确认停用"}</button>
      </div>
    </div> : <div className={s.panel + " " + s.col}>
      <h2>{publishing ? "确认发布范围" : "当前版本变更"}</h2>
      <p className={s.muted}>{app.spec.title} · {app.shopName}</p>
      <Changes app={app} />
      {laundry ? <div className={s.check}>
        <LockKeyhole size={16} /><div className={s.grow}><strong>仅我在本店使用</strong>
          <p className={s.tiny}>经营者 · 内部工作台</p></div><CircleCheck size={16} className={s.green} />
      </div> : <p className={s.tip}>本场景只开放草稿试用。</p>}
      {app.active && !publishing && <div className={s.row}>
        {app.previous && <button type="button" disabled={busy} className={s.out}
          onClick={/** 先告知回退后果。 */ (): void => select("rollback")}>回退上一版</button>}
        <button type="button" disabled={busy} className={s.danger}
          onClick={/** 明确确认后才停用。 */ (): void => select("pause")}>停用应用</button>
      </div>}
      <div className={s.actions}>{cancel}
        {publishing && laundry && report?.passed && changed ?
          <button className={s.primary} type="button" disabled={busy} onClick={/** 只在经营者点击时发布。 */ (): void => { void run("publish"); }}>
            <Rocket size={15} />确认发布</button> :
          <button className={s.primary} type="button" disabled={busy} onClick={check}><ShieldCheck size={15} />{laundry ? "发布检查" : "试用检查"}</button>}
      </div>
    </div>}
  </section></div>;
}
