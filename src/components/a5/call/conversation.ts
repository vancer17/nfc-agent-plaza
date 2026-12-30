/**
 * 单个浏览器通话的状态和请求生命周期。语音、键盘和直接选择共享递增轮次。
 * 所有音频、上行任务和门店数据都随当前组件退出而释放，不在跨页面的状态库中保存。
 */
import type { A5Action, A5Call, A5Entry, A5Reply } from "@/domain/a5/types";
import { capture } from "./microphone";
import { GREETING, Speaker } from "./speaker";

type Phase = "idle" | "hearing" | "recognizing" | "thinking" | "updating" | "preparing" | "speaking";
type Line = { who: "user" | "host"; text: string };

/** 页面只渲染当前会话，挂断后保留本页摘要。 */
export interface View {
  stage: "welcome" | "joining" | "online" | "ended";
  phase: Phase;
  mic: "off" | "starting" | "on";
  audible: boolean;
  call: A5Call | undefined;
  result: A5Reply | undefined;
  lines: Line[];
  caption: string;
  notice: string;
  offline: boolean;
}

/** 完全独立的新通话。 */
function initial(): View {
  return {
    stage: "welcome", phase: "idle", mic: "off", audible: true, offline: false,
    call: undefined, result: undefined, lines: [], caption: "", notice: "",
  };
}

class ResponseError extends Error {
  /** 同源接口的错误状态决定是否需要关闭当前会话。 */
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** 超时与本地打断均取消网络请求。只显示受信任的接口错误。 */
async function request<T>(path: string, data: object, signal?: AbortSignal): Promise<T> {
  const timer = AbortSignal.timeout(path === "turn" ? 65_000 : 16_000);
  const response = await fetch("/api/a5/" + path, {
    method: "POST", signal: signal ? AbortSignal.any([timer, signal]) : timer,
    headers: { "Content-Type": data instanceof ArrayBuffer ? "application/octet-stream" : "application/json" },
    body: data instanceof ArrayBuffer ? data : JSON.stringify(data),
    keepalive: path === "close",
  });
  const parsed = await response.json();
  if (!response.ok) throw new ResponseError(response.status, parsed.error ?? "请稍后重试。");
  return parsed;
}

/** 只保留本次接待的近期字幕，不跨店、跨页面持久化。 */
function append(lines: Line[], who: Line["who"], text: string): Line[] {
  return [...lines.slice(-49), { who, text }];
}

/** 每个组件单独创建，订阅快照与取消信号共用同一份状态。 */
export class Conversation {
  readonly speaker = new Speaker();
  private state = initial();
  private subscribers = new Set<() => void>();
  private job?: AbortController;
  private recording?: AbortController;
  private clearFrames?: () => void;
  private turn = 0;
  private checking = false;

  /** 订阅用户可见状态。 */
  subscribe = (fn: () => void): (() => void) => {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  };

  /** 快照仅在状态变化时更新引用。 */
  read = (): View => this.state;

  /** 同步通知 React，避免在音频回调内捕获过期状态。 */
  private update(patch: Partial<View>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.subscribers) fn();
  }

  /** 过期版本和登录失效立即撤销原店内容。网络异常保留只读资料。 */
  private failure(error: unknown): void {
    const known = error instanceof ResponseError;
    if (known && [401, 403, 404, 409, 410].includes(error.status)) {
      this.exit();
      this.update({ ...initial(), notice: error.message });
      return;
    }
    this.update({
      phase: "idle",
      notice: known ? error.message : "网络不稳定，已加载的资料仅供参考。",
      offline: !known,
    });
  }

