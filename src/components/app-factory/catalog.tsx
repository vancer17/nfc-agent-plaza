/**
 * 门店自建项目的首页和应用管理。列表只消费目录摘要，跨店入口必须切换到对应单店。
 * 旧版应用保留原来的编辑和营业入口，任何行业都可以通过新建页提交真实需求。
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { ChevronRight, FolderOpen, Plus, RefreshCw } from "lucide-react";
import type { ProjectList, ProjectRequest, Projects } from "@/domain/app-factory/sql-client";
import type { SqlApp, SqlSummary } from "@/domain/app-factory/sql-model";
import { FactoryIcon } from "./artwork";
import { Composer } from "./composer";
import { appHash, factoryHref, switchHash } from "./navigation";
import { projectVisual, ProjectArt } from "./project-art";
import s from "./workspace.module.css";

/** 单店可创建，所有门店仅提供切换到应用所属店的深链。 */
type CatalogProps = {
  api: Projects; shopName: string; single: boolean; library: boolean; manage: () => void;
  open: (app: SqlApp, live: boolean, files: File[]) => void;
};

/** 目录读取的失败和空目录明确区分；任务运行时定时刷新状态。 */
export function Catalog({ api, shopName, single, library, manage, open }: CatalogProps): ReactElement {
  const [data, setData] = useState<ProjectList>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [filter, setFilter] = useState("全部");
  const alive = useRef(true);

  useEffect(/** 页面不可见时暂停目录更新；可见后核对跨端变更。 */ () => {
    const controller = new AbortController();
    let timer: number | undefined;
    let loading = false;
    /** 本轮完成后才允许下次刷新。 */
    async function load(): Promise<void> {
      if (loading || controller.signal.aborted || document.hidden) return;
      loading = true;
      window.clearTimeout(timer);
      try {
        const next = await api.list(controller.signal);
        if (controller.signal.aborted) return;
        setData(next); setError("");
        if (next.apps.some(/** 仅在有任务的门店轮询。 */ app => app.stage)) {
          timer = window.setTimeout(refreshList, 6000);
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "未能读取应用目录。");
      } finally { loading = false; }
    }
    /** 页面首次进入或用户切回时同步目录。 */
    function refreshList(): void { void load(); }
    alive.current = true;
    refreshList();
    document.addEventListener("visibilitychange", refreshList);
    return /** 关闭旧轮询，不让晚到的创建回执改变当前页面。 */ (): void => {
      alive.current = false;
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshList);
    };
  }, [api, refresh]);

  /** 一句话直接创建服务端任务，不要求用户选择模板或确认数据库结构。 */
  async function create(request: ProjectRequest): Promise<void> {
    const app = await api.submit(request);
    if (alive.current) open(app, false, request.files);
  }
  /** 重新加载当前范围。 */
  function reload(): void { setRefresh(refresh+1); }
  /** 从单店打开相应引擎的最新版本。 */
  function visit(app: SqlSummary, live: boolean): void { switchHash(appHash(app.id, app.engine, live)); }

  const warning = error && <div className={s.alert + " " + s.spread} role="alert">{error}
    <button className={s.link} onClick={reload}>重试</button></div>;
  if (!data) return <div className={s.inner}>{warning || <p role="status">正在读取本店应用…</p>}</div>;
  const apps = [...data.apps].sort(/** 按最近更新时间展示，侧栏按启用时间排序。 */ (a,b) => b.updatedAt-a.updatedAt);
  const shown = apps.filter(/** 既有草稿和已停用项目都属于未启用。 */ app => filter==="全部" || app.active === (filter==="已启用"));

  if (library) return <div className={s.scroll}><div className={s.inner + " " + s.library}>
    <div className={s.spread}>
      <div className={s.toggle}>{["全部","已启用","未启用"].map(/** 切换当前授权范围内的状态筛选。 */ label =>
        <button key={label} type="button" aria-pressed={filter===label}
          onClick={/** 不发起跨店请求。 */ (): void => setFilter(label)}>{label}</button>)}</div>
      <div className={s.row}><span className={s.tiny}>{shopName} · {shown.length} 个应用</span>
        <button className={s.icon} aria-label="刷新目录" onClick={reload}><RefreshCw size={16}/></button></div>
    </div>
    {warning}
    {!single && <p className={s.tip}>打开应用时会切换到应用所属门店。</p>}
    <div className={s.libraryGrid}>
      {shown.map(/** 使用已启用版本名称，草稿编辑仍有独立入口。 */ (app): ReactElement => {
        const {icon:Icon,color} = projectVisual(app.title);
        return <article key={app.id} className={s.panel + " " + s.col}>
          <div className={s.row}><Icon size={20} color={color}/><h3 className={s.grow}>{app.title}</h3><Badge app={app}/></div>
          <p className={s.muted}>{app.stage || app.description}</p>
          <div className={s.spread}><span className={s.tiny}>{app.shopName}</span>
            {single ? <div className={s.actions}>
              {app.active && <button type="button" className={s.link}
                onClick={/** 编辑只打开草稿。 */ (): void => visit(app,false)}>{app.stage ? "查看任务" : "修改"}</button>}
              <button type="button" className={app.active ? s.primary : s.out}
                onClick={/** 已发布时直接进入营业版。 */ (): void => visit(app,app.active)}>
                {app.active ? "打开应用" : app.stage ? "查看任务" : "继续搭建"}<ChevronRight size={15}/></button>
            </div> : <a className={s.switchShop} href={factoryHref(app.shopId,appHash(app.id,app.engine,app.active))}>
              切到单店<ChevronRight size={16}/></a>}
          </div>
        </article>;
      })}
    </div>
    {!shown.length && !warning && <div className={s.col + " " + s.center}>
      <FolderOpen size={29}/><h3>这个分类里还没有应用</h3>
      {single && data.create && <button className={s.primary}
        onClick={/** 返回当前单店新建。 */ (): void => switchHash("")}><Plus size={15}/>新建应用</button>}
    </div>}
    {single && data.legacy && <div className={s.actions}><button type="button" className={s.link}
      onClick={/** 旧表单和新版自由生成不共用模型协议。 */ (): void => switchHash("#legacy")}>使用旧版搭建</button></div>}
  </div></div>;

  return <div className={s.scroll}>
    <div className={s.home + " " + s.landing}><div className={s.homein}>
      <div className={s.intro}><FactoryIcon/><h1>今天想做个什么应用？</h1>
        <p>说说你的想法，也可以附上照片或文件</p></div>
      {data.create ? <Composer submit={create}/> : <div className={s.panel + " " + s.col}>
        <p>本店暂未开放应用生成。已启用的应用仍可从「我的应用」打开。</p>
        {data.legacy && <button className={s.out}
          onClick={/** 仅旧功能已配置时提供。 */ (): void => switchHash("#legacy")}>使用旧版搭建</button>}
      </div>}
      {warning}
      {apps.length>0 && <><div className={s.recentTitle + " " + s.spread}><h3>最近使用</h3>
        <button type="button" className={s.link} onClick={manage}>查看全部<ChevronRight size={14}/></button></div>
        <div className={s.samples}>
          {apps.slice(0,3).map(/** 草稿直接试用，已启用项目默认营业。 */ app =>
            <button className={s.sample} key={app.id} onClick={/** 核对当前版本。 */ (): void => visit(app, app.active)}>
              <ProjectArt title={app.title}/>
              <span className={s.cap}>
                <span className={s.row}><strong title={app.title} className={s.grow+" "+s.ellipsis}>{app.title}</strong><Badge app={app}/></span>
                <span title={app.stage || app.description} className={s.tiny+" "+s.ellipsis}>{app.stage || app.description}</span>
              </span>
            </button>)}
        </div></>}
    </div></div>
  </div>;
}

/** 无应用数据时不展示伪造的使用记录。 */
function Badge({ app }: { app: SqlSummary }): ReactElement {
  return <span className={s.stamp + " " + (app.active ? s.ok : s.neutral)}>
    {app.active ? "已启用" : app.version ? "已停用" : "草稿"}</span>;
}
