/** 作品历史。会话切换重新读取授权和素材，回看版本只改变本页的预览。 */
import Link from "next/link";
import { useRef, useState, type ReactElement } from "react";
import { MessagesSquare, SquarePen, Trash2, X } from "lucide-react";
import { readStudioJson } from "@/components/a2/studio-media";
import type { StudioSession, StudioState, StudioSummary } from "@/domain/c1/studio";
import { MovieCover } from "./studio-materials";
import { studioHref, studioUrl } from "./studio-view";
import s from "./creative-studio.module.css";

/** 顶部打开同店创作记录，不混入手动编辑工程或其他门店。 */
export function StudioHistory({state, card, locked}: {state: StudioState; card: string; locked: boolean}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState<StudioSummary>();
  const [removed, setRemoved] = useState<string[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const sessions = state.sessions.filter(/** 删除其他作品时保留当前输入和预览。 */ item => !removed.includes(item.id));
  const blocked = locked && target?.id === state.session?.id;

  /** 取消二次确认时清除旧作品的错误提示。 */
  function cancel(): void {
    setTarget(undefined);
    setError("");
  }

  /** 仅删除明确确认的同店作品，其他设备上的活跃任务由服务端最终核验。 */
  async function remove(): Promise<void> {
    if (!target || deleting || blocked) return;
    setDeleting(true);
    setError("");
    try {
      const response = await fetch(studioUrl(card, target.id), {method:"DELETE", signal:AbortSignal.timeout(30000)});
      if (!response.ok) await readStudioJson(response);
      if (response.status !== 204) throw new Error("未收到删除回执，请刷新后查看。");
      if (target.id === state.session?.id) window.location.replace(studioHref(card));
      else {
        setRemoved([...removed, target.id]);
        cancel();
      }
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "删除失败，请稍后再试。");
    } finally { setDeleting(false); }
  }

  return <>
    {state.session && <Link href={studioHref(card)} aria-label="新建作品" title="新建作品"><SquarePen/></Link>}
    <button aria-label="创作记录" title="创作记录" onClick={/** 查看同店作品。 */ () => dialog.current?.showModal()}>
      <MessagesSquare/>
    </button>
    <dialog className={s.modal} ref={dialog} aria-label={target ? "删除作品" : "创作记录"}
      onClose={cancel} onCancel={/** 等待服务端确认后才能关闭。 */ event => { if (deleting) event.preventDefault(); }}>
      <div><strong>{target ? "删除作品？" : "创作记录"}</strong><button aria-label="关闭" disabled={deleting}
        onClick={/** 继续当前创作。 */ () => dialog.current?.close()}><X/></button></div>
      {target ? <>
        <p>「{target.title}」的所有版本、创作对话和生成素材将一并删除。碰卡出片的原片会保留。此操作无法撤销。</p>
        {(blocked || error) && <p role="alert" className={s.issue}>{blocked ? "请先结束创作任务或处理待确认的报价。" : error}</p>}
        <div className={s.deleteActions}>
          <button disabled={deleting} onClick={cancel}>取消</button>
          <button disabled={deleting || blocked} onClick={/** 只有此按钮可以提交删除。 */ () => void remove()}>
            {deleting ? "正在删除…" : "确认删除"}
          </button>
        </div>
      </> : sessions.length ? sessions.map(/** 链接携带门店和作品编号，不携带用户的输入或文件名。 */ item =>
        <div key={item.id}>
          <Link className={s.history} prefetch={false} href={studioHref(card, item.id)}
            aria-current={item.id === state.session?.id ? "page" : undefined}
            onClick={/** 选择当前会话也关闭选择器。 */ () => dialog.current?.close()}>
            <span>{item.title}</span><small>{new Date(item.updatedAt).toLocaleDateString("zh-CN")}</small>
          </Link>
          <button aria-label={"删除作品 " + item.title} title="删除作品" className={s.trash}
            onClick={/** 显示具体范围，尚未执行删除。 */ () => setTarget(item)}><Trash2/></button>
        </div>) : <p>在这家门店开始创作后，可以从这里继续。</p>}
    </dialog>
  </>;
}

/** 按实际交付历史排列版本，保留当前选中与明确采用两个独立状态。 */
export function StudioVersions({session, current, view}: {
  session: StudioSession | null; current?: number; view: (version: number) => void;
}): ReactElement {
  const requests = new Map(session?.turns.map(/** 只从对应回合中读取本版改动。 */ turn => [turn.version,turn.prompt]));
  return <div className={s.versions} role="group" aria-label="作品版本">
    {!session?.versions.length && <p>成片完成后，每一版都会保存在这里。</p>}
    {session?.versions.slice().reverse().map(/** 新版在前，旧稿仍可预览和导出。 */ version => {
      const prompt = requests.get(version.version);
      return <button key={version.version} aria-pressed={version.version === current} title={prompt}
        onClick={/** 仅查看，不改动默认作品。 */ () => view(version.version)}>
        <span className={s.cover}><MovieCover url={version.url}/></span>
        <span>第 {version.version} 版 · {Number((version.durationMs / 1000).toFixed(1))}s
          <small>{prompt}</small></span>
        {version.version === session.adoptedVersion && <em>已采用</em>}
      </button>;
    })}
  </div>;
}