  /** 定时复核服务是否仍然开放；丢弃旧检查，不能覆盖新一轮。 */
  async verify(interrupt?: number): Promise<void> {
    const { call, stage } = this.state;
    if (!call || stage !== "online" || (!interrupt && this.checking)) return;
    this.checking = true;
    const pending = this.turn;
    try {
      const result = await request<A5Reply>(interrupt ? "interrupt" : "state", {
        callId: call.callId, turn: interrupt,
      });
      if (this.state.call !== call || this.state.stage !== "online" || this.turn !== pending) return;
      const recovery = result.turn > (this.state.result?.turn ?? 0);
      this.update({ offline: false, ...(recovery && { result }) });
    } catch (error) {
      if (this.state.call !== call || this.state.stage !== "online" || this.turn !== pending) return;
      if (error instanceof ResponseError) this.failure(error);
      else this.update({ offline: true });
    } finally {
      this.checking = false;
    }
  }

  /** 先停本地播放，再撤销未提交的请求，已提交的意向通过服务端快照恢复。 */
  interrupt = (fromVoice = false): void => {
    const { phase } = this.state;
    this.job?.abort();
    if (!fromVoice) this.clearFrames?.();
    if (phase === "thinking" || phase === "updating") void this.verify(this.turn);
    this.update({ phase: "idle", caption: "" });
  };

  /** 在触控手势内解锁声音，设备无法播放时仍能阅读和选择。 */
  private audio(): AudioContext | null {
    try {
      return this.speaker.unlock();
    } catch {
      this.update({ audible: false, notice: "此浏览器不支持语音，请使用文字。" });
      return null;
    }
  }

  /** 对话由用户明确开始。初次接通才创建服务端会话，不在后台占用名额。 */
  async join(entry: A5Entry, voice: boolean): Promise<void> {
    if (this.state.stage === "joining" || this.state.stage === "online") return;
    this.turn = 0;
    this.update({ ...initial(), stage: "joining", audible: voice });
    if (voice) this.audio();
    const job = this.job = new AbortController();
    try {
      const call = await request<A5Call>("call", entry, job.signal);
      if (job.signal.aborted) return;
      this.update({
        stage: "online", call, lines: append([], "host", GREETING),
        audible: this.state.audible && call.voiceEnabled,
        notice: voice && !call.voiceEnabled ? "当前仅支持文字接待。" : this.state.notice,
      });
      if (this.state.audible) {
        void this.openMic();
        void this.play(0, GREETING);
      }
    } catch (error) {
      if (job.signal.aborted) return;
      this.update({ stage: "welcome" });
      this.failure(error);
    }
  }

  /** 打开本机录音；撤回权限、拒绝授权和设备断开均可继续键盘输入。 */
  async openMic(): Promise<void> {
    if (!this.state.call?.voiceEnabled || this.state.mic !== "off") return;
    const context = this.audio();
    if (!context) return;
    this.update({ mic: "starting", notice: "" });
    const { signal } = this.recording = new AbortController();
    try {
      const clear = await capture(context, {
        playing: this.speaker.playing,
        /** 检出语音时保留当前预录缓冲。 */
        start: () => {
          this.interrupt(true);
          this.update({ phase: "hearing", notice: "" });
        },
        finish: (body) => void this.recognize(body),
        overflow: () => this.update({ phase: "idle", notice: "这句话较长，请分开说。" }),
        lost: () => {
          if (!signal.aborted) this.mute("麦克风已断开，可继续打字。");
        },
      }, signal);
      if (signal.aborted) return;
      this.clearFrames = clear;
      this.update({ mic: "on" });
    } catch {
      if (signal.aborted) return;
      this.mute(!window.isSecureContext
        ? "麦克风需要 HTTPS，请用安全连接打开或继续打字。"
        : "未能开启麦克风，请检查权限，也可以打字。");
    }
  }

  /** 用户静音不影响小禾说话；仍在识别的输入则立即丢弃。 */
  mute(notice = ""): void {
    this.recording?.abort();
    this.clearFrames = undefined;
    if (["hearing", "recognizing"].includes(this.state.phase)) this.interrupt();
    this.update({ mic: "off", notice });
  }

