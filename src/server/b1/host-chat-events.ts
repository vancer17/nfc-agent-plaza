/** QwenPaw-Data 2.0.0 原生 SSE 的商户视图。仅转发主对话可见正文和工具执行进度。 */
import { z } from "zod";
import type { FieldEvidence, ProgressKind } from "@/domain/b1/history";

export interface PendingClarification {
  id: string;
  cursor: number;
  title: string;
  expiresAt?: string;
  questions: { question: string; description?: string; choices: string[]; multiSelect?: boolean }[];
}

export type ChatEvent =
  | { type: "evidence"; text: string; evidence: FieldEvidence }
  | { type: "session"; sessionId: string; workspaceFileIds?:string[] }
  | { type: "delta"; text:string }
  | { type: "error"; text:string; code?:string; retryClarificationId?:string; partialText?:string }
  | { type: "answer"; text:string; turnId:string; archiveWarning?:string }
  | { type: "done"; text: string; turnId?: string; archiveWarning?:string }
  | { type: "progress"; kind?: ProgressKind; tool?: string; text: string; clearDraft?: boolean }
  | { type: "clarification"; text: string; questionId?: string; expiresAt?: string; questions: string[]; descriptions?: string[]; choices: string[][]; multiSelect: boolean[] };

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : {};
}
function parseArguments(value: unknown): Fields {
  if (typeof value !== "string") return fields(value);
  try { return fields(JSON.parse(value)); } catch { return {}; }
}
// Host 在输入校验之前就发布了工具调用。只有符合原生严格 schema 的问题才能等待真实回答。
const nonblank = z.string().regex(/\S/);
const questionsSchema = z.object({
  title: nonblank,
  questions: z.array(z.object({
    question: nonblank, description: z.string().optional(), multiSelect: z.boolean(),
    options: z.array(z.object({label: nonblank, description: z.string().nullable().optional()}).strict()),
  }).strict()).min(1),
}).strict();

export async function* hostEvents(response: Response): AsyncGenerator<Fields> {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("invalid SSE");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      buffer = (buffer + value).replace(/\r\n/g, "\n");
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (data) yield fields(JSON.parse(data));
      }
      if (buffer.length > 8 * 1024 * 1024) throw new Error("oversized SSE frame");
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

