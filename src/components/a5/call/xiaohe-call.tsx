/**
 * 碰卡店长和经营者预览共用的通话页。只在传入的区域中绘制，保留外层门店或广场导航。
 */
"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import {
  ArrowUp, AudioLines, Check, ChevronLeft, ChevronRight, Ellipsis, Feather, Keyboard,
  ListChecks, Mic, MicOff, MessageCircle, Phone, Square, Store, Volume2, VolumeX, X,
} from "lucide-react";
import type { A5Entry, A5Item } from "@/domain/a5/types";
import { fenText } from "@/domain/catalog-price";
import { Conversation, type View } from "./conversation";
import { XiaoheAvatar, type AvatarControl } from "./avatar/xiaohe-avatar";
import { Details, type Sheet } from "./details";
import css from "./call.module.css";

interface CallProps {
  entry: A5Entry;
  shopName: string;
  pointLabel?: string;
  onExit?: () => void;
  backHref?: string;
}

/** 同一问题只显示一次，优先展示商家主动提供的问答。 */
function suggestions(view: View): string[] {
  const store = view.call?.store;
  if (!store) return [];
  const candidates = store.faqs.map(faq => faq.question);
  if (store.pointDetail) candidates.push("这里怎么使用？");
  if (store.introduction) candidates.push("介绍一下这家店");
  if (store.items.length) candidates.push("有什么推荐？");
  if (store.hours) candidates.push("几点营业？");
  if (store.guidance) candidates.push("第一次来要注意什么？");
  if (store.address) candidates.push("店在哪里？");
  const asked = new Set(view.lines.filter(line => line.who === "user").map(line => line.text));
  return Array.from(new Set(candidates)).filter(value => !asked.has(value)).slice(0, 3);
}

/** 当前状态决定可执行的下一步，按钮文案与实际麦克风权限保持一致。 */
function hint({ phase, mic, call, offline }: View): string {
  if (offline) return "网络已断开，点击重试";
  switch (phase) {
    case "hearing": return "在听，你说";
    case "recognizing": return "正在识别";
    case "thinking": return "小禾在想…";
    case "updating": return "正在核对…";
    case "preparing": return "准备播报，点击停止";
    case "speaking": return "点击打断";
    case "idle":
      if (!call?.voiceEnabled) return "可以打字问我";
      if (mic === "starting") return "等待麦克风授权";
      return mic === "on" ? "我在听" : "麦克风已关闭";
  }
}

/** 本轮涉及的项目仅使用同一门店的可见投影。 */
function related(view: View): A5Item[] {
  const store = view.call?.store;
  if (!store || !view.result) return [];
  const byId = new Map(store.items.map(item => [item.id, item]));
  return view.result.itemIds.flatMap(id => byId.get(id) ?? []);
}

/** 逐句字幕通过真实播放开始事件推进，全文始终可展开查看。 */
function Transcript({ view }: { view: View }): ReactElement {
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [view.lines]);
  return (
    <div ref={log} className={css.transcript} role="log" aria-label="本次对话">
      {view.lines.map((line, index) => (
        <div key={index} className={css.message} data-who={line.who}>
          <span>{line.who === "host" ? "小禾" : "我"}</span>
          <p>{line.text}</p>
        </div>
      ))}
    </div>
  );
}

/** 将当前按钮关联到正确的会话。切店重新挂载，不能复用上一家店的状态或媒体流。 */
export function XiaoheCall(props: CallProps): ReactElement {
  const { entry } = props;
  const key = "cardId" in entry ? entry.cardId : entry.preview.shopId + "/" + entry.preview.pointId;
  return <CallRoom {...props} key={key}/>;
}

