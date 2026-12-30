/**
 * 应用工厂的对话、预览与正式使用。任务进度完全来自服务端，不按时间推断成功。
 * 页面切换会保留当前编辑中的表单，只有经营者确认后才执行发布和版本操作。
 */
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { ArrowLeft, ArrowUp, GitBranch, LoaderCircle, MessagesSquare, PanelsTopLeft, Plus, ShieldCheck, Sparkles, Square, Undo2 } from "lucide-react";
import { useUnsavedGuard } from "@/components/merchant-shell/use-unsaved-guard";
import { factoryPromptLimit, suggestions, type FactoryApp, type FactoryOperation } from "@/domain/app-factory/model";
import { submitPrompt, type FactoryClient } from "./input";
import { refreshAppLinks } from "./navigation";
import { Records } from "./records";
import { Release, type ReleasePage } from "./release";
import s from "./workspace.module.css";

/** 单一应用的读写入口。正式与草稿页面使用不同的组件实例。 */
type StudioProps = {
  initial: FactoryApp; live: boolean; api: FactoryClient;
  open: (app: FactoryApp, live?: boolean) => void; library: () => void;
};

/** 工厂长任务的可读名称，仅用于描述正在发生的动作。 */
const jobs = {
  /** 首次搭建。 */ create:"搭建应用",
  /** 继续对话。 */ modify:"修改草稿",
  /** 发布检查。 */ check:"检查草稿",
  /** 恢复缺失的绑定。 */ repair:"修复并重测",
  /** 切换正式版本。 */ publish:"发布应用",
} satisfies Record<NonNullable<FactoryApp["task"]>["action"], string>;