const toolLabels: Record<string,string> = {
  get_place_details: "正在核对地点详情", compare_walking_origins: "正在比较不同来向的步行路线",
  investigate_store_area: "正在核查门店周边与步行路线",
  PlanUpdate: "正在调整分析计划", TaskStateUpdate: "正在更新分析任务进度", PlanCreate: "正在制定分析计划",
  execute_sql: "正在查询门店数据", query_sql: "正在查询门店数据", get_schema: "正在读取数据字段",
  execute_read: "正在查询门店数据", cm_dataset_lookup: "正在定位门店数据表",
  get_graph_schema: "正在读取业务口径", search_graph_fulltext: "正在查找相关指标", query_graph: "正在核对指标定义",
  Skill: "正在读取分析方法", Read: "正在读取分析资料",
  read_file: "正在读取分析资料", write_file: "正在整理分析结果", spawn_subagent: "正在分工核查数据",
  get_store_overview: "正在查看门店概况", get_traffic_summary: "正在查看区域客流",
  compare_traffic_periods: "正在比较客流变化", get_entrance_flow: "正在核对入口情况", get_business_records: "正在读取经营记录",
};
type ToolProgress = {kind:"tool"|"plan"; text:string; tool?:string};
function toolProgress(name: string, args: Fields, tasks: Map<string,string>): ToolProgress {
  if (name === "PlanCreate") {
    tasks.clear();
    for (const item of Array.isArray(args.tasks) ? args.tasks : []) {
      const task=fields(item);
      if (typeof task.id==="string" && typeof task.subject==="string") tasks.set(task.id,task.subject);
    }
    const subjects = (Array.isArray(args.tasks) ? args.tasks : []).map(task => fields(task).subject)
      .filter((s): s is string => typeof s === "string" && !!s);
    return {kind:"plan",text:subjects.length ? "分析计划\n" + subjects.map((s,i) => `${i + 1}. ${s}`).join("\n") : toolLabels.PlanCreate};
  }
  const short = name.split("__").at(-1) || name;
  if (short === "PlanUpdate") {
    const changes: string[] = [];
    for (const raw of Array.isArray(args.changes) ? args.changes : []) {
      const change=fields(raw);
      if (typeof change.task_id !== "string") continue;
      const subject=fields(change.task).subject || tasks.get(change.task_id);
      if (typeof subject !== "string") continue;
      if (change.action === "delete") tasks.delete(change.task_id);
      else tasks.set(change.task_id,subject);
      changes.push((change.action==="delete" ? "移除" : change.action==="add" ? "加入" : "修订")+"「"+subject+"」");
    }
    return {kind:"plan",text:changes.length ? "调整分析计划："+changes.join("、") : toolLabels.PlanUpdate};
  }
  if (short === "TaskStateUpdate") {
    const subject=typeof args.task_id==="string" ? tasks.get(args.task_id) : undefined;
    const action=args.state === "completed" ? "已完成：" : args.state === "in_progress" ? "正在核对：" : "更新步骤：";
    return {kind:"plan",text:subject ? action+subject : toolLabels.TaskStateUpdate};
  }
  if (short === "Skill" || short === "Bash" || short === "Write") {
    return {kind:"tool",tool:short,text:short === "Skill" ? "正在选择分析方法" : short === "Write" ? "正在整理经营报告" : "正在核对分析结果"};
  }
  return {kind:"tool",tool:short,text:toolLabels[short] || (/sql/i.test(short) ? "正在查询门店数据" : "正在分析门店资料")};
}

interface VisibleMessage {
  text: string;
  complete: boolean;
}

const interruptionText = {
  output_limit: "本次回答已达到输出上限，可以继续追问。",
  stopped: "本次分析已停止。",
  quota: "模型额度已用尽，本次分析未完成。",
  rate_limit: "分析模型暂时繁忙，请稍后重试。",
  upstream_error: "经营分析未完成，请稍后重试。",
  incomplete_response: "未能确认回答已完整生成，请稍后重试。",
};
type Interruption = keyof typeof interruptionText;

/** 只检查上游协议提供的状态，不从用户可见的文本推断结束原因。 */
function interruption(event: Fields): Interruption | undefined {
  const metadata = fields(event.metadata), error = fields(event.error);
  const reasons = [
    event.finish_reason, event.stop_reason, fields(event.incomplete_details).reason,
    metadata.finish_reason, metadata.stop_reason, fields(metadata.incomplete_details).reason,
    error.code,
  ].filter((value): value is string => typeof value === "string").map(value => value.toLowerCase());
  if (event.status === "cancelled" || event.status === "canceled" ||
      reasons.some(reason => reason === "cancelled" || reason === "canceled")) return "stopped";
  if (reasons.some(reason => ["length","max_tokens","max_output_tokens","max_completion_tokens"].includes(reason))) return "output_limit";
  if (error.code === "MODEL_QUOTA") return "quota";
  if (error.code === "MODEL_RATE_LIMIT") return "rate_limit";
  if (event.object === "error" || ["failed","incomplete","error"].includes(String(event.status)) ||
      error.code || error.message || fields(event.incomplete_details).reason || fields(metadata.incomplete_details).reason ||
      reasons.some(reason => ["content_filter","error","failed"].includes(reason))) return "upstream_error";
}

/** 按 Host 的消息类型过滤 reasoning、工具原始输出和子 Agent 消息，避免将它们误当作经营结论。 */
export class HostChatProjection {
  private readonly answers = new Map<string,VisibleMessage>();
  private readonly tasks = new Map<string,string>();
  private readonly emit: (event: ChatEvent) => void;
  private readback = false;
  private messageFailure?: Interruption;
  constructor(emit: (event: ChatEvent) => void) { this.emit = emit; }

