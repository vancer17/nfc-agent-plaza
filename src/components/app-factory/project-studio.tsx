/**
 * 自建应用开发与营业。页面只消费工厂的任务、检查和版本快照，
 * SQLPage 运行在独立无脚本框架内，版本变更后以原入口重新加载。
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  ArrowLeft, CheckCircle2, History, LoaderCircle, Maximize2, MessagesSquare, Minimize2, Monitor,
  PanelsTopLeft, Pencil, RefreshCw, Send, Smartphone, Sparkles, Square, Undo2,
} from "lucide-react";
import type { ProjectRequest, Projects } from "@/domain/app-factory/sql-client";
import type { SqlApp, SqlOperation } from "@/domain/app-factory/sql-model";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { FactoryIcon } from "./artwork";
import { Composer, SentFiles } from "./composer";
import { appHash, refreshAppLinks, switchHash } from "./navigation";
import { ProjectSettings, type Panel } from "./project-settings";
import s from "./workspace.module.css";

/** 初始快照只用于本次打开。停用后退出，发布后进入独立的营业视图。 */
type StudioProps = {
  initial: SqlApp; live: boolean; files?: File[]; api: Projects;
  open: (app: SqlApp, live: boolean) => void; library: () => void;
};

/** 只给出可改写的继续开发示例，不用标题推断生成任务或数据结构。 */
function exampleChange(app: SqlApp): string | undefined {
  const title = app.draftTitle;
  const history = app.history.map(/** 避免重复建议已经讨论过的改动。 */ turn => turn.text).join(" ");
  if (/预约/.test(title) && !history.includes("取消")) return "允许取消预约，取消后可以重新预订";
  if (/库存|出入库/.test(title) && !history.includes("低库存")) return "增加低库存筛选，只看库存不超过 6 件的商品";
  if (/汽修/.test(title) && !history.includes("预计交车")) return "增加选填的预计交车日期";
  if (/巡检/.test(title) && !history.includes("逾期")) return "增加逾期未复检的数量和筛选";
  if (!history.includes("备注")) return "给记录加一个选填的备注栏";
}

