/** 作品历史。会话切换重新读取授权和素材，回看版本只改变本页的预览。 */
import Link from "next/link";
import { useRef, type ReactElement } from "react";
import { MessagesSquare, SquarePen, X } from "lucide-react";
import type { StudioSession, StudioState } from "@/domain/c1/studio";
import { MovieCover } from "./studio-materials";
import { studioHref } from "./studio-view";
import s from "./creative-studio.module.css";

/** 顶部打开同店创作记录，不混入手动编辑工程或其他门店。 */
export function StudioHistory({state, card}: {state: StudioState; card: string}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    {state.session && <Link href={studioHref(card)} aria-label="新建作品" title="新建作品"><SquarePen/></Link>}
    <button aria-label="创作记录" title="创作记录" onClick={/** 查看同店作品。 */ () => dialog.current?.showModal()}>
      <MessagesSquare/>
    </button>
    <dialog className={s.modal} ref={dialog} aria-label="创作记录">
      <div><strong>创作记录</strong><button aria-label="关闭" onClick={/** 继续当前创作。 */ () => dialog.current?.close()}><X/></button></div>
      {state.sessions.length === 0 && <p>在这家门店开始创作后，可以从这里继续。</p>}
      {state.sessions.map(/** 链接携带门店和作品编号，不携带用户的输入或文件名。 */ item =>
        <Link className={s.history} key={item.id} prefetch={false} href={studioHref(card, item.id)}
          aria-current={item.id === state.session?.id ? "page" : undefined}
          onClick={/** 选择当前会话也关闭选择器。 */ () => dialog.current?.close()}>
          <span>{item.title}</span><small>{new Date(item.updatedAt).toLocaleDateString("zh-CN")}</small>
        </Link>)}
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