  get partialText(): string {
    return Array.from(this.answers.values(), message => message.text).filter(Boolean).join("\n\n").trim();
  }

  /** 仅完成信号与消息正文不一致时尝试回读原轮。明确的失败和取消不可通过回读变成成功。 */
  get needsReadback(): boolean { return this.readback; }

  private finish(event: Fields) {
    const text = this.partialText;
    const reason = interruption(event);
    const cause = reason === "upstream_error" ? this.messageFailure ?? reason : reason ?? this.messageFailure;
    this.readback = !cause && (!text || Array.from(this.answers.values()).some(message => !message.complete));
    if (cause || this.readback) {
      const code = cause ?? "incomplete_response";
      this.emit({type:"error",code,text:interruptionText[code],...(text ? {partialText:text} : {})});
    } else {
      this.emit({type:"done",text});
    }
  }

  accept(event: Fields): PendingClarification | "done" | undefined {
    if (fields(event.stream).type === "subagent") return;
    if (event.object === "response" && event.status === "in_progress") this.emit({type:"progress",kind:"stage",text:"经营诊断已开始"});
    if (event.object === "error" || (event.object === "response" &&
        ["completed","failed","incomplete","error","cancelled","canceled"].includes(String(event.status)))) {
      this.finish(event);
      return "done";
    }
    if (event.object === "content" && event.type === "text" && event.delta === true && typeof event.text === "string") {
      const message = typeof event.msg_id === "string" ? this.answers.get(event.msg_id) : undefined;
      if (message && event.text) {
        message.text += event.text;
        message.complete = false;
        this.emit({type:"delta",text:event.text});
      }
    }
    if (event.object !== "message" || event.role !== "assistant") return;
    const content: Fields[] = Array.isArray(event.content) ? event.content.map(fields) : [];
    if (event.type === "message") {
      if (typeof event.id !== "string" || !event.id) return;
      const id = event.id;
      let message = this.answers.get(id);
      if (!message) {
        if (this.answers.size) this.emit({type:"delta",text:"\n\n"});
        message = {text:"",complete:false};
        this.answers.set(id,message);
      }
      this.messageFailure ??= interruption(event);
      if (event.status === "completed" || this.messageFailure) {
        const body = content.filter(c => c.type === "text" && typeof c.text === "string").map(c => c.text).join("");
        // 完整快照可以补全未收到的增量。缩短或矛盾的快照不能无提示覆盖已经展示的正文。
        const matches = body.trim().startsWith(message.text.trim());
        message.complete = event.status === "completed" && !!body.trim() && matches;
        if (matches && body) message.text = body;
      }
      return;
    }
    if (event.type !== "plugin_call" || event.status !== "completed") return;
    const data = fields(content.find(c => c.type === "data")?.data);
    if (typeof data.name !== "string") return;
    const args = parseArguments(data.arguments);
    const publishStage = () => {
      this.answers.clear();
      this.messageFailure = undefined;
    };
    if (data.name === "ask_user_question" && typeof data.call_id === "string") {
      const checked = questionsSchema.safeParse(args);
      if (!checked.success) return;
      const parsed = checked.data;
      publishStage();
      return {id:data.call_id,cursor:Number(event.sequence_number),title:parsed.title,
        expiresAt:typeof fields(event.metadata).expires_at === "string" ? String(fields(event.metadata).expires_at) : undefined,
        questions:parsed.questions.map(q=>({question:q.question,...(q.description?.trim()?{description:q.description.trim()}:{}),multiSelect:q.multiSelect,choices:q.options.map(o=>o.label)}))};
    }
    if (fields(event.metadata).awaiting_confirmation === true) {
      throw new Error("本次分析需要额外的工具执行权限，已停止。");
    }
    const clearDraft = this.answers.size > 0;
    publishStage();
    this.emit({type:"progress",...toolProgress(data.name,args,this.tasks),clearDraft});
  }
}