/** 各自独立的顾客或预览通话，键盘、语音和项目按钮都汇入同一轮次。 */
function CallRoom({ entry, shopName, pointLabel, backHref, onExit }: CallProps): ReactElement {
  const [session] = useState(() => new Conversation());
  const view = useSyncExternalStore(session.subscribe, session.read, session.read);
  const { stage, phase, call, result, mic } = view;
  const online = stage === "online";
  const joined = online || stage === "ended";
  const waiting = phase !== "idle";
  const [lite, setLite] = useState(false);
  const [sheet, select] = useState<Sheet | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [typing, setTyping] = useState(false);
  const [value, setValue] = useState("");
  const transcript = joined && (expanded || typing);
  const avatar = useRef<AvatarControl>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const room = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const { caption, notice } = view;
  const last = view.lines.at(-1);
  const suggestionsList = suggestions(view);
  const items = related(view);
  const selected = result?.selection.length ?? 0;
  const canShow = selected || !!result?.summary || (online && view.lines.length > 1);
  const voice = !!call?.voiceEnabled;
  const title = call?.store.name || shopName;
  const location = call?.store.pointLabel || pointLabel;

  useEffect(() => {
    /** 失去焦点时不跨应用保持跟随。 */
    function release(): void {
      avatar.current?.release();
    }
    /** 浏览器切后台不得继续采集和播放。恢复前确认门店和发布版本。 */
    function visibility(): void {
      if (session.read().stage !== "online") return;
      if (document.hidden) {
        session.interrupt();
        session.mute();
      } else void session.verify();
    }
    /** 隐藏页面同时终止媒体流，防止浏览器缓存恢复后重用关闭的会话。 */
    function leave(): void {
      if (session.read().stage === "online") session.hangup();
      else session.exit();
    }
    /** 在其他区域点按或按 Esc 收起工具菜单。 */
    function dismiss(event: Event): void {
      if (menu.current && event.target instanceof Node && !menu.current.contains(event.target)) menu.current.open = false;
    }
    window.addEventListener("blur", release);
    window.addEventListener("pagehide", leave);
    window.addEventListener("online", visibility);
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("pointerdown", dismiss);
    const timer = setInterval(() => {
      if (!document.hidden) void session.verify();
    }, 30000);
    return () => {
      clearInterval(timer);
      window.removeEventListener("blur", release);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("online", visibility);
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("pointerdown", dismiss);
      session.exit();
    };
  }, [session]);

  useEffect(() => {
    if (phase !== "speaking") return avatar.current?.act("listen");
    if (!result) avatar.current?.act("hello");
    else avatar.current?.act(items.length ? "recommend" : "nod");
  }, [phase, result, items.length, caption]);

  useEffect(() => {
    const area = room.current;
    const viewport = window.visualViewport;
    if (!typing || !area || !viewport) return;
    /** 软键盘弹出时只缩短通话区域，保持广场外框尺寸。 */
    function adjust(): void {
      if (!area || !viewport) return;
      const obscured = Math.max(0, area.getBoundingClientRect().bottom - viewport.height - viewport.offsetTop);
      area.style.setProperty("--keyboard", Math.min(obscured, Math.max(0, area.clientHeight - 260)) + "px");
    }
    adjust();
    viewport.addEventListener("resize", adjust);
    viewport.addEventListener("scroll", adjust);
    return () => {
      area.style.removeProperty("--keyboard");
      viewport.removeEventListener("resize", adjust);
      viewport.removeEventListener("scroll", adjust);
    };
  }, [typing]);

  /** 接通后才能使用麦克风或提交文字，发起之前展示云端处理说明。 */
  function start(speak: boolean): void {
    setValue("");
    setTyping(!speak);
    setExpanded(false);
    select(null);
    void session.join(entry, speak);
  }

  /** 阅读资料或出示摘要时停止采集和播报。 */
  function open(target: Sheet): void {
    if (menu.current) menu.current.open = false;
    if (online) {
      if (phase !== "updating") session.interrupt();
      session.mute(notice);
      if (target === "summary" && !result?.summary && !view.offline) {
        void session.send({ kind: "summary" });
      }
    }
    select(target);
  }

  /** 切换为文字输入时主动关闭麦克风，可随时重新选择语音模式。 */
  function keyboard(): void {
    if (!typing) {
      session.mute();
      setExpanded(false);
      requestAnimationFrame(() => field.current?.focus());
    }
    setTyping(!typing);
  }

  /** 挂断立即结束本轮请求和声音，保留本次沟通结果便于出示。 */
  function hangup(): void {
    setTyping(false);
    setExpanded(false);
    setValue("");
    session.hangup();
  }

  /** 小禾是可点按的播放控制，空闲时重听，播放或思考时立即停止。 */
  function press(): void {
    if (!joined) return start(true);
    if (!online) return;
    if (view.offline) void session.verify();
    else if (waiting) session.interrupt();
    else if (voice) session.replay();
    else if (!typing) keyboard();
  }

  const preview = "preview" in entry;
  const hintText = hint(view);
  const actorLabel = !joined ? "接通小禾" : waiting ? "打断小禾" : voice ? "重听小禾的回答" : "打字咨询";
  const info = selected ? (
    <button className={css.choice} onClick={() => open("choices")}>
      <ListChecks size={18}/>已选 {selected} 项
      {result?.estimate.knownFen != null && result.estimate.pendingIds.length === 0 &&
        <span>· {fenText(result.estimate.knownFen)}</span>}
      <ChevronRight size={15}/>
    </button>
  ) : null;

  return (
    <div ref={room} className={css.room} data-stage={stage}>
      <div className={css.surface} data-chat={transcript} inert={!!(sheet && call)}
        onPointerMove={event => {
          if (event.pointerType === "mouse" && !sheet) avatar.current?.follow(event.clientX, event.clientY);
        }}
        onPointerLeave={() => avatar.current?.release()} onPointerCancel={() => avatar.current?.release()}
        onKeyDown={event => { if (event.key === "Escape" && menu.current) menu.current.open = false; }}>
        <header className={css.tools}>
          {backHref ? <Link href={backHref} aria-label="返回"><ChevronLeft size={25}/></Link>
            : <button onClick={onExit} aria-label="关闭预览"><ChevronLeft size={25}/></button>}
          <div className={css.heading}>
            <strong>{title}</strong>
            <span>{preview ? "预览 · " : ""}{location || "虚拟店长"}</span>
          </div>
          <div className={css.right}>
            {joined && <button aria-label="完整字幕" aria-pressed={transcript}
              onClick={() => { setExpanded(!transcript); setTyping(false); }}>字{transcript && <Check size={11}/>}</button>}
            <details ref={menu} className={css.options}>
              <summary aria-label="更多选项"><Ellipsis size={26}/></summary>
              <div>
                {voice && online && <button onClick={() => session.toggleSpeaker()}>
                  {view.audible ? <VolumeX/> : <Volume2/>}{view.audible ? "关闭语音播报" : "开启语音播报"}
                </button>}
                <button onClick={() => { setLite(!lite); if (menu.current) menu.current.open = false; }}>
                  <Feather/>{lite ? "尝试三维模式" : "开启轻量模式"}
                </button>
                {online && <button onClick={() => open("store")}><Store/>门店资料</button>}
                {canShow && <button onClick={() => open("summary")}><ListChecks/>给店员看</button>}
              </div>
            </details>
          </div>
        </header>

        <div className={css.center}>
          {transcript && <Transcript view={view}/>}
          {!transcript && online && (
            <button className={css.phrase} title="展开完整字幕" onClick={() => setExpanded(true)}>
              <span>{caption || last?.text}</span>
            </button>
          )}
          <div className={css.stage}>
            <button className={css.hero} onClick={press} disabled={stage === "joining" || stage === "ended"} aria-label={actorLabel}>
              <XiaoheAvatar lite={lite} ref={avatar} energy={session.speaker.energy}/>
            </button>
          </div>
        </div>

        {online ? (
          <div className={css.actions}>
            {info}
            <div className={css.topics} aria-label="接待建议">
              {items.length ? items.map(item => (
                <button key={item.id} data-active={!!caption && caption.includes(item.name)} onClick={() => open("store")}>
                  <span>{item.name}</span><ChevronRight size={15}/>
                </button>
              )) : suggestionsList.map(text => (
                <button key={text} onClick={() => void session.send({ kind: "ask", text })}><span>{text}</span></button>
              ))}
            </div>
            {notice && <p className={css.notice} role="status">{notice}</p>}
            <button className={css.hint} onClick={press} aria-live="polite">
              {waiting && phase !== "hearing" ? <Square size={13} fill="currentColor"/> : mic === "on" && <AudioLines size={18}/>}
              {hintText}
            </button>
            {typing && (
              <form className={css.composer} onSubmit={event => {
                event.preventDefault();
                const text = value.trim();
                if (!text) return;
                setValue("");
                void session.send({ kind: "ask", text });
              }}>
                <input ref={field} aria-label="输入消息" placeholder="想问小禾什么？" maxLength={800} enterKeyHint="send"
                  value={value} onChange={event => setValue(event.target.value)} />
                <button aria-label="发送" disabled={!value.trim()} type="submit"><ArrowUp size={22}/></button>
              </form>
            )}
            <div className={css.keys}>
              {voice && <button aria-pressed={mic === "on"} aria-label={mic === "off" ? "开启麦克风" : "关闭麦克风"}
                onClick={() => {
                  if (mic === "off") {
                    setTyping(false);
                    void session.openMic();
                  } else session.mute();
                }}>
                {mic === "off" ? <MicOff/> : <Mic/>}
              </button>}
              <button onClick={keyboard} aria-pressed={typing} aria-label={typing ? "收起键盘" : "打字咨询"}><Keyboard/></button>
              <button onClick={() => open("store")} aria-label="门店资料">
                <Store/>{selected > 0 && <span>{selected}</span>}
              </button>
              <button onClick={hangup} className={css.hangup} aria-label="挂断"><X/></button>
            </div>
            <small className={css.credit}>小禾 · AI 合成语音{mic !== "off" ? " · 语音由云端识别" : ""}</small>
          </div>
        ) : (
          <div className={css.intro}>
            {stage === "ended" ? <>
              <h2>通话已结束</h2>
              {info}
              <div className={css.start}>
                {canShow && <button onClick={() => open("summary")}><ListChecks/>给店员看</button>}
                <button className={css.primary} onClick={() => start(true)}><Phone/>再聊一会儿</button>
              </div>
            </> : <>
              <h2>嗨，我是小禾</h2>
              <p>{stage === "joining" ? "正在接通…" : "有什么想问我的？"}</p>
              {notice && <p className={css.notice} role="alert">{notice}</p>}
              <div className={css.start}>
                <button disabled={stage === "joining"} className={css.primary} onClick={() => start(true)}>
                  <Phone/>和小禾通话
                </button>
                <button disabled={stage === "joining"} onClick={() => start(false)}><MessageCircle/>打字聊</button>
              </div>
              <small className={css.credit}>AI 合成语音 · 开麦后由云端识别语音</small>
            </>}
          </div>
        )}
      </div>
      {sheet && call && (
        <Details key={sheet} session={session} store={call.store} view={view} active={sheet} select={select}/>
      )}
    </div>
  );
}
