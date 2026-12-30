/**
 * 经营工作台的「我的应用」。只有当前经营者已启用的营业版才有入口。
 * 复用全局工作台导航和抽屉，仅在工厂已启用的工作台请求目录。
 */
import { useEffect, useState, type ReactElement } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { projectsApi } from "@/domain/app-factory/sql-client";
import type { SqlSummary } from "@/domain/app-factory/sql-model";
import { appHash, factoryHref } from "./navigation";
import { projectVisual } from "./project-art";
import s from "./workspace.module.css";

/** 同时用于桌面侧栏和手机抽屉。 */
type Props = { shop?: string; current: string | null; onSelect?: () => void };
/** 显示上限只控制默认折叠，不影响当前项目和全部列表的访问。 */
const folded = 4;

/** 为同店同名项目提供稳定的区分序号。 */
function distinguish(app: SqlSummary, apps: SqlSummary[]): string {
  const matches = apps.filter(/** 跨店条目另有门店说明。 */ other => other.shopId===app.shopId && other.title===app.title);
  const n = matches.length - matches.indexOf(app);
  return n>1 ? app.title+" ("+n+")" : app.title;
}

/** 只在侧栏可见时请求，更新和停用后重新核验整个列表。 */
export function ProjectLinks({shop,current,onSelect}: Props): ReactElement | null {
  const [apps,setApps] = useState<SqlSummary[]>([]);
  const [expanded,setExpanded] = useState(false);
  const drawer = Boolean(onSelect);
  useEffect(/** 页面布局、登录范围或停用状态变化后重读列表。 */ () => {
    const desktop = drawer ? undefined : window.matchMedia?.("(min-width: 1024px)");
    const api = projectsApi(shop || null);
    let pending: AbortController | undefined;
    let timer: number | undefined;
    /** 防止旧任务结果覆盖新近启用的应用。 */
    async function load(): Promise<void> {
      pending?.abort();
      window.clearTimeout(timer);
      if (document.hidden || desktop?.matches===false) return;
      const request = new AbortController();
      pending=request;
      try {
        const {apps} = await api.list(request.signal);
        if (!request.signal.aborted) {
          setApps(apps.filter(/** 排除草稿、已停用以及未完整发布的项目。 */ app =>
            app.active && app.version>0 && (!shop || app.shopId===shop))
            .sort(/** 草稿编辑、打开记录不影响营业入口顺序。 */ (a,b) =>
              b.activatedAt-a.activatedAt || a.id.localeCompare(b.id)));
        }
      } catch {
        if (!request.signal.aborted) setApps([]);
      } finally {
        if (!request.signal.aborted) timer=window.setTimeout(sync,60_000);
      }
    }
    /** 菜单可见时响应同页操作、切回浏览器及跨设备启用。 */
    function sync(): void { void load(); }
    sync();
    desktop?.addEventListener("change",sync);
    document.addEventListener("visibilitychange",sync);
    window.addEventListener("factory:catalog",sync);
    return /** 不向已关闭的抽屉或其他门店回填旧目录。 */ (): void => {
      pending?.abort();
      window.clearTimeout(timer);
      desktop?.removeEventListener("change",sync);
      document.removeEventListener("visibilitychange",sync);
      window.removeEventListener("factory:catalog",sync);
    };
  }, [shop,drawer]);
  if (!apps.length) return null;
  const visible = apps.slice(0,expanded ? apps.length : folded);
  const selected = apps.find(/** 仅在营业页高亮单个应用。 */ app => current===appHash(app.id,app.engine,true));
  if (selected && !visible.includes(selected)) visible[folded-1]=selected;
  return <section aria-label="我的应用">
    <div className={"b-nav-group-label "+s.myGroup}>我的应用
      <a aria-label="管理我的应用" onClick={onSelect} href={factoryHref(shop,"#library")}>管理</a>
    </div>
    <ul>{visible.map(/** 明确包含单店参数；切换门店后服务端还会重新鉴权。 */ app => {
      const {icon:Icon,color} = projectVisual(app.title);
      const label=distinguish(app,apps);
      return <li key={app.id}>
        <a href={factoryHref(app.shopId,appHash(app.id,app.engine,true))} onClick={onSelect}
          className="b-workspace-nav-link" title={label} aria-current={app===selected ? "page" : undefined}>
          <Icon aria-hidden="true" color={app===selected ? "currentColor" : color} size={17} strokeWidth={1.7}/>
          <span className={s.linkTitle}><span className={s.ellipsis}>{label}</span>{!shop && <small>{app.shopName}</small>}</span>
        </a>
      </li>;
    })}</ul>
    {apps.length>folded && <button className={"b-workspace-nav-link "+s.moreApps} type="button" aria-expanded={expanded}
      onClick={/** 留在当前抽屉里展开全部应用。 */ (): void => setExpanded(!expanded)}>
      {expanded ? <ChevronUp size={15}/> : <ChevronDown size={15}/>}{expanded ? "收起" : "展开全部 ("+apps.length+")"}
    </button>}
  </section>;
}