/** 管理同一草稿的版本操作和长任务重连，正式记录保持独立。 */
export function Studio({initial, live, api, open, library}: StudioProps): ReactElement {
  const [app, setApp] = useState(initial);
  const [panel, setPanel] = useState<ReleasePage | null>(null);
  const [side, setSide] = useState<"chat" | "preview">("preview");
  const [prompt, setPrompt] = useState("");
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const chatInput = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const confirmLeave = useUnsavedGuard(dirty || saving ? "还有记录未保存，确定离开吗？" : "");
  const locked = saving || pending;
  const task = live ? null : app.task;
  const busy = Boolean(task) || pending;
  const spec = live ? (app.active ? app.live : null) : app.spec;
  const suggestion = suggestions[app.spec.kind];
  const suggested = app.history.some(/** 已完成的示例不重复推荐。 */ (line): boolean => line.role === "user" && line.text === suggestion);

  useEffect(/** 每次回执后只安排一次读取，停止和卸载均让旧回执作废。 */ () => {
    if (!task || task.error || pending || offline) return;
    let disposed = false;
    const action = task.action;
    /** 重连仅查询任务状态，不重复执行任何写入。 */
    async function poll(): Promise<void> {
      try {
        const next = await api.get(app.id);
        if (disposed) return;
        setApp(next);
        if (next.task) return;
        if ((action === "check" || action === "repair") && next.check) setPanel("checks");
        else if (action === "publish" && next.active && !next.changed) { setPanel("success"); refreshAppLinks(); }
        else {
          setPanel(null);
          setSide("preview");
          if (action === "modify") setPrompt("");
        }
      } catch (cause) {
        if (!disposed) {
          setOffline(true);
          setError(cause instanceof Error ? cause.message : "暂时无法读取任务，请重连。");
        }
      }
    }
    const timer = window.setTimeout(/** 等上次读取结束后再请求下一次。 */ (): void => { void poll(); }, 1000);
    return /** 切换门店或手动终止后不恢复上一任务。 */ (): void => { disposed = true; window.clearTimeout(timer); };
  }, [api, app.id, task, pending, offline]);

  useEffect(/** 新的对话回执或从移动预览返回时定位最近一条。 */ (): void => {
    const area = messages.current;
    if (area) area.scrollTop = area.scrollHeight;
  }, [app.history, side, panel]);

  /** 所有操作携带当前快照版本。受理和完成均以返回的任务及业务状态为准。 */
  async function run(action: FactoryOperation, request?: string): Promise<void> {
    if (locked) return;
    setPending(true);
    setError("");
    try {
      const next = await api.run(app, action, request);
      setApp(next);
      setPanel(null);
      setOffline(false);
      if (action === "pause" || action === "rollback") refreshAppLinks();
      if (action === "pause") setPanel("paused");
      if (action === "rollback") setPanel("restored");
      if (action === "undo") setSide("preview");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作结果未确认，请刷新后核对。");
    } finally { setPending(false); }
  }

  /** 检查始终针对当前草稿，正式应用变更须经独立确认。 */
  function check(): void {
    if (app.check) setPanel("checks");
    else void run("check");
  }

  /** 仅在正式记录或样例存在未提交修改时提醒经营者。 */
  function exit(): void { if (confirmLeave()) library(); }

  /** 打开另一种使用方式，防止草稿字段或角色模拟进入正式界面。 */
  function switchMode(): void { if (confirmLeave()) open(app, !live); }

  /** 仅退出当前面板，保留被遮盖的记录与对话。 */
  function back(): void { setPanel(null); setError(""); }

  /** 支持手机切换到对话，桌面同时定位到输入框。 */
  function chat(): void {
    setSide("chat");
    if (!prompt && !suggested) setPrompt(suggestion);
    window.requestAnimationFrame(/** 等待窄屏切换后再聚焦输入。 */ (): void => chatInput.current?.focus());
  }

  /** 只把明确输入的需求交给模型，保留未能发出的请求。 */
  function send(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (prompt.trim()) void run("modify", prompt.trim());
  }

  /** 当前应用的变更与版本入口。 */
  function changes(): void { setPanel("changes"); }

  const visible = !task && !panel;
  const blocked = locked || Boolean(task);
  return <>
    <header className={s.toolbar}>
      <div className={s.row}>
        <button type="button" className={s.icon} aria-label={panel ? "返回工作区" : "返回应用管理"} disabled={locked}
          onClick={panel ? back : exit}><ArrowLeft size={17} /></button>
        <strong className={s.title}>{spec?.title ?? "正式应用"}</strong>
        {!live && <span className={s.stamp + " " + s.neutral}>{app.active && app.changed ? "更新草稿" : "草稿"}</span>}
      </div>
      <div className={s.actions}>
        {app.active && <button type="button" disabled={locked} className={s.out} onClick={switchMode}>
          {live ? "编辑草稿" : "打开正式版"}</button>}
        {!live && !panel && !task && <>
          {app.version > 0 && <button type="button" className={s.link} disabled={blocked} onClick={changes}><GitBranch size={15} />版本</button>}
          <button type="button" className={s.primary} onClick={check} disabled={blocked}>
            <ShieldCheck size={16} />{app.spec.kind === "laundry" ? "发布检查" : "试用检查"}</button>
        </>}
      </div>
    </header>
    {error && <div className={s.alert} role="alert">{error}
      {offline && <button className={s.link} type="button" onClick={/** 继续轮询同一任务。 */ (): void => { setOffline(false); setError(""); }}>重新连接</button>}</div>}
    {pending && <div className={s.announce} role="status">正在提交操作…</div>}
    {task ? <div className={s.scroll}>
      <section className={s.inner}><div className={s.panel + " " + s.col}>
        <div className={s.row}>{!task.error && !offline && <LoaderCircle size={20} className={s.spin} />}
          <h2>{jobs[task.action]}{task.error ? "未完成" : offline ? " · 等待重连" : "中"}</h2></div>
        <p role="status">{task.stage}</p>
        {task.error ? <p className={s.alert} role="alert">{task.error}</p>
          : <p className={s.tip}>可以离开此页，稍后从「应用管理」查看进度。</p>}
        <div className={s.actions}>
          <button className={s.out} type="button" disabled={locked} onClick={exit}>应用管理</button>
          {(!task.error || task.action !== "create") && <button className={s.out} type="button" disabled={locked}
            onClick={/** 停止后以服务端返回的草稿状态为准。 */ (): void => { void run("stop"); }}>
            <Square size={14} />{task.error ? "返回草稿" : "停止"}</button>}
          {task.error && <button className={s.primary} type="button" disabled={locked}
            onClick={/** 重试失败的同一操作。 */ (): void => { void run("retry"); }}>
            {task.action === "publish" ? "确认重新发布" : "重试"}</button>}
        </div>
      </div></section>
    </div> : panel && <Release app={app} page={panel} select={setPanel} back={back} library={exit}
      openLive={switchMode} run={run} busy={locked} check={check} />}
    {!spec ? <div className={s.inner}><p role="alert" className={s.tip}>正式入口尚未启用或已停用。请在应用管理查看当前版本。</p>
      <div className={s.actions}><button className={s.primary} onClick={exit}>应用管理</button></div></div>
      : <>
        {!live && visible && <div className={s.compact}><div className={s.toggle}>
          <button type="button" aria-pressed={side === "chat"}
            onClick={/** 手动切换不覆盖已经输入的内容。 */ (): void => setSide("chat")}><MessagesSquare size={16} />对话</button>
          <button type="button" aria-pressed={side === "preview"}
            onClick={/** 回到原记录继续编辑。 */ (): void => setSide("preview")}><PanelsTopLeft size={16} />预览</button>
        </div></div>}
        <div className={live ? s.scroll : s.studio} hidden={!visible} data-side={side}>
          {!live && <aside className={s.chat} aria-label="搭建对话">
            <div className={s.spread}><h3>搭建对话</h3>
              <button className={s.link} type="button" disabled={blocked} onClick={exit}>应用管理</button></div>
            <div className={s.messages} ref={messages}>
              {app.history.map(/** 只展示服务端已记账的需求和回执。 */ (line, index): ReactElement =>
                line.role === "user" ? <div className={s.bubble} key={index}>{line.text}</div>
                  : <div className={s.assistant} key={index}>
                    <div className={s.row}><span className={s.avatar}><Sparkles size={16} /></span><strong>应用工厂</strong></div>
                    <p>{line.text}</p></div>)}
              {app.canUndo && <button type="button" className={s.link} disabled={blocked}
                onClick={/** 服务器只撤销上次可逆的草稿变更。 */ (): void => { void run("undo"); }}>
                <Undo2 size={15} />撤销本次修改</button>}
            </div>
            <div className={s.promptarea}>
              {!suggested && <button type="button" className={s.soft + " " + s.wish} disabled={blocked}
                onClick={/** 点击推荐需求即发送，仍需后台完成并读取配置。 */ (): void => { setPrompt(suggestion); void run("modify", suggestion); }}>
                <Plus size={15} />{suggestion}</button>}
              <form className={s.compose} onSubmit={send}>
                <textarea rows={2} ref={chatInput} aria-label="修改应用的要求" placeholder="继续说说想怎么改…" maxLength={factoryPromptLimit}
                  disabled={blocked} value={prompt} onKeyDown={submitPrompt}
                  onChange={/** 保留本地未发送的文本。 */ (event): void => setPrompt(event.target.value)} />
                <div className={s.spread}><span className={s.tiny}>只修改当前草稿</span>
                  <button className={s.primary + " " + s.icon} aria-label="发送修改要求" type="submit" disabled={blocked || !prompt.trim()}>
                    <ArrowUp size={17} /></button></div>
              </form>
            </div>
          </aside>}
          <Records app={app} api={api} live={live} spec={spec} enabled={!busy && !panel} chat={chat} changes={changes}
            saving={saving} setSaving={setSaving} setDirty={setDirty} />
        </div>
      </>}
  </>;
}
