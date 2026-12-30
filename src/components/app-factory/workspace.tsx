/**
 * AI 应用工厂工作台。门店变更时销毁旧会话，单店地址只保存应用编号与使用方式。
 * 门店清单由工作台提供，所有数据仍须重新经过工厂接口鉴权。
 */
"use client";

import { useEffect, useMemo, useState, type ReactElement } from "react";
import Link from "next/link";
import { ArrowLeft, Blocks, ChevronRight, FolderOpen, LoaderCircle, Plus, RefreshCw } from "lucide-react";
import { ShopScopeSelect } from "@/components/merchant-dashboard/shop-scope-select";
import { factoryApi } from "@/domain/app-factory/client";
import { factoryPath } from "@/domain/agent-catalog";
import type { FactoryApp } from "@/domain/app-factory/model";
import type { FactoryClient } from "./input";
import { Start } from "./start";
import { Studio } from "./studio";
import s from "./workspace.module.css";

/** 当前授权范围和经营者有权切换的店。 */
type FactoryProps = { shopId: string | null; shopName: string; shops: {id: string; name: string}[] };

/** 同一应用分开打开草稿预览与正式使用。 */
type Screen = "start" | "library" | { app: FactoryApp; live: boolean };

/** 门店切换连同附件、旧请求结果和未提交记录一起隔离。 */
export function FactoryWorkspace(props: FactoryProps): ReactElement {
  return <Workspace key={props.shopId ?? ""} {...props} />;
}

/** 单店首页、全店只读目录和选中应用共用工作台边框。 */
function Workspace({ shopId, shopName, shops }: FactoryProps): ReactElement {
  const api = useMemo(/** 提供当前门店专属客户端。 */ (): FactoryClient => factoryApi(shopId), [shopId]);
  const [view, setView] = useState<Screen>(shopId ? "start" : "library");
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  /** 仅在当前工作台内变更锚点。已发布应用的入口不随版本号变化。 */
  function go(next: Screen): void {
    const url = new URL(window.location.href);
    if (typeof next !== "string") {
      url.searchParams.delete("scope");
      url.searchParams.set("shop", next.app.shopId);
    }
    url.hash = typeof next === "string" ? "" : "app/" + encodeURIComponent(next.app.id) + (next.live ? "/live" : "/draft");
    window.history.replaceState(window.history.state, "", url);
    setError("");
    setView(next);
  }

  useEffect(/** 刷新时重新校验原门店与应用，不从浏览器缓存恢复权限。 */ () => {
    if (!shopId) return;
    const parts = /^#app\/([\w-]+)\/(live|draft)$/.exec(window.location.hash);
    if (!parts) return;
    const [, id, mode] = parts;
    let disposed = false;
    /** 深链失效时让经营者返回目录，不自动回退到其他版本。 */
    async function restore(): Promise<void> {
      setOpening(true);
      try {
        const app = await api.get(id);
        if (!disposed) setView({ app, live: mode === "live" });
      } catch (cause) {
        if (!disposed) {
          setError(cause instanceof Error ? cause.message : "暂时无法打开应用。");
          setView("library");
        }
      } finally {
        if (!disposed) setOpening(false);
      }
    }
    void restore();
    return /** 离开本店后不接收旧应用数据。 */ (): void => { disposed = true; };
  }, [api, shopId]);

  /** 切换到选中应用的独立工作区。 */
  function open(app: FactoryApp, live = false): void { go({ app, live }); }
  /** 退出应用或回到目录。 */
  function library(): void { go("library"); }
  /** 清空当前应用选择。 */
  function start(): void { go("start"); }

  return <section className={s.page} aria-label="AI 应用工厂">
    {opening ? <p className={s.inner} role="status">正在打开本店应用…</p>
      : typeof view !== "string" ? <Studio key={view.app.id + String(view.live)} initial={view.app} live={view.live}
        api={api} library={library} open={open} />
      : <>
        <header className={s.toolbar}>
          <div className={s.row}>
            {view === "library" && shopId && <button type="button" onClick={start} className={s.icon} aria-label="返回应用工厂">
              <ArrowLeft size={17} /></button>}
            <strong className={s.title}>{view === "library" ? "我的应用" : "AI 应用工厂"}</strong>
          </div>
          <ShopScopeSelect action={factoryPath} shops={shops} selected={shopId ?? ""} />
          {shopId && (view === "library"
            ? <button type="button" className={s.primary} onClick={start}><Plus size={16} />新建应用</button>
            : <button type="button" className={s.out} disabled={busy} onClick={library}><FolderOpen size={16} />我的应用</button>)}
        </header>
        {error && <p role="alert" className={s.alert}>{error}</p>}
        {view === "library"
          ? <Library shopName={shopName} api={api} all={!shopId} open={open} start={start} />
          : <Start api={api} open={open} busy={busy} setBusy={setBusy} />}
      </>}
  </section>;
}

