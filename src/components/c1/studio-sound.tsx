/** C1 声音面板。仅在用户确认使用权后向当前作品上传，选曲与试听不改变已采用稿。 */
import { ArrowLeft, Music2, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { readStudioJson } from "@/components/a2/studio-media";
import type { StudioMusic, StudioSound, StudioVersion } from "@/domain/c1/studio";
import { clock } from "./studio-view";
import s from "./studio-tools.module.css";

/** 当前版本的混音状态与本作品可选的配乐，试听原件和提交混音分别处理。 */
interface Props {
  version: StudioVersion; music: StudioMusic[]; card: string; session: string;
  ready: boolean; locked: boolean; issue: string; different: boolean;
  close: () => void; pause: () => void; branch: () => void;
  added: (music: StudioMusic) => void; apply: (sound: StudioSound) => void;
}

/** 零音量与未选配乐都以空背景轨保存，其他声音设置可以单独生效。 */
function output(sound: StudioSound): StudioSound {
  return sound.musicId && sound.volume ? sound : {...sound, musicId:undefined, volume:0, duck:false};
}

/** 上传后加入会话的配乐列表。点击预览时才创建新版本。 */
export function StudioSoundPanel({version, music, card, session, ready, locked, issue, different, close, pause, branch, added, apply}: Props): ReactElement {
  // 旧版没有分轨记录，保留原有编辑能力。
  const foreground = version.hasForeground !== false;
  const current = version.sound ?? {denoise:false, normalize:false, duck:false, volume:0};
  const [settings, setSettings] = useState<StudioSound>(current);
  const [file, setFile] = useState<File>();
  const [authorized, setAuthorized] = useState(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const track = music.find(/** 只对本作品内的现有音轨提供试听。 */ item => item.id === settings.musicId);
  const previous = output(current);
  const next = output(settings);
  const changed = previous.musicId !== next.musicId || previous.volume !== next.volume ||
    previous.duck !== next.duck || previous.normalize !== next.normalize || previous.denoise !== next.denoise;
  const disabled = locked || uploading || !version.editable;
  useEffect(/** 切换版本或离开时取消尚在进行的上传。 */ () => {
    return /** 防止回执串入其他作品。 */ () => controller.current?.abort();
  }, []);

  /** 新选文件逐次确认，授权不在文件间复用。 */
  function select(event: ChangeEvent<HTMLInputElement>): void {
    const entry = event.target.files?.[0];
    event.target.value = "";
    if (!entry) return;
    setAuthorized(false);
    setError("");
    if (!entry.size || entry.size > 25 * 1024 * 1024) {
      setFile(undefined);
      setError("请选择非空且不超过 25 MiB 的音乐文件。");
      return;
    }
    setFile(entry);
  }
  /** 清空选择时实际移除背景轨，恢复选择时从适中的音量开始。 */
  function choose(id: string): void {
    setSettings({...settings, musicId:id || undefined, volume:id ? settings.volume || 25 : 0, duck:!!id && settings.duck});
  }
  /** 仅将授权声明和文件传给作品配乐接口，不经由通用素材库。 */
  async function upload(): Promise<void> {
    if (!file || !authorized || disabled) return;
    const form = new FormData();
    form.set("authorized","true");
    form.set("file",file);
    const params = new URLSearchParams({cardId:card,sessionId:session});
    const abort = new AbortController();
    controller.current = abort;
    setUploading(true);
    setError("");
    try {
      const response = await fetch("/api/c1/studio/music?" + params, {method:"POST",body:form,
        signal:AbortSignal.any([abort.signal,AbortSignal.timeout(90000)])});
      const asset = await readStudioJson<StudioMusic>(response);
      if (abort.signal.aborted) return;
      added(asset);
      choose(asset.id);
      setFile(undefined);
      setAuthorized(false);
    } catch (cause) {
      if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : "配乐上传失败，请重试。");
    } finally {
      if (!abort.signal.aborted) setUploading(false);
    }
  }
  return <section className={s.panel} aria-label="声音处理">
    <header><button onClick={close} aria-label="返回创作对话"><ArrowLeft/></button>
      <strong>声音处理</strong><span>第 {version.version} 版</span></header>
    <div className={s.body}>
      {foreground ? <><label className={s.choice}>减轻环境噪声
        <input type="checkbox" checked={settings.denoise} disabled={disabled}
          onChange={/** 只处理原声和配音。 */ event => setSettings({...settings,denoise:event.target.checked})}/></label>
      <label className={s.choice}>统一原声音量
        <input type="checkbox" checked={settings.normalize} disabled={disabled}
          onChange={/** 根据最终混音试听。 */ event => setSettings({...settings,normalize:event.target.checked})}/></label></> : <p>这版没有原声或配音，可以添加配乐。</p>}
      <div className={s.row}><strong>本作品的配乐</strong>
        <button disabled={disabled} className={s.stamp} onClick={/** 本地选择后仍需授权上传。 */ () => input.current?.click()}>
          <Music2/>选择音频</button></div>
      <input ref={input} type="file" hidden aria-label="选择配乐文件" accept=".mp3,.wav,.m4a" onChange={select}/>
      {file ? <div className={s.authorization}>
        <div className={s.row}><span>{file.name}</span>
          <button aria-label="取消上传" disabled={uploading} onClick={/** 清空暂存的文件。 */ () => setFile(undefined)}><X/></button></div>
        <label><input type="checkbox" disabled={disabled} checked={authorized}
          onChange={/** 当前文件的授权声明。 */ event => setAuthorized(event.target.checked)}/>我有权在这件作品中使用该配乐</label>
        <button className={s.stamp} disabled={disabled || !authorized} onClick={upload}>{uploading ? "上传中…" : "上传配乐"}</button>
      </div> : <p>MP3、M4A、WAV，1 秒至 10 分钟，最多 25 MiB。</p>}
      {music.length > 0 && <select aria-label="配乐" className={s.tracks} value={settings.musicId ?? ""} disabled={disabled}
        onChange={/** 选择其他已授权配乐。 */ event => choose(event.target.value)}>
        <option value="">不加配乐</option>
        {music.map(/** 声音只从本作品的鉴权地址读取。 */ item =>
          <option value={item.id} key={item.id}>{item.name} · {clock(item.durationMs)}</option>)}
      </select>}
      {track && <>
        <audio aria-label="试听配乐原件" controls preload="metadata" src={track.url} onPlay={pause}/>
        <label className={s.level}>配乐音量 · {settings.volume}%
          <input aria-label="配乐音量" type="range" disabled={disabled} min={0} max={100} step={1} value={settings.volume}
            onChange={/** 零音量会从新稿移除独立配乐。 */ event => setSettings({...settings,volume:event.target.valueAsNumber})}/></label>
        {settings.volume ? foreground && <label className={s.choice}>说话时压低配乐
          <input type="checkbox" checked={settings.duck} disabled={disabled}
            onChange={/** 仅对本作品独立配乐生效。 */ event => setSettings({...settings,duck:event.target.checked})}/></label>
          : <p>新版本会移除配乐。</p>}
      </>}
      {(issue || error || !ready) && <p role="alert" className={s.issue}>{issue || error || "创作助手暂时离线。"}</p>}
    </div>
    <footer>
      {!version.editable ? <p>这版没有可编辑的时间线。</p> :
        different ? <button className={s.primary} disabled={disabled} onClick={branch}>从第 {version.version} 版继续</button> :
          <button className={s.primary} disabled={disabled || !ready || !changed || !!file}
            onClick={/** 复用实际渲染任务生成可恢复的混音预览。 */ () => apply(next)}>生成新版本试听</button>}
      <button onClick={close}>取消</button>
    </footer>
  </section>;
}