  /** 仅用完整识别结果发起新一轮，未听清时不得自动修改意向。 */
  private async recognize(body: ArrayBuffer): Promise<void> {
    const { call } = this.state;
    if (!call || this.state.stage !== "online") return;
    const job = this.job = new AbortController();
    this.update({ phase: "recognizing" });
    try {
      const { text } = await request<{ text: string }>("voice?callId=" + encodeURIComponent(call.callId), body, job.signal);
      if (job.signal.aborted) return;
      if (!text.trim() || text.length > 800) {
        this.update({ phase: "idle", notice: "请再简短地说一遍。" });
        return;
      }
      await this.send({ kind: "ask", text });
    } catch (error) {
      if (!job.signal.aborted) this.failure(error);
    }
  }

  /** 当前操作取消之前的请求。所有选择和金额只采纳服务器确认的结果。 */
  async send(action: A5Action): Promise<void> {
    const { call, stage } = this.state;
    if (!call || stage !== "online") return;
    this.interrupt();
    if (this.state.audible) this.audio();
    const job = this.job = new AbortController();
    const turn = ++this.turn;
    this.update({
      phase: action.kind === "ask" ? "thinking" : "updating",
      lines: action.kind === "ask" ? append(this.state.lines, "user", action.text) : this.state.lines,
      notice: "",
    });
    try {
      const result = await request<A5Reply>("turn", { callId: call.callId, turn, action }, job.signal);
      if (job.signal.aborted || result.turn !== turn) return;
      const say = action.kind === "ask" && result.reply;
      this.update({
        result, phase: "idle", offline: false,
        lines: say ? append(this.state.lines, "host", result.reply) : this.state.lines,
      });
      if (say && this.state.audible) await this.play(turn, result.reply);
    } catch (error) {
      if (job.signal.aborted) return;
      this.failure(error);
      if (!(error instanceof ResponseError)) void this.verify(turn);
    }
  }

  /** 仅允许重听仍然有效的回复。 */
  replay(): void {
    const { phase, result } = this.state;
    if (phase !== "idle") return this.interrupt();
    if (!this.audio()) return;
    this.update({ audible: true, notice: "" });
    void this.play(result?.turn ?? 0, result?.reply || GREETING);
  }

  /** 切换播放偏好，静音时可以保留麦克风输入。 */
  toggleSpeaker(): void {
    const { phase, audible } = this.state;
    if (!audible && !this.audio()) return;
    if (phase === "speaking" || phase === "preparing") this.interrupt();
    this.update({ audible: !audible });
  }

  /** 句首切换字幕。无法及时获得语音就保留全文，不退回系统朗读。 */
  private async play(turn: number, text: string): Promise<void> {
    const call = this.state.call;
    if (!call?.voiceEnabled) return;
    const job = this.job = new AbortController();
    this.update({ phase: "preparing" });
    let started = false;
    const timer = setTimeout(() => {
      if (job.signal.aborted || started) return;
      job.abort();
      this.update({ phase: "idle", notice: "语音准备较慢，请先看文字。" });
    }, 9500);
    try {
      await this.speaker.speak(call.callId, turn, text, job.signal, (caption) => {
        if (job.signal.aborted) return;
        started = true;
        this.update({ phase: "speaking", caption });
      });
      if (!job.signal.aborted) this.update({ phase: "idle", caption: "" });
    } catch {
      if (!job.signal.aborted) {
        this.update({ phase: "idle", caption: "", notice: "语音暂不可用，请看文字。" });
        void this.verify();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** 挂断后只留本页最后一次结果，不允许继续提交新操作。 */
  hangup(): void {
    this.exit();
    this.update({ stage: "ended", phase: "idle", mic: "off", caption: "", notice: "" });
  }

  /** 页面退出或切店时同步停止本机设备，服务端用短会话过期兜底关停。 */
  exit = (): void => {
    const { call, stage } = this.state;
    this.job?.abort();
    this.recording?.abort();
    this.clearFrames = undefined;
    this.speaker.close();
    if (call && stage === "online") void request("close", { callId: call.callId }).catch(() => {});
  };
}