/** 数据区域和对话区域保持挂载，手机切页不会丢失表单。 */
export function ProjectStudio({initial,live,files,api,open,library}: StudioProps): ReactElement {
  const [app,setApp] = useState(initial);
  const [local,setLocal] = useState(files);
  const [panel,setPanel] = useState<Panel>();
  const [side,setSide] = useState<"chat"|"preview">("preview");
  const [full,setFull] = useState(false);
  const [phone,setPhone] = useState(false);
  const [reload,setReload] = useState(0);
  const [offline,setOffline] = useState(false);
  const [pending,setPending] = useState(false);
  const [error,setError] = useState("");
  const [dirty,setDirty] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const confirmLeave = useUnsavedGuard(dirty ? "还有表单未提交，确定离开吗？" : "");
  const task = live ? null : app.task;
  const running = !!task && !task.error;
  const blocked = running || pending;
  const name = live ? app.title : app.draftTitle;
  const current = app.active && !app.changed;
  const canPublish = app.hasDraft && app.checks.length>0 && (!task || task.action==="publish");
  const retryFiles = task?.error && task.action!=="publish" && !!app.history.at(-1)?.files.length;
  const base = "/api/merchant/app-factory/run/" + encodeURIComponent(app.shopId) + "/" + encodeURIComponent(app.id);
  const lastUser = app.history.map(/** 仅本轮回执可用本地预览。 */ line => line.role).lastIndexOf("user");

  useEffect(/** 切换应用后响应不能干扰刚打开的页面。 */ () => {
    alive.current=true;
    return /** 授权范围变化时弃用旧请求回执。 */ (): void => {alive.current=false;};
  }, []);

  useEffect(/** 同一页面的应用切换只变更锚点，补充工作台通用离开保护跳过的场景。 */ () => {
    if (!dirty) return;
    /** 不影响其他业务导航、下载和新窗口。 */
    function guard(event: MouseEvent): void {
      if (event.defaultPrevented || event.button!==0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      const link=event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.target || link.hasAttribute("download")) return;
      if (link.origin===location.origin && link.pathname===location.pathname && link.search===location.search &&
        link.hash!==location.hash && !confirmLeave()) {event.preventDefault();event.stopPropagation();}
    }
    document.addEventListener("click",guard,true);
    return /** 当前应用已退出。 */ (): void => document.removeEventListener("click",guard,true);
  }, [dirty,confirmLeave]);

  useEffect(/** 只查询当前任务，断线后由用户主动恢复，不重发写请求。 */ () => {
    if (!task || task.error || pending || offline) return;
    const controller = new AbortController();
    const action = task.action;
    /** 最新目录快照决定任务是否结束，不能用等待时间推算成功。 */
    async function poll(): Promise<void> {
      try {
        const next = await api.get(app.id,controller.signal);
        if (controller.signal.aborted) return;
        setApp(next);
        if (next.task) return;
        if (action==="publish" && next.active && !next.changed) {
          refreshAppLinks();
          open(next,true);
        } else { setSide("preview"); setFull(false); }
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "暂时无法读取任务进度。");
        setOffline(true);
      }
    }
    const timer=window.setTimeout(/** 每轮响应结束才调度下一次。 */ (): void => {void poll();},1300);
    return /** 中止旧请求，避免停止后又恢复上次进度。 */ (): void => {
      window.clearTimeout(timer); controller.abort();
    };
  }, [task,pending,offline,api,app.id,open]);

  useEffect(/** 新消息、手机切回对话时展示最近回执。 */ (): void => {
    const node = area.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [app.history.length,side,app.checks,full]);

  /** 所有操作都绑定当前快照，调用期间禁止重复提交。 */
  async function run(action: SqlOperation,title?: string): Promise<void> {
    if (pending || !confirmLeave()) return;
    setPending(true); setError(""); setPanel(undefined);
    try {
      const next = await api.run(app,action,title);
      if (!alive.current) return;
      setDirty(false); setOffline(false); setApp(next);
      if (action==="pause") {refreshAppLinks();library();return;}
      if (action==="undo") setLocal(undefined);
      if (action==="publish" && next.active && !next.task) {refreshAppLinks();open(next,true);return;}
      setSide("preview");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "未能确认结果，请重新打开应用核对。");
    } finally { setPending(false); }
  }

  /** 修改从当前草稿生成，不依赖正在营业的页面内容。 */
  async function submit(request: ProjectRequest): Promise<void> {
    if (!confirmLeave()) throw new Error("保留了当前表单，提交后可继续修改。");
    setPending(true);setError("");
    try {
      const next = await api.submit(request,app);
      if (!alive.current) return;
      setDirty(false);setLocal(request.files);setApp(next);setSide("preview");setOffline(false);
    } finally {setPending(false);}
  }

  /** 进入当前应用的另一种模式，重新获取后台可能已经变化的版本。 */
  function toggleMode(): void { if (confirmLeave()) switchHash(appHash(app.id,app.engine,!live)); }
  /** 退出应用时保留服务端已受理的任务。 */
  function exit(): void { if (confirmLeave()) library(); }
  /** 从固定入口重新装载，绝不重复上一次表单 POST。 */
  function refresh(): void { if (confirmLeave()) {setDirty(false);setReload(reload+1);} }
  /** 每个新文档只记录是否编辑，不读取、保存或发送表单值。 */
  function loaded(frame: HTMLIFrameElement): void {
    setDirty(false);
    /** 只监听用户改动的表单，不复制内容到工作台。 */
    function changed(): void { setDirty(true); }
    frame.contentDocument?.addEventListener("input",changed,{once:true});
    frame.contentDocument?.addEventListener("change",changed,{once:true});
  }

  const label = app.active ? "发布更新" : app.version ? "重新启用" : "启用应用";
  if (live && !app.active) return <div className={s.inner}>
    <p role="alert" className={s.tip}>此应用尚未启用或已停用。</p><button className={s.out} onClick={library}>应用管理</button></div>;

  return <>
    <header className={s.toolbar+" "+s.projectBar}>
      <button type="button" className={s.icon} aria-label="返回应用管理" onClick={exit}><ArrowLeft size={18}/></button>
      <strong className={s.title+" "+s.ellipsis} title={name}>{name}</strong>
      <span className={s.stamp+(live ? " "+s.ok : "")}>
        {live ? "已启用 · V"+app.version : running ? task.action==="publish" ? "发布中" : "搭建中" : app.active ? "修改草稿" : "草稿"}
      </span>
      <div className={s.actions}>
        {running ? task.action!=="publish" && <button type="button" className={s.out} disabled={pending}
          onClick={/** 等待服务端撤销任务后再展示旧版本。 */ (): void => {void run("stop");}}>
          <Square size={14}/>停止生成</button> : <>
          <button type="button" className={s.icon} aria-label="版本与设置" title="版本与设置" disabled={pending}
            onClick={/** 版本、重命名与停用在同一面板中。 */ (): void => setPanel("versions")}><History size={18}/></button>
          {live || current ? <button type="button" className={live ? s.out : s.primary} disabled={pending} onClick={toggleMode}>
            {live && <Pencil size={15}/>}{live ? "继续修改" : "打开应用"}</button>
            : canPublish && <button type="button" className={s.primary} disabled={pending}
              onClick={/** 只打开确认窗口，不在此提交发布任务。 */ (): void => setPanel("publish")}><Send size={15}/>{label}</button>}
        </>}
      </div>
    </header>
    {error && <div className={s.alert + " " + s.spread} role="alert">{error}
      {offline && <button className={s.link} onClick={/** 读回任务当前状态。 */ (): void => {setOffline(false);setError("");}}>重新连接</button>}
    </div>}
    {task?.error && <div className={s.alert+" "+s.spread} role="alert">
      <div className={s.grow}>{task.error}{retryFiles && " 请在对话中重新添加附件并发送。"}</div>
      {task.action!=="publish" && app.canGenerate && !retryFiles &&
        <button className={s.out} disabled={pending} onClick={/** 重试保留已受理的需求。 */ (): void => {void run("retry");}}>重试</button>}
    </div>}
    {!live && <div className={s.compact}><div className={s.toggle}>
      <button type="button" aria-pressed={side==="chat"} onClick={/** 保留预览页面。 */ (): void => {setFull(false);setSide("chat");}}>
        <MessagesSquare size={16}/>对话</button>
      <button type="button" aria-pressed={side==="preview"} onClick={/** 保留未提交的需求。 */ (): void => setSide("preview")}>
        <PanelsTopLeft size={16}/>预览</button>
    </div></div>}
    <div className={s.studio + " " + s.project} data-side={side} data-full={full || live}>
      {!live && <aside className={s.chat} aria-label="搭建对话">
        <div className={s.spread}><h3>搭建对话</h3>
          {app.canUndo && !running && <button className={s.link} disabled={blocked}
            onClick={/** 仅撤销草稿，营业版不会改变。 */ (): void => {void run("undo");}}><Undo2 size={15}/>撤销修改</button>}
        </div>
        <div className={s.messages} ref={area}>
          {app.history.map(/** 对齐对应的用户材料与实际回复。 */ (line,index) => line.role==="user"
            ? <div className={s.userMessage} key={index}><SentFiles items={line.files} local={index===lastUser ? local : undefined}/>
              {line.text && <p className={s.bubble}>{line.text}</p>}</div>
            : <div className={s.assistant} key={index}><strong className={s.row}><Sparkles size={16} color="var(--blue)"/>AI 应用工厂</strong>
              <p>{line.text}</p></div>)}
          {running ? <p className={s.row} role="status"><LoaderCircle className={s.spin} size={15}/>{task.stage}</p>
            : app.checks.length>0 && <details className={s.checks}><summary>
              <CheckCircle2 size={16}/>{app.checks.length} 项检查通过</summary>
              <ul>{app.checks.map(/** 展示平台实际执行的检查。 */ (check,i) => <li key={i}>{check}</li>)}</ul>
            </details>}
        </div>
        {!running && (app.canGenerate ? <div className={s.promptarea}>
          <Composer editing disabled={pending} submit={submit} suggestion={exampleChange(app)}
            previous={task?.error && task.action!=="publish" ? app.history.at(-1)?.text : undefined}/>
        </div> : <p className={s.tip}>本店暂未开放继续修改。已启用的应用可正常使用。</p>)}
      </aside>}
      <section className={s.preview+" "+s.viewer} aria-label={live ? "营业应用" : "试用预览"}>
        <div className={s.spread}>
          <div className={s.row}><h3>{live ? app.shopName : "应用预览"}</h3>
            <span className={s.stamp+" "+(live ? s.ok : s.pending)}>{live ? "营业版" : "试用数据"}</span></div>
          {!running && <div className={s.row}>
            {!live && <div className={s.toggle+" "+s.screenSize}>
              <button aria-label="电脑预览" aria-pressed={!phone} onClick={/** 使用可用宽度。 */ (): void => setPhone(false)}><Monitor size={16}/></button>
              <button aria-label="手机预览" aria-pressed={phone} onClick={/** 在同一预览页模拟窄屏。 */ (): void => setPhone(true)}><Smartphone size={16}/></button>
            </div>}
            {(live || app.hasDraft) && <button className={s.icon} aria-label="刷新应用" title="刷新应用" onClick={refresh}><RefreshCw size={17}/></button>}
            {!live && <button className={s.icon+" "+s.screenSize} aria-label={full ? "返回对话" : "展开预览"}
              onClick={/** 不重新挂载业务页面。 */ (): void => setFull(!full)}>{full ? <Minimize2 size={17}/> : <Maximize2 size={17}/>}</button>}
          </div>}
        </div>
        {running ? <div className={s.build}><FactoryIcon/><h2>{task.stage}</h2>
          <p className={s.muted}>{offline ? "连接已中断，请重新连接查看进度。" : "可以先离开，稍后从「应用管理」查看进度。"}</p>
          {app.active && task.action!=="publish" && <button className={s.out} onClick={toggleMode}>打开营业版</button>}
        </div> : live || app.hasDraft ?
          <iframe key={app.revision+":"+reload} title={name+(live ? "营业版" : "试用版")} className={s.frame} data-phone={phone}
            sandbox="allow-forms allow-same-origin" src={base+(live ? "/live" : "/draft")+"/index.sql"}
            onLoad={/** 监听本次文档的编辑状态。 */ event => loaded(event.currentTarget)}/>
          : <div className={s.build}><h2>还没有可试用的草稿</h2>
            <button className={s.out} onClick={/** 移动端打开续改对话。 */ (): void => {setSide("chat");setFull(false);}}>继续对话</button>
          </div>}
      </section>
    </div>
    {panel && <ProjectSettings panel={panel} setPanel={setPanel} app={app} live={live} label={label}
      busy={pending} run={run} toggleMode={toggleMode} exit={exit}/>}
  </>;
}
