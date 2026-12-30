/** 作品内的额外生成。报价由服务端决定，前端只传当次决策，成品严格按所看版本回放。 */
import Image from "next/image";
import { ArrowLeft, AudioLines, MessageSquarePlus, Sparkles } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { StudioGenerated, StudioTurn } from "@/domain/c1/studio";
import { MovieCover } from "./studio-materials";
import { clock } from "./studio-view";
import s from "./creative-studio.module.css";

/** 对话、预览和素材区共用的生成类型名称。 */
const names: Record<StudioGenerated["kind"], string> = {
  /** 独立插画。 */
  illustration: "插画",
  /** 画面上的装饰素材。 */
  decoration: "装饰画面",
  /** 衔接前后镜头的视频。 */
  transition: "过渡视频",
  /** 可单独试听的合成旁白。 */
  voice: "AI 配音",
  music:"原创配乐",
  /** 原生混音轨独立于旁白。 */
  effect: "音效",
};

/** 待确认时完全替换发送区。输入法回车、选素材、刷新和切换作品都不能触发同意。 */
export function ChargeReview({turn, sending, ready, decide}: {
  turn: StudioTurn; sending: boolean; ready: boolean;
  decide: (choice: "approve" | "decline") => void;
}): ReactElement {
  const quote = turn.quote;
  if (!quote) return <p className={s.issue} role="alert">报价暂时不可用，请刷新后再试。</p>;
  const valid = Number.isSafeInteger(quote.costFen) && (quote.costFen > 0 || !!quote.rate) &&
    quote.currency === "CNY" && !!quote.description.trim();
  return <section className={s.review} aria-label="确认额外费用">
    <strong><Sparkles/>{quote.kind === "transcript" ? "云端识别口播" : "生成"+names[quote.kind]}需额外付费</strong>
    <p>{quote.description}</p>
    {valid && quote.rate ? <div>本次按实际用量计费，{quote.rate}。仅授权一次，费用无固定上限。</div>
      : valid ? <div>费用上限 <strong>{(quote.costFen / 100).toFixed(2)} 元（{quote.currency}）</strong></div>
      : <div role="alert">报价不完整，暂时无法确认。</div>}
    <footer>
      <button type="button" disabled={sending} onClick={/** 放弃不附带任何新的创作指令。 */ () => decide("decline")}>放弃</button>
      <button type="button" className={s.solid} disabled={sending || !ready || !valid}
        onClick={/** 仅本次明确操作授权当前报价。 */ () => decide("approve")}>确认并生成</button>
    </footer>
  </section>;
}

/** 保留当前版本的生成结果。音频只显示图标，由用户决定何时试听。 */
export function GeneratedMaterials({items, active, preview}: {
  items: StudioGenerated[]; active?: string; preview: (item: StudioGenerated) => void;
}): ReactElement {
  return <>
    <h3>本版生成 <span>{items.length}</span></h3>
    <div className={s.assets}>
      {items.map(/** 左栏点击只切换播放器，不提交指令。 */ item =>
        <button className={s.source} key={item.id} aria-pressed={active === item.id}
          aria-label={"预览" + names[item.kind] + " " + item.name} title={item.name}
          onClick={/** 打开当前版本对应的素材。 */ () => preview(item)}>
          <span className={s.thumb}>
            {item.kind === "music" || item.kind === "voice" || item.kind === "effect" ? <span className={s.voiceCover}><AudioLines/>{names[item.kind]}</span>
              : item.kind === "transition" ? <MovieCover url={item.url}/> : <Image fill unoptimized src={item.url} alt=""/>}
            <small>{item.durationMs ? clock(item.durationMs) : names[item.kind]}</small>
          </span>
          <span>{item.name}</span>
        </button>)}
    </div>
  </>;
}

/** 生成预览替换中央播放器。切换版本时卸载媒体，避免多个音源同时播放。 */
export function GeneratedPreview({item, editable, back, quote, applyMusic}: {
  item: StudioGenerated; editable: boolean; back: () => void; quote: () => void; applyMusic?: () => void;
}): ReactElement {
  const [failed, setFailed] = useState(false);
  /** 原有成片始终可返回，单条素材加载失败不会修改版本。 */
  function reportError(): void { setFailed(true); }
  return <section className={s.player} aria-label="生成素材预览">
    <div className={s.playerHead}>
      <strong>{item.id.startsWith("c-") && item.kind === "transition" ? "短片" : names[item.kind]}</strong>
      <button className={s.secondary} onClick={back}><ArrowLeft/>回到作品</button>
      {editable && applyMusic && !failed && <button className={s.apply} onClick={applyMusic}>用这首</button>}
      {editable && <button className={s.apply} onClick={quote}><MessageSquarePlus/>引用修改</button>}
    </div>
    <div className={s.screen}>
      {failed ? <p role="alert">暂时无法预览这份素材。</p>
        : item.kind === "music" || item.kind === "voice" || item.kind === "effect" ? <div className={s.voice}>
          <AudioLines/>
          <audio playsInline controls preload="metadata" src={item.url} aria-label={"试听 " + names[item.kind]} onError={reportError}/>
        </div>
          : item.kind === "transition" ? <video playsInline controls preload="metadata" src={item.url} aria-label={item.name} onError={reportError}/>
            : <Image fill unoptimized src={item.url} alt={item.name} onError={reportError}/>}
    </div>
    <p className={s.generatedName} title={item.name}>{item.name}</p>
  </section>;
}