/** 应用目录的单店打开动作和全店只读边界。 */
type LibraryProps = {
  shopName: string; api: FactoryClient; all: boolean;
  open: (app: FactoryApp, live?: boolean) => void; start: () => void;
};

/** 显示真实版本和任务状态，跨店入口只切换门店。 */
function Library({ shopName, api, all, open, start }: LibraryProps): ReactElement {
  const [apps, setApps] = useState<FactoryApp[] | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [selection, setSelection] = useState<{id:string; live:boolean}>();

  useEffect(/** 从目录重新进入时同步当前应用，避免按旧状态打开已停用或刚刚更新的版本。 */ () => {
    if (!selection || all) return;
    let disposed = false;
    const { id, live } = selection;
    api.get(id).then(/** 只进入当前选择的版本。 */ (next): void => {
      if (!disposed) open(next, live);
    }).catch(/** 不回退到目录里的旧快照。 */ (cause:unknown): void => {
      if (!disposed) {
        setError(cause instanceof Error ? cause.message : "暂时无法打开应用。");
        setSelection(undefined);
      }
    });
    return /** 禁止已经离开的目录继续导航。 */ (): void => { disposed = true; };
  }, [api, all, open, selection]);

  useEffect(/** 返回目录或主动刷新时重读任务和版本。 */ () => {
    let disposed = false;
    api.list().then(/** 避免已卸载页面结果回流。 */ (items): void => {
      if (!disposed) setApps(items);
    }).catch(/** 不可用的目录与真正的空目录分开展示。 */ (cause: unknown): void => {
      if (!disposed) setError(cause instanceof Error ? cause.message : "暂时无法加载应用目录。");
    });
    return /** 终止当前门店上一轮目录的接收。 */ (): void => { disposed = true; };
  }, [api, refresh]);

  /** 手动同步正在搭建的应用。 */
  function reload(): void { setError(""); setApps(null); setRefresh(refresh + 1); }

  return <div className={s.scroll}><div className={s.inner}>
    <div className={s.spread}>
      <h2>{shopName}</h2><button type="button" className={s.link} disabled={!!selection} onClick={reload}><RefreshCw size={15} />刷新目录</button>
    </div>
    {all && <p className={s.tip}>所有门店只读。切换到一家门店后，可以搭建、试用和发布应用。</p>}
    <div className={s.panel}>
      {error ? <p role="alert">{error}</p> : !apps || selection ? <div role="status" className={s.row}>
        <LoaderCircle className={s.spin} size={16} />{selection ? "正在打开应用…" : "正在读取应用…"}</div>
        : !apps.length ? <div className={s.col + " " + s.center}>
          <span className={s.letters}><FolderOpen size={25} /></span><h3>这里会保留你搭建的应用</h3>
          {!all && <button type="button" className={s.primary} onClick={start}><Plus size={16} />搭建第一个应用</button>}
        </div>
        : apps.map(/** 应用草稿和正式入口同时保留，明确当前版本。 */ (app): ReactElement =>
          <div key={app.id} className={s.item + " " + s.wrap}>
            <span className={s.avatar}><Blocks size={16} /></span>
            <div className={s.grow}>
              <strong>{app.active && app.live ? app.live.title : app.spec.title}</strong>
              <p className={s.tiny}>{app.shopName} · {app.version ? "v" + app.version + (app.active ? " 已启用" : " 已停用") : "未发布"}</p>
              {app.task && <p className={s.tiny}>{app.task.error ? "任务未完成" : app.task.stage}</p>}
            </div>
            {all ? <Link className={s.switchShop} href={factoryPath + "?" + new URLSearchParams({ shop: app.shopId })}>
              切到单店<ChevronRight size={16} /></Link> : <div className={s.actions}>
              <button type="button" className={s.out} onClick={/** 使用目录所选应用的当前草稿。 */ (): void => setSelection({id:app.id, live:false})}>
                {app.task ? "查看任务" : app.changed || !app.active ? "继续搭建" : "编辑草稿"}
              </button>
              {app.active && <button type="button" className={s.primary} onClick={/** 正式应用独立于当前草稿。 */ (): void => setSelection({id:app.id, live:true})}>
                打开应用<ChevronRight size={16} /></button>}
            </div>}
          </div>)}
    </div>
  </div></div>;
}
