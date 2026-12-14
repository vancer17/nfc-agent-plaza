/** QwenPaw-Data 2.0.0 原生 SSE 的商户视图。仅转发主对话可见正文和工具执行进度。 */
import { z } from "zod";
import type { FieldEvidence } from "@/domain/b1/history";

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
  | { type: "error"; text:string; code?:string; retryClarificationId?:string }
  | { type: "answer"; text:string; turnId:string }
  | { type: "done"; text: string; turnId?: string }
  | { type: "progress"; text: string; clearDraft?: boolean }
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
};
function toolProgress(name: string, args: Fields, tasks: Map<string,string>): string {
  if (name === "PlanCreate" && Array.isArray(args.tasks)) {
    tasks.clear();
    for (const item of args.tasks) {
      const task=fields(item);
      if (typeof task.id==="string" && typeof task.subject==="string") tasks.set(task.id,task.subject);
    }
    const subjects = args.tasks.map(task => fields(task).subject).filter((s): s is string => typeof s === "string" && !!s);
    if (subjects.length) return "分析计划\n" + subjects.map((s,i) => `${i + 1}. ${s}`).join("\n");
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
    return changes.length ? "调整分析计划："+changes.join("、") : toolLabels.PlanUpdate;
  }
  if (short === "TaskStateUpdate" && typeof args.task_id==="string" && tasks.has(args.task_id)) {
    const subject=tasks.get(args.task_id);
    return (args.state === "completed" ? "已完成：" : args.state === "in_progress" ? "正在核对：" : "更新步骤：")+subject;
  }
  if (short === "Skill" || short === "Bash" || short === "Write") {
    return short === "Skill" ? "正在选择分析方法" : short === "Write" ? "正在整理经营报告" : "正在核对分析结果";
  }
  return toolLabels[short] || (/sql/i.test(short) ? "正在查询门店数据" : "正在分析门店资料");
}

/** 按 Host 的消息类型过滤 reasoning、工具原始输出和子 Agent 消息，避免将它们误当作经营结论。 */
export class HostChatProjection {
  private readonly answers = new Map<string,string>();
  private readonly tasks = new Map<string,string>();
  private readonly emit: (event: ChatEvent) => void;
  constructor(emit: (event: ChatEvent) => void) { this.emit = emit; }

  accept(event: Fields): PendingClarification | "done" | undefined {
    if (fields(event.stream).type === "subagent") return;
    if (event.object === "response" && event.status === "in_progress") this.emit({type:"progress",text:"经营诊断已开始"});
    if (event.object === "response" && ["failed","cancelled"].includes(String(event.status))) {
      const code = fields(event.error).code;
      const message = event.status === "cancelled" ? "本次分析已停止。" :
        code === "MODEL_QUOTA" ? "模型额度已用尽，本次分析未完成。" :
        code === "MODEL_RATE_LIMIT" ? "分析模型暂时繁忙，请稍后重试。" :
        "经营分析未完成，请稍后重试。";
      this.emit({type:"error",text:message});
      return "done";
    }
    if (event.object === "response" && event.status === "completed") {
      const text = Array.from(this.answers.values()).filter(Boolean).join("\n\n").trim();
      this.emit(text ? {type:"done",text} : {type:"error",text:"本次分析结束，但分析服务未返回可展示的正文。"});
      return "done";
    }
    if (event.object === "error") throw new Error("upstream event failed");
    if (event.object === "content" && event.type === "text" && event.delta === true && typeof event.text === "string") {
      const id = String(event.msg_id);
      if (this.answers.has(id)) {
        this.answers.set(id,(this.answers.get(id) || "") + event.text);
        this.emit({type:"delta",text:event.text});
      }
    }
    if (event.object !== "message" || event.role !== "assistant") return;
    const content: Fields[] = Array.isArray(event.content) ? event.content.map(fields) : [];
    if (event.type === "message") {
      const id = String(event.id);
      if (!this.answers.has(id)) {
        if (this.answers.size) this.emit({type:"delta",text:"\n\n"});
        this.answers.set(id,"");
      }
      if (event.status === "completed") {
        const body = content.filter(c => c.type === "text" && typeof c.text === "string").map(c => c.text).join("");
        if (body) this.answers.set(id,body);
      }
      return;
    }
    if (event.type !== "plugin_call" || event.status !== "completed") return;
    const data = fields(content.find(c => c.type === "data")?.data);
    if (typeof data.name !== "string") return;
    const args = parseArguments(data.arguments);
    const publishStage = () => {
      const stage = Array.from(this.answers.values()).filter(Boolean).join("\n\n").trim();
      if (stage) this.emit({type:"progress", text:stage, clearDraft:true});
      this.answers.clear();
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
    this.emit({type:"progress",text:toolProgress(data.name,args,this.tasks),clearDraft});
  }
}
