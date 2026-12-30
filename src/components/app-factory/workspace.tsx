/**
 * AI 应用工厂工作台。目录统一展示新旧引擎，应用深链由各自的接口恢复。
 * 经营者切店时销毁整个工作区，附件、请求、未提交记录都不会进入另一家店。
 */
"use client";

import { useEffect, useMemo, useState, type ReactElement } from "react";
import { ArrowLeft, FolderOpen, Plus, RefreshCw } from "lucide-react";
import { ShopScopeSelect } from "@/components/merchant-dashboard/shop-scope-select";
import { factoryApi } from "@/domain/app-factory/client";
import { projectsApi } from "@/domain/app-factory/sql-client";
import { factoryPath } from "@/domain/agent-catalog";
import type { FactoryApp } from "@/domain/app-factory/model";
import type { SqlApp } from "@/domain/app-factory/sql-model";
import { appHash, switchHash, useFactoryHash } from "./navigation";
import { Start } from "./start";
import { Studio } from "./studio";
import { Catalog } from "./catalog";
import { ProjectStudio } from "./project-studio";
import s from "./workspace.module.css";

/** 当前授权范围和经营者有权切换的店。 */
type FactoryProps = { shopId: string | null; shopName: string; shops: {id: string; name: string}[] };
/** 由服务端签收的单店项目，附带本次打开的视图。 */
type Opened = { app: SqlApp | FactoryApp; hash: string; files?: File[] };

/** 独立挂载每家店，防止异步请求越过门店边界。 */
export function FactoryWorkspace(props: FactoryProps): ReactElement {
  return <Workspace key={props.shopId ?? ""} {...props} />;
}

/** 不在地址中保存附件、提示词和版本号。 */
function Workspace({ shopId, shops, shopName }: FactoryProps): ReactElement {
  const api = useMemo(/** 旧应用仅用原接口读写。 */ () => factoryApi(shopId), [shopId]);
  const projects = useMemo(/** 新建和统一目录共用范围。 */ () => projectsApi(shopId), [shopId]);
  const hash = useFactoryHash();
  const [opened, setOpened] = useState<Opened>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [refresh, setRefresh] = useState(0);
  const match = shopId && hash ? /^#(app|project)\/([\w-]+)\/(live|draft)$/.exec(hash) : null;
  const library = hash === "#library" || !shopId;
  const legacy = !!shopId && hash === "#legacy";
  const [, kind, id, mode] = match ?? [];

  useEffect(/** 固化服务端恢复的门店，避免复制链接后落到另一家店。 */ () => {
    const url=new URL(window.location.href);
    if (!shopId || url.searchParams.has("shop") || url.searchParams.has("scope")) return;
    url.searchParams.set("shop",shopId);
    window.history.replaceState(null,"",url);
  }, [shopId]);

  useEffect(/** 直接链接和侧栏切换均重新验证访问权限。 */ () => {
    if (!id || !hash || opened?.hash === hash) return;
    const controller = new AbortController();
    /** 异步结果仅能恢复当前门店、当前地址的应用。 */
    async function restore(target: string): Promise<void> {
      try {
        const app = kind === "app" ? await api.get(id) : await projects.get(id, controller.signal);
        if (!controller.signal.aborted) setOpened({app, hash:target});
      } catch (cause) {
        if (!controller.signal.aborted) setFailure(cause instanceof Error ? cause.message : "暂时无法打开应用。");
      }
    }
    void restore(hash);
    return /** 用户切换时旧请求即使晚到也不能接管页面。 */ (): void => controller.abort();
  }, [api, id, kind, projects, hash, opened, refresh]);

  // 浏览器后退、前进或外部链接进入其他页面时，不复用上次查看的版本快照。
  if (opened && opened.hash !== hash) setOpened(undefined);
  const [previous, setPrevious] = useState(hash);
  if (hash !== previous) { setPrevious(hash); setFailure(""); setBusy(false); }

  /** 接收刚创建或由当前应用返回的已鉴权快照，避免重复读取。 */
  function open(app: SqlApp | FactoryApp, live = false, files?: File[]): void {
    const next = appHash(app.id, "engine" in app ? app.engine : "baserow", live);
    setOpened({app, hash:next, files});
    switchHash(next);
  }
  /** 回到应用管理并重读目录。 */
  function manage(): void { switchHash("#library"); }
  /** 开始搭建另一份应用。 */
  function home(): void { switchHash(""); }

  const app = opened?.hash === hash ? opened.app : undefined;
  return <section className={s.page} aria-label="AI 应用工厂">
    {hash === null || (match && !app) ? <div className={s.inner}>
      {failure ? <><p role="alert" className={s.alert}>{failure}</p>
        <div className={s.row}><button className={s.out} onClick={manage}>应用管理</button>
          <button className={s.primary} onClick={/** 重新核验深链。 */ (): void => {setFailure(""); setRefresh(refresh+1);}}>
            <RefreshCw size={15}/>重试</button></div></> : <p role="status">正在打开本店应用…</p>}
    </div> : app ? "engine" in app
      ? <ProjectStudio key={hash} initial={app} live={mode==="live"} api={projects} open={open} library={manage} files={opened?.files}/>
      : <Studio key={hash} initial={app} live={mode==="live"} api={api} library={manage} open={open} />
      : <>
        <header className={s.toolbar + " " + s.factorybar}>
          {shopId && (library || legacy) && <button type="button" onClick={home} className={s.icon} aria-label="返回应用工厂">
            <ArrowLeft size={17}/></button>}
          <strong className={s.title}>{library ? "应用管理" : legacy ? "旧版搭建" : "AI 应用工厂"}</strong>
          <ShopScopeSelect action={factoryPath} shops={shops} selected={shopId ?? ""} />
          {shopId && (library ? <button type="button" className={s.primary} onClick={home}><Plus size={16}/>新建应用</button>
            : <button type="button" className={s.out} disabled={busy} onClick={manage}><FolderOpen size={16}/>应用管理</button>)}
        </header>
        {legacy ? <Start api={api} open={open} busy={busy} setBusy={setBusy} />
          : <Catalog key={hash} api={projects} shopName={shopName} single={!!shopId}
            library={library} open={open} manage={manage} />}
      </>}
  </section>;
}
