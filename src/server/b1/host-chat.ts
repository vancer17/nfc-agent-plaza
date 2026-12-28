/** 商家工作台连接 QwenPaw-Data 原生会话、工具事件和澄清反馈。分析与计划由上游运行时执行。 */
import { setTimeout as delay } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { merchantSupplement, supplementSchema } from "./chat-supplement";
import { bindWorkspaceDraft, getWorkspaceAttachments, linkWorkspaceInputs, linkWorkspaceRecall, releaseWorkspaceDraft, saveWorkspaceUpload } from "./workspace-store";
import { stageWorkspaceFile } from "./workspace-host";
import { captureWorkspaceTurn } from "./workspace-artifacts";
import { prepareWorkspaceInput, citedWorkspacePaths } from "./chat-workspace-inputs";
import { isOperatingNoteOnlyRequest, captureRequestedNote, captureSuggestedNote, recallOperatingNoteEvidence } from "./notes";
import { readWorkbook } from "./workbook";
import { prepareReviewEvidence, removeReviewEvidence } from "./reviews";
import { inspectFieldPhoto, removeFieldPhoto } from "./field-photo";
import { fieldNote, mapForThread, getMapLocationContext, mapEvidenceForHistory, seedMapEvidence, nativeMapResults, openMapAccess, resumedWorkspaceRestriction } from "./field-investigation";
import { mapRequestSchema } from "./map-investigation";
import { storeToolServer } from "./store-access";
import { asksAboutShopLocation } from "./shop-map-intent";
import { pinToWgs84 } from "@/domain/shop-map";
import { z } from "zod";
import type { HistoryExchange, HistoryStatus, ProgressEntry } from "@/domain/b1/history";
import { diagnosisWindows, formatDiagnosisWindow } from "@/domain/b1/evidence";
import type { ShopConfig } from "@/domain/shops";
import { ShopError } from "@/server/shops/http";
import { getServerRuntimeConfig } from "@/config/runtime";
import { hostDatasource, prepareHostShop, prepareGroupHost } from "./host-datasource";
import { HostChatProjection, hostEvents, type ChatEvent, type PendingClarification } from "./host-chat-events";
import { claimThread, createThread, discardNewThread, markActive, releaseThread, type HostThread } from "./host-chat-store";
import { reserveB1Generation } from "./private-inputs";
import { validAsOf, validPeriod } from "./validation";

export const chatSchema = z.object({
  message: z.string().trim().min(1).max(4000), sessionId: z.uuid().optional(),
  period: z.enum(["week","lastWeek"]).optional(), asOf: z.string().optional(),
  clarificationId: z.string().min(1).max(200).optional(), skip:z.boolean().optional(), supplement:supplementSchema.optional(),
  draftId:z.uuid().optional(), attachmentsOnly:z.boolean().optional(), workspaceFileIds:z.array(z.uuid()).max(8).optional(),
  map:mapRequestSchema.optional(), photo:z.literal(true).optional(), review:z.literal(true).optional(),
  answers: z.array(z.string().trim().max(4000)).min(1).max(12).optional(),
  selections: z.array(z.array(z.string().trim().min(1).max(4000)).max(32)).min(1).max(12).optional(),
  location: z.object({label:z.string().trim().min(1).max(160),latitude:z.number().min(-90).max(90).optional(),
    longitude:z.number().min(-180).max(180).optional()}).strict()
    .refine(v=>(v.latitude === undefined) === (v.longitude === undefined)).optional(),
}).strict();
export type Input = z.infer<typeof chatSchema>;
export interface HostCheckpoint {
  promptHash?:string; native?:string; clarificationId?:string; cursor:number; exchange:HistoryExchange;
  fileIds:string[]; recalledNoteIds:string[]; noteOnly:boolean; clarificationAnswer?:ReturnType<typeof clarificationAnswers>;
}
export interface RunHooks {
  group?: { ids: string[]; key: string; bindingKey: string };
  runId:string; requestId:string; createdAt:string; thread:HostThread; resume?:HostCheckpoint;
  event:(event:ChatEvent,key?:string)=>void;
  upstream:(id:string)=>void;
  checkpoint:(value:HostCheckpoint)=>void;
}
export class DispatchUncertain extends Error {}

const id = z.string().regex(/^[\w-]{1,160}$/);
const sessionResult = z.object({session:z.object({id})});
const chatResult = z.object({chat:z.object({id})});
class NativeConflict extends ShopError {}
class NativeGone extends ShopError {}
const ACCESS_ERROR = "经营诊断服务尚未配置，请联系管理员。";

export function hostRequest(path: string, body?: unknown, signal: AbortSignal = AbortSignal.timeout(20000), method?: "DELETE", extraHeaders?:Record<string,string>) {
  const runtime = getServerRuntimeConfig().b1;
  const url = runtime.hostUrl;
  const token = runtime.token;
  if (!token) throw new ShopError(503,ACCESS_ERROR);
  return fetch(url + "/api" + path, {method:method ?? (body === undefined ? "GET" : "POST"), signal, redirect:"error",cache:"no-store",
    headers:{Authorization:`Bearer ${token}`, ...extraHeaders, ...(body === undefined || body instanceof FormData ? {} : {"Content-Type":"application/json"})},
    body:body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body)}).then(response => {
    if (response.ok) return response;
    if (response.status === 409) throw new NativeConflict(409,"当前对话已在运行或追问已结束，请刷新状态后再试。");
    if (response.status === 404 && body === undefined) throw new ShopError(404,"未找到该分析资料。");
    if (response.status === 404) throw new NativeGone(409,"上游对话或追问已结束，请开始新对话。");
    if (response.status === 401 || response.status === 403) throw new ShopError(503,"经营诊断服务凭据不可用，请联系管理员。");
    throw new ShopError(502,"经营诊断服务未接受本次请求，请稍后再试。");
  }, () => {throw new ShopError(503,"经营诊断服务暂时无法连接，请稍后重试。");});
}

async function stopNative(thread: HostThread) {
  if (!thread.active || thread.active.startsWith("note-")) return;
  const query = new URLSearchParams({session_id:thread.upstream,chat_id:thread.active});
  await hostRequest("/console/chat/stop?" + query,{},AbortSignal.timeout(8000)).catch(() => undefined);
}

// 不同路由打包入口在同一工作进程内可即时关闭另一标签页上的旧流。
const hostProcess=globalThis as typeof globalThis & {b1ActiveStreams?:Map<string,AbortController>};
const streams=hostProcess.b1ActiveStreams ??= new Map<string,AbortController>();

export async function deleteNativeHistory(id:string,upstream:string,active:string) {
  if (!upstream) return;
  if (active && !active.startsWith("note-")) {
    const query=new URLSearchParams({session_id:upstream,chat_id:active});
    // 已结束的运行也可能有陈旧的 active 值。最终以原生 DELETE 是否接受为准。
    await hostRequest("/console/chat/stop?"+query,{},AbortSignal.timeout(5000)).catch(()=>undefined);
  }
  streams.get(id)?.abort();
  for (const wait of [0,200,500,1000,1800]) {
    if (wait) await delay(wait);
    try {
      await hostRequest("/sessions/"+encodeURIComponent(upstream),undefined,AbortSignal.timeout(6000),"DELETE");
      return;
    } catch(error) {
      if (error instanceof ShopError && error.status===404) return;
      if (!(error instanceof NativeConflict)) throw error;
    }
  }
  throw new ShopError(409,"会话仍在停止中，请稍后再试删除。");
}

/** 当前轮明确限定附件时，同时约束主动检索和交给分析器的依据。 */
function onlyAttachedMaterials(message:string) {
  return /(?:^|[。？！；，、\s])(?:请\s*)?(?:只|仅)(?:限|能)?\s*(?:根据|依据|基于|使用|用|看|分析|核对|考虑|参考)[^。！？；\n]{0,42}(?:附件|上传的|选(?:中|择)的|这份|这两份|这几份|这张表|这些文件)/u.test(message);
}
/** 依据受理的门店集合和会话时点生成跨店问题，仅说明本轮可用的只读经营工具。 */
function groupIntro(input:Input, thread:HostThread, group:NonNullable<RunHooks["group"]>): string {
  const {current,previous} = diagnosisWindows(input.period || "week",new Date(thread.asOf));
  return [
    "所有门店经营诊断，范围共 "+group.ids.length+" 家。默认按北京时间比较 "+formatDiagnosisWindow(current)+" 和 "+formatDiagnosisWindow(previous)+"。经营者指定周期时按指定周期。",
    "本轮仅可使用 "+storeToolServer+" 只读经营工具。按经营者的问题选择依据，缺少数据时说明限制，不把缺测记为零。",
    "回答面向门店负责人：先用经营语言直接回答核心问题，再按门店说明必要依据和可执行建议。不要展示表名、字段名、SQL、内部编号、技术口径或计算过程。不同门店分别说明，不能把跨店数据混成一家。只有关键事实缺失且会阻止判断时，才向经营者提问。",
    "请在对话里直接回答，不生成附件。", "经营者的问题：", input.message,
  ].join("\n");
}

function intro(input: Input, thread: HostThread, shop: ShopConfig, evidence: string, owner:string, materialOnly:boolean): string {
  const {current,previous} = diagnosisWindows(input.period || "week",new Date(thread.asOf));
  const wantsMap=!materialOnly && (!!input.map || !!input.location || asksAboutShopLocation(input.message,shop.merchant.name));
  const location = wantsMap ? getMapLocationContext(thread,owner,shop.merchant.id) : null;
  const locationNote = location ? "门店登记地址：" + (location.registeredAddress || "未登记") +
    "。本次调查的位置状态：" + JSON.stringify({来源:location.source,位置:location.label,定位:location.center}) +
    "。已登记地址和地图入口坐标是两个字段。地址有值而尚无坐标时，如实说明已有的地址。可先用地图工具读取确认位置，必要时查 store_profile 的历史私有位置。" : "";
  return [
    "门店经营诊断。当前门店："+shop.merchant.name+"。本轮统计范围（北京时间）：本期 "+formatDiagnosisWindow(current)+"；对比期 "+formatDiagnosisWindow(previous)+"。经营者指定其他时间时按指定时间。",
    "请直接根据经营者的问题自主选择必要工具。经营数据、区域客流、周期对比、入口情况和经营记录优先使用 b1_store 工具；门店资料、历史笔记或地图调查可使用 b1_maps 工具。只有现有业务工具无法覆盖的专题分析，才使用通用数据查询。",
    "回答面向门店负责人：先用经营语言直接回答问题，再给必要依据和可执行建议。不要展示表名、字段名、SQL、内部编号、技术口径或计算过程，也不要把内部检查步骤写进正文。数据不足时简洁说明判断边界。确实需要业务资料时再向经营者提问；经营者已明确跳过时按现有资料回答。",
    materialOnly ? "经营者限定仅使用本轮选中的文件回答，这些文件是本轮唯一依据；门店数据、地图和以往笔记均不参与本轮判断。文件无法确认的问题直接说明未知。" : "需要门店资料时可用 b1_maps 搜索并打开当前店可见的文件和已有笔记。经营者随本轮提交的资料已经可用。",
    "简单查数直接回答。只有经营者明确要求正式报告或导出文件时，才生成对应报告和明细。",
    materialOnly ? "" : wantsMap ? "分析店址、竞品或步行路线时使用本轮已取得的地图回执，按需调用 investigate_store_area、get_place_details 或 compare_walking_origins；地点来自经营者原话或已确认门店。已有中心与相同查询沿用回执。保留查询时间、范围、供应方，周边设施只作环境线索。" : "店址、周边或路线问题可按需使用本店已登记地图入口和地图工具。",
    /门店(?:资料|概览|总览)|数据来源(?:文档|说明|清单)|资料总览/u.test(input.message) ?
      "经营者要求整理文档时，核对当前店可见资料，标明出处、适用时间及未知项。使用原生文件工具把总览或数据来源说明写到 reports/ 下的 Markdown 文件，回复附实际文件链接。" : "",
    /(?:只|仅|就).{0,8}(?:核实|能确认|能确定|已知)|不(?:用|要)(?:追问|再问|补充)/u.test(input.message) ?
      "经营者要求只答已核实的事项。直接交付已有证据和边界，无需追问或推断缺失事实。" : "",
    /(?:只需|只要|仅需|就).{0,4}(?:保存|记下|更正)/u.test(input.message) ?
      "本次请求是记录经营者提供的信息。简短回应，明确内容来自店主。保存结果由资料空间提供；无需额外查数或制作报告。" : "",
    locationNote, evidence, "经营者的问题：", input.message,
  ].filter(Boolean).join("\n");
}

/** 追问时仅在店主给出新的入口坐标后重取定位，沿用同一会话、同一个原生追问。 */
function hasNewLocationForQuestion(input:Input, pending:PendingClarification|null, thread:HostThread, owner:string, shopId:string) {
  const point = input.location;
  if (!pending || point?.latitude === undefined || point.longitude === undefined) return false;
  const question = [pending.title,...pending.questions.flatMap(q => [q.question,q.description || ""])].join(" ");
  if (!/门店入口|参照点|地标|地址|店址|定位|门牌|位置|地图/u.test(question)) return false;
  const before = getMapLocationContext(thread,owner,shopId);
  if (!before.center) return true;
  const old = pinToWgs84(before.center);
  return Math.abs(point.latitude-old.lat)>1e-7 || Math.abs(point.longitude-old.lng)>1e-7;
}

function historyExchange(exchange:HistoryExchange):HistoryExchange {
  if (!exchange.fieldEvidence?.length) return exchange;
  return {...exchange,fieldEvidence:exchange.fieldEvidence.map(item=>item.kind==="map"?mapEvidenceForHistory(item):item)};
}

function clarificationAnswers(pending: PendingClarification, input: Input, hasMaterials: boolean) {
  if (input.clarificationId && input.clarificationId !== pending.id) throw new ShopError(409,"此追问已更新，请回答当前问题。");
  const skip = "经营者主动跳过本次补充。请用两三句话说明已有事实和判断边界。本轮不再询问或把已跳过的缺项列作任务。仅用正文交付已核实的结论和边界；无需列出步骤、内部文件名或 YAML 链接。";
  const answers = input.answers ?? (pending.questions.length === 1 ? [input.message] : []);
  if (!input.skip && ((answers.length !== pending.questions.length && !(hasMaterials && !answers.length)) ||
    (input.selections && input.selections.length !== pending.questions.length))) throw new ShopError(422,"请逐项回答或选择跳过。");
  return {clarification_id:pending.id,result:{status:"answered",answers:pending.questions.map((q,i) => {
    if (input.skip) return {question:q.question,selected_options:[] as string[],custom_text:skip};
    const reply = answers[i] || "";
    const explicit = input.selections?.[i];
    const selected = explicit?.length ? explicit : q.choices.includes(reply) ? [reply] : [];
    if ((!q.multiSelect && selected.length > 1) || selected.some(s=>!q.choices.includes(s)) || new Set(selected).size !== selected.length) {
      throw new ShopError(422,"请从这一追问提供的选项中选择。");
    }
    if (!reply && !selected.length && !hasMaterials) throw new ShopError(422,"请回答问题，或选择本次跳过。");
    const text = reply && reply !== selected.join("、") ? reply : "";
    return {question:q.question,selected_options:selected,custom_text:text || (hasMaterials && !selected.length ? "见本次提交的资料。" : null)};
  })}};
}

/** 归一化到经营者选择的首张工作表，存进当前 session 的原生产物目录；暂停中的运行也能直接读取。 */
async function workbookEvidence(file: File, thread: HostThread, signal: AbortSignal) {
  const rows = await readWorkbook(file);
  const escape = (value:unknown) => '"' + String(value ?? "").replaceAll('"','""') + '"';
  const columns = Object.keys(rows[0]);
  const csv = [columns.map(escape).join(","), ...rows.map(row => columns.map(c=>escape(row[c])).join(","))].join("\r\n");
  const hash = createHash("sha256").update(csv).digest("hex").slice(0,20);
  const form = new FormData();
  form.append("file",new Blob([csv],{type:"text/csv;charset=utf-8"}),`经营补充-${hash}.csv`);
  const response = await hostRequest("/sessions/"+thread.upstream+"/files/upload",form,AbortSignal.any([signal,AbortSignal.timeout(60000)]));
  const saved = z.object({path:z.string().regex(/^uploads\/[\w\u4e00-\u9fff-]+\.csv$/)}).parse(await response.json());
  return "经营者已上传本次经营工作表。请先从当前会话产物目录读取此文件，核对列名和周期后再计算。"+
    JSON.stringify({文件名:file.name.slice(0,180),相对路径:saved.path,行数:rows.length,列名:columns});
}
/** 工具调用写入事件表后，运行时才进入等待状态。原生 409 表示该次回答没有入队，可用原调用 ID 再试。 */
async function answerNative(thread: HostThread, answer: ReturnType<typeof clarificationAnswers>) {
  const path = `/sessions/${thread.upstream}/chats/${thread.active}/clarification/answer`;
  for (const wait of [0,150,350,700,1400,2000]) {
    if (wait) await delay(wait);
    try { await hostRequest(path,answer); return; }
    catch (error) {
      if (!(error instanceof NativeConflict)) throw error;
    }
  }
  throw new ShopError(409,"追问尚未就绪或已结束，请稍后重试，或开始新对话。");
}

/** 原生服务流断开后沿用相同 chat 和序号重读；不重新提交模型调用。 */
async function* nativeEvents(thread:HostThread,origin:number,signal:AbortSignal,hooks?:RunHooks) {
  let cursor=origin,failures=0;
  while (!signal.aborted) {
    try {
      const response=await hostRequest(`/sessions/${thread.upstream}/chats/${thread.active}/events?after_sequence_number=${cursor}`,undefined,signal);
      for await (const event of hostEvents(response)) {
        const seq=event.sequence_number;
        if (typeof seq==="number" && Number.isSafeInteger(seq)) {
          if(hooks && seq<=cursor) continue;
          cursor=seq;
        }
        failures=0;
        yield event;
      }
      if (!hooks) return;
    } catch(error) {
      if (!hooks || signal.aborted || error instanceof ShopError && error.status===404) throw error;
    }
    if(!hooks) break;
    if(!failures) hooks.event({type:"progress",kind:"stage",text:"正在恢复分析服务连接，已保留本轮进度"});
    await delay(Math.min(5000,300*2**Math.min(failures++,5)),undefined,{signal});
  }
  signal.throwIfAborted();
}

/** 完整性存疑时只回读同一原生轮次，不重新提交问题；正文必须覆盖已展示的前缀才接受。 */
async function readbackNativeAnswer(thread:HostThread, partial:string, signal:AbortSignal) {
  if (!thread.active || thread.active.startsWith("note-")) return;
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
  const snapshot=z.object({
    session:z.object({id:z.string()}),
    chats:z.array(z.object({id:z.string(),session_id:z.string(),status:z.string()})),
  }).parse(await (await hostRequest("/sessions/"+encodeURIComponent(thread.upstream)+"/snapshot?limit=25",undefined,bounded)).json());
  if (snapshot.session.id!==thread.upstream) return;
  const chat=snapshot.chats.find(item=>item.id===thread.active && item.session_id===thread.upstream);
  if (chat?.status!=="completed") return;
  const response=await hostRequest(`/sessions/${encodeURIComponent(thread.upstream)}/chats/${encodeURIComponent(thread.active)}/events?after_sequence_number=-1`,undefined,bounded);
  let complete:Extract<ChatEvent,{type:"done"}>|undefined;
  const replay=new HostChatProjection(event=>{if(event.type==="done")complete={...event,turnId:thread.active};});
  for await (const event of hostEvents(response)) {
    const state=replay.accept(event);
    if (state==="done") break;
  }
  if (!complete || replay.needsReadback || !complete.text.trim()) return;
  const seen=partial.trim(), full=complete.text.trim();
  return !seen || full.startsWith(seen) ? complete.text : undefined;
}

/** 按已授权的经营者、门店范围和本轮输入派发或续答原生会话，返回可取消的诊断事件流。 */
export async function chatWithHost(raw: unknown, owner: string, shop: ShopConfig, requestSignal: AbortSignal, file?: File, hooks?:RunHooks): Promise<Response> {
  const parsed = chatSchema.safeParse(raw);
  if (!parsed.success) throw new ShopError(422,"请填写 1 至 4000 字的问题并检查时间范围。");
  const input = parsed.data;
  const answering = Boolean(input.answers || input.selections || input.skip || input.clarificationId);
  if (input.photo && !file) throw new ShopError(422,"请选择一张现场照片。");
  if (input.review && (!file || input.photo)) throw new ShopError(422,"请单独选择一份评价文件。");
  const hasMaterials = Boolean(file || input.workspaceFileIds?.length || input.supplement || input.map || (input.location && !input.skip));
  if (input.skip && hasMaterials) throw new ShopError(422,"请提交补充资料或选择跳过。");
  const period = validPeriod(input.period ?? null);
  const asOf = input.asOf === undefined ? undefined : validAsOf(input.asOf).toISOString();
  const group = hooks?.group;
  const datasource = group ? await prepareGroupHost(group.ids, group.key, requestSignal, group.bindingKey) : await prepareHostShop(shop,requestSignal);
  const scope = {owner,shop:shop.merchant.id,datasource,period,asOf};
  let thread: HostThread;
  if (hooks) {
    thread=hooks.thread;
    if (!thread.upstream) {
      const created=await hostRequest("/sessions",{title:group ? "所有门店的经营诊断" : `${shop.merchant.name}的经营诊断`,datasource_id:datasource,enable_clarification:true},requestSignal);
      thread.upstream=sessionResult.parse(await created.json()).session.id;
      try { hooks.upstream(thread.upstream); }
      catch(error) {
        await hostRequest("/sessions/"+thread.upstream,undefined,AbortSignal.timeout(6000),"DELETE").catch(()=>undefined);
        throw error;
      }
    }
  } else if (input.sessionId) thread = claimThread(scope,input.sessionId);
  else {
    if (answering) throw new ShopError(422,"请在原对话中回答追问。");
    const response = await hostRequest("/sessions",{title:`${shop.merchant.name}的经营诊断`,datasource_id:datasource,enable_clarification:true});
    const upstream=sessionResult.parse(await response.json()).session.id;
    try { thread = createThread(scope,upstream); }
    catch (error) {
      await hostRequest("/sessions/"+upstream,undefined,AbortSignal.timeout(6000),"DELETE").catch(()=>undefined);
      throw error;
    }
  }
  let pending = thread.pending;
  const exchange:HistoryExchange = hooks?.resume?.exchange ?? {question:input.message,answer:"",progress:[],recordedAt:hooks?.createdAt??new Date().toISOString(),
    ...(hooks?{runId:hooks.runId,requestId:hooks.requestId}:{})};
  if(input.attachmentsOnly!==undefined)exchange.attachmentsOnly=input.attachmentsOnly;
  if (input.skip) exchange.skipped=true;
  const started=hooks?Date.parse(hooks.createdAt):Date.now();
  const photoScope={owner,shop:scope.shop,sessionId:thread.id};
  const reviewScope = {owner, shop:scope.shop, session:thread.id};
  let provisionalReview:string|undefined;
  let provisionalPhoto:string|undefined;
  const rollbackInputs:(()=>void)[]=[];
  const fileIds=[...new Set(input.workspaceFileIds??[])];
  const explicitlyLimited=!!(file || fileIds.length) && onlyAttachedMaterials(input.message);
  let materialOnly=explicitlyLimited;
  let inheritedIds:readonly string[]|undefined;
  let recalledNoteIds:string[]=[];
  let noteReceipt:Promise<string>=Promise.resolve("");
  let noteOnly=false;
  let noteFailed=false;
  let draftBound=false;
  let cursor = -1;
  let intent=false;
  function checkpoint(native?:string,promptHash?:string,clarificationAnswer?:ReturnType<typeof clarificationAnswers>) {
    requestSignal.throwIfAborted();
    hooks?.checkpoint({native,promptHash,clarificationId:pending?.id,clarificationAnswer,cursor,exchange:historyExchange(exchange),fileIds,recalledNoteIds,noteOnly});
    intent=Boolean(hooks);
  }
  try {
    const restored=hooks?.resume;
    if (restored?.native) {
      cursor=restored.cursor;
      fileIds.splice(0,fileIds.length,...restored.fileIds);
      recalledNoteIds=restored.recalledNoteIds;
      noteOnly=restored.noteOnly;
      if(restored.clarificationAnswer) {
        // 回执丢失时继续同一已知 call_id。活动运行只接受一次该工具结果。
        try { await answerNative(thread,restored.clarificationAnswer); }
        catch(error) {if(!(error instanceof ShopError) || error.status!==409) throw new DispatchUncertain();}
        hooks?.checkpoint({...restored,clarificationAnswer:undefined});
      }
      markActive(thread,restored.native,historyExchange(exchange),restored.clarificationId);
    } else {
    if (!pending && answering) throw new ShopError(409,"这条追问已结束，请重新发送问题。");
    if (pending) {
      if (pending.expiresAt && Date.parse(pending.expiresAt) <= Date.now()) {
        await stopNative(thread);
        pending=null;
        thread.active="";
        if (answering) throw new ShopError(409,"这条追问已超时，请重新发送问题。");
      }
    }
    if (!group && pending && !explicitlyLimited) {
      inheritedIds=resumedWorkspaceRestriction(thread,owner,scope.shop);
      materialOnly=inheritedIds!==undefined;
    }
    const answer = pending ? clarificationAnswers(pending,input,hasMaterials) : null;
    noteOnly=!group && !pending && !answering && !hasMaterials && isOperatingNoteOnlyRequest(input.message);
    if (!pending && !reserveB1Generation()) throw new ShopError(429,"今日经营诊断额度已用完。");
    const notes: string[] = [];
    if (input.draftId) {
      bindWorkspaceDraft(owner,scope.shop,input.draftId,thread.id);
      draftBound=true;
    }
    if (!group && !input.skip && !noteOnly && !materialOnly) {
      const memory=await recallOperatingNoteEvidence(owner,scope.shop,input.message);
      if (memory.text) {
        notes.push(memory.text);
        recalledNoteIds=memory.fileIds;
        const recalled=getWorkspaceAttachments(owner,scope.shop,{sessionId:thread.id},recalledNoteIds);
        const paths=await Promise.allSettled(recalled.map(({item,bytes})=>stageWorkspaceFile(thread.upstream,item,bytes,requestSignal)));
        const references=paths.flatMap((result,i)=>result.status==="fulfilled"?
          [{资料ID:recalled[i].item.id,版本:recalled[i].item.version,引用:"["+recalled[i].item.title+"](#artifact:"+result.value+")"}]:[]);
        if (references.length) notes.push("若回答实际使用了经营笔记，请在相关判断后附该固定版本的来源链接。"+JSON.stringify(references));
      } else if (/(?:之前|上次|先前|过去|曾经|前次).{0,12}(?:说|提|记|存)|(?:历史|门店|经营)笔记/u.test(input.message))
        notes.push("本轮检索没有找到匹配的已发布门店经营笔记。说明能够核实到的范围；缺少该事件的来源时不要假定日期或原因。");
    }
    if (fileIds.length) {
      const selected=getWorkspaceAttachments(owner,scope.shop,{sessionId:thread.id},fileIds);
      notes.push(materialOnly ? "本次只使用下列选中的文件作答，其他来源不在经营者指定的范围内。" : "经营者为本轮选取的资料如下。使用前读取实际内容。");
      for (let offset=0;offset<selected.length;offset+=2) {
        requestSignal.throwIfAborted();
        const batch=selected.slice(offset,offset+2);
        const label=batch.every(source=>source.item.mime.startsWith("image/"))?"正在识别本轮照片":"正在读取本轮资料";
        hooks?.event({type:"progress",kind:"stage",text:label+"（"+(offset+1)+(batch.length>1?"–"+(offset+batch.length):"")+"/"+selected.length+"）"});
        const prepared=await Promise.allSettled(batch.map(async source=>{
          const part:HistoryExchange={question:input.message,answer:"",progress:[]};
          const note=await prepareWorkspaceInput(source,{...photoScope,upstream:thread.upstream,shopName:shop.merchant.name},
            input.message,part,dispose=>rollbackInputs.push(dispose),requestSignal);
          return {note,evidence:part.fieldEvidence??[]};
        }));
        for(const result of prepared) {
          if(result.status==="rejected") throw result.reason;
          notes.push(result.value.note);
          if(result.value.evidence.length) (exchange.fieldEvidence??=[]).push(...result.value.evidence);
        }
      }
    }
    const mapRequest = group || noteOnly || materialOnly ? undefined : input.map ?? (
      (!input.sessionId && asksAboutShopLocation(input.message, shop.merchant.name)) ||
      hasNewLocationForQuestion(input, pending, thread, owner, scope.shop) ? {} : undefined
    );
    let toolHeaders=noteOnly || materialOnly ? undefined : openMapAccess(thread,Boolean(pending),input.message,input.location);
    if (pending && input.location && !input.skip) notes.push("经营者为当前会话确认的位置：" + JSON.stringify(input.location));
    if (mapRequest) {
      hooks?.event({type:"progress",kind:"stage",text:"正在核对门店位置与地图资料"});
      const result=await mapForThread(mapRequest,thread,owner,scope.shop,requestSignal);
      if (!input.map?.keyword?.trim() && !input.map?.origin?.trim()) result.label = "门店定位核查";
      seedMapEvidence(thread,result);
      (exchange.fieldEvidence??=[]).push(result);
      notes.push(fieldNote(result));
    }
    if (file && input.photo) {
      const photo=await inspectFieldPhoto(photoScope,file,input.message,requestSignal);
      provisionalPhoto=photo.photoId;
      (exchange.fieldEvidence??=[]).push(photo);
      notes.push(fieldNote(photo));
    } else if (file && input.review) {
      const prepared = await prepareReviewEvidence(file,{...reviewScope,shopName:shop.merchant.name});
      provisionalReview = prepared.evidence.datasetId;
      const form = new FormData();
      form.append("file",new Blob([prepared.csv],{type:"text/csv;charset=utf-8"}),"评价样本-"+provisionalReview+".csv");
      const upload = await hostRequest("/sessions/"+thread.upstream+"/files/upload",form,AbortSignal.any([requestSignal,AbortSignal.timeout(60000)]));
      const saved = z.object({path:z.string().regex(/^uploads\/[\w\u4e00-\u9fff-]+\.csv$/)}).parse(await upload.json());
      (exchange.fieldEvidence??=[]).push(prepared.evidence);
      notes.push(prepared.note + "\n原生会话文件路径：" + saved.path);
    } else if (file) notes.push(await workbookEvidence(file,thread,requestSignal));
    if (file) {
      const original=await saveWorkspaceUpload(owner,scope.shop,{sessionId:thread.id},file,"session",thread.lease);
      fileIds.push(original.id);
    }
    if (materialOnly) {
      const selectedIds=[...new Set([...(inheritedIds??[]),...fileIds])];
      toolHeaders=openMapAccess(thread,Boolean(pending),input.message,input.location,selectedIds);
    }
    if (fileIds.length) exchange.workspaceFileIds=fileIds;
    if (input.supplement) {
      notes.push(merchantSupplement(scope.shop,period,thread.asOf,input.supplement));
      if (input.supplement.saveToShop) await prepareHostShop(shop,requestSignal);
    }
    requestSignal.throwIfAborted();
    const evidence = notes.join("\n");
    if (noteOnly) {
      if (thread.active) await stopNative(thread);
      const noteId="note-"+(hooks?.runId??randomUUID());
      checkpoint(noteId);
      markActive(thread,noteId,historyExchange(exchange));
    } else if (pending && answer) {
      if (evidence) {
        const first = answer.result.answers[0];
        first.custom_text = [first.custom_text, input.message, evidence].filter((s,i,all)=>s && all.indexOf(s)===i).join("\n");
      }
      cursor=pending.cursor;
      checkpoint(thread.active,undefined,answer);
      await answerNative(thread,answer);
      checkpoint(thread.active);
      markActive(thread,thread.active,historyExchange(exchange),pending.id);
    } else {
      if (thread.active) await stopNative(thread);
      const question=group ? groupIntro(input,thread,group) : intro(input,thread,shop,evidence,owner,materialOnly);
      const split=question.lastIndexOf("\n经营者的问题：\n");
      const text=hooks ? question.slice(0,split)+"\n本轮工作台请求编号："+hooks.runId+question.slice(split) : question;
      const promptHash=createHash("sha256").update(text).digest("hex");
      hooks?.event({type:"progress",kind:"stage",text:"资料已就绪，正在启动经营分析"});
      checkpoint(undefined,promptHash);
      const response = await hostRequest("/console/chat",{session_id:thread.upstream,datasource_id:datasource,text},undefined,undefined,toolHeaders);
      const native=chatResult.parse(await response.json()).chat.id;
      checkpoint(native,promptHash);
      markActive(thread,native,historyExchange(exchange));
    }
    }
    if (recalledNoteIds.length) linkWorkspaceRecall(owner,scope.shop,thread.id,thread.active,recalledNoteIds);
    if (fileIds.length) linkWorkspaceInputs(owner,scope.shop,thread.id,thread.active,fileIds);
    if (!group && !input.skip) {
      noteReceipt=captureRequestedNote(owner,scope.shop,thread.id,thread.active,input.message)
        .catch((error:unknown)=>{
          noteFailed=true;
          return error instanceof ShopError ? "经营笔记保存失败："+error.message : "经营笔记暂未保存，可从本轮消息重新保存。";
        });
    }
  } catch (error) {
    if(hooks && intent && !(error instanceof ShopError && [404,409,422].includes(error.status))) throw new DispatchUncertain();
    if(hooks && error instanceof NativeGone) thread.pending=null;
    for(const dispose of rollbackInputs) dispose();
    if (provisionalReview) removeReviewEvidence(reviewScope,provisionalReview);
    if (provisionalPhoto) removeFieldPhoto(photoScope,provisionalPhoto);
    if (hooks) throw error;
    if (!input.sessionId) {
      try {
        await deleteNativeHistory(thread.id,thread.upstream,thread.active);
        discardNewThread(thread,owner,scope.shop);
        if(draftBound && input.draftId) releaseWorkspaceDraft(owner,scope.shop,input.draftId,thread.id);
      } catch {
        // 若原生服务离线，保留可见的中断会话供经营者重试或删除。
        releaseThread(thread,null,undefined,"interrupted");
      }
      throw error;
    }
    releaseThread(thread,pending && !(pending.expiresAt && Date.parse(pending.expiresAt) <= Date.now()) &&
      thread.pending && !(error instanceof NativeGone) ? pending : null,undefined,
      thread.pending && (!pending || error instanceof NativeGone) ? "expired" : undefined);
    throw error;
  }

  const abort = new AbortController();
  streams.set(thread.id,abort);
  const deadline = AbortSignal.timeout(15 * 60000);
  const signal = AbortSignal.any([abort.signal,requestSignal,deadline]);
  const encoder = new TextEncoder();
  let consumerCanceled=false;
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      let terminal = false;
      let paused: PendingClarification | null = null;
      let recorded=false;
      function record(status:HistoryStatus, waiting:PendingClarification|null=null) {
        exchange.elapsedMs=Math.max(0,Date.now()-started);
        releaseThread(thread,waiting,historyExchange(exchange),status);
        recorded=true;
      }
      let nativeSequence:number|undefined, ordinal=0;
      const send = (event: ChatEvent,stableKey?:string) => {
        if (event.type==="progress") {
          if (event.clearDraft) exchange.answer="";
          if (event.text) {
            const entry:ProgressEntry={kind:event.kind??"stage",text:event.text,...(event.tool?{tool:event.tool}:{})};
            const previous=exchange.progress.at(-1), previousText=typeof previous==="string"?previous:previous?.text;
            if (entry.kind==="tool" || previousText!==entry.text) exchange.progress.push(entry);
          }
        } else if (event.type==="delta") {
          exchange.answer+=event.text;
        } else if (event.type==="done") {
          exchange.answer=event.text;
          exchange.turnId=event.turnId;
          exchange.archiveWarning=event.archiveWarning;
          record("done");
        } else if (event.type==="error") {
          exchange.answer=event.partialText??exchange.answer;
          exchange.error=hooks && event.code==="user_stopped"?"已停止本轮诊断。":event.text;
          record("interrupted");
        }
        if(hooks) hooks.event(event,stableKey??(nativeSequence===undefined?undefined:"native/"+nativeSequence+"/"+ordinal++));
        else if (!requestSignal.aborted && !abort.signal.aborted) controller.enqueue(encoder.encode("data: " + JSON.stringify(event) + "\n\n"));
      };
      try {
        send({type:"session",sessionId:thread.id,...(fileIds.length?{workspaceFileIds:fileIds}:{})},"session");
        for (const item of exchange.fieldEvidence??[]) send({type:"evidence",text:"已添加现场依据",evidence:item},"evidence/"+(exchange.fieldEvidence??[]).indexOf(item));
        if (noteOnly) {
          send({type:"progress",kind:"stage",text:"正在整理经营笔记"});
          const text=await noteReceipt;
          terminal=true;
          if (noteFailed || !text) send({type:"error",text:text || "没有可保存的经营笔记。"});
          else send({type:"done",text,turnId:thread.active});
          return;
        }
        let receivedMaps=0;
        let last:Extract<ChatEvent,{type:"done"}>|undefined;
        let upstreamFailure:Extract<ChatEvent,{type:"error"}>|undefined;
        const projection = new HostChatProjection(event => {
          if(event.type==="done") last={...event,turnId:thread.active};
          else if(event.type==="error") upstreamFailure=event;
          else send(event);
        });
        for await (const event of nativeEvents(thread,cursor,signal,hooks)) {
          nativeSequence=typeof event.sequence_number==="number"?event.sequence_number:undefined;
          ordinal=0;
          if (event.object==="message" && event.status==="completed" || event.object==="response" && event.status!=="in_progress") {
            for (const item of group ? [] : nativeMapResults(thread,receivedMaps)) {
              receivedMaps++;
              (exchange.fieldEvidence??=[]).push(item);
              send({type:"evidence",text:"已收到门店地图查询回执",evidence:item});
            }
          }
          const result = projection.accept(event);
          if (result === "done") {
            terminal=true;
            if (projection.needsReadback && !signal.aborted) {
              try {
                const recovered=await readbackNativeAnswer(thread,projection.partialText,signal);
                if (recovered) {
                  last={type:"done",text:recovered,turnId:thread.active};
                  upstreamFailure=undefined;
                }
              } catch (error) {
                if (signal.aborted) throw error;
              }
            }
            if (last && !upstreamFailure && hooks) {
              send({type:"answer",text:last.text,turnId:thread.active},"answer");
              if (!group) send({type:"progress",kind:"stage",text:"回答已生成，正在归档本轮文件"},"archiving");
            }
            const receipt=await noteReceipt;
            if (upstreamFailure) send({...upstreamFailure,text:[upstreamFailure.text,receipt].filter(Boolean).join("\n\n")});
            else if (last) {
              const warnings:string[]=[];
              if (!group) try {
                const archived=await captureWorkspaceTurn(owner,scope.shop,thread.id,thread.active,citedWorkspacePaths(last.text),signal);
                if (archived.missingCount) warnings.push("部分文件未能归档。可在「查看本次依据」查看缺失文件并重试。");
              } catch {
                warnings.push("本轮资料尚未归档。可在「查看本次依据」重试。");
              }
              send({...last,text:[last.text,receipt].filter(Boolean).join("\n\n"),...(warnings.length?{archiveWarning:warnings.join("\n\n")}:{})});
              if(!group && !receipt && !input.skip) void captureSuggestedNote(owner,scope.shop,thread.id,thread.active,input.message)
                .catch(()=>console.warn("[经营笔记] 后台笔记整理未完成"));
            }
            break;
          }
          if (result) {
            paused = result;
            const receipt=await noteReceipt;
            if(receipt) paused={...paused,title:paused.title+"\n\n"+receipt};
            exchange.answer=paused.title;
            exchange.clarification={id:paused.id,questions:paused.questions.map(q=>q.question),choices:paused.questions.map(q=>q.choices),descriptions:paused.questions.map(q=>q.description??""),
              multiSelect:paused.questions.map(q=>!!q.multiSelect),expiresAt:paused.expiresAt};
            record("waiting",paused);
            send({type:"clarification",questionId:paused.id,expiresAt:paused.expiresAt,text:paused.title,questions:paused.questions.map(q=>q.question),choices:paused.questions.map(q=>q.choices),descriptions:paused.questions.map(q=>q.description??""),multiSelect:paused.questions.map(q=>!!q.multiSelect)});
            break;
          }
        }
        if (!terminal && !paused) throw new Error("incomplete SSE");
      } catch (error) {
        const message = abort.signal.aborted || requestSignal.aborted ? "本轮诊断已中断，可以继续提问。" : deadline.aborted ? "本次分析超过等待时间，已停止。" :
          error instanceof Error && error.message.startsWith("本次分析需要") ? error.message :
          "经营分析连接中断，本次未取得完整结果。";
        const receipt=await noteReceipt;
        send({type:"error",text:[message,receipt].filter(Boolean).join("\n\n"),...(hooks && requestSignal.aborted?{code:"user_stopped"}:{})});
      } finally {
        if (streams.get(thread.id)===abort) streams.delete(thread.id);
        if (!terminal && !paused && (!hooks || deadline.aborted)) await stopNative(thread);
        if (!recorded) releaseThread(thread,null,historyExchange(exchange),"interrupted");
        if (!consumerCanceled) controller.close();
      }
    },
    cancel() { consumerCanceled=true;abort.abort(); },
  }),{headers:{"Content-Type":"text/event-stream; charset=utf-8","X-Accel-Buffering":"no"}});
}

/** 经营者在原生追问等待期间也可放弃本次诊断。 */
export async function abandonHostChat(raw: unknown, owner: string, shop: ShopConfig) {
  const request = z.object({sessionId:z.uuid(),period:z.enum(["week","lastWeek"]).optional(),asOf:z.string().optional()}).strict().safeParse(raw);
  if (!request.success) throw new ShopError(422,"请选择当前门店内的对话。");
  const {sessionId,period = "week",asOf} = request.data;
  const datasource = hostDatasource(shop);
  const thread = claimThread({owner,shop:shop.merchant.id,datasource,period,asOf:asOf ? validAsOf(asOf).toISOString() : undefined},sessionId);
  try {
    if (thread.active && !thread.active.startsWith("note-")) {
      const query = new URLSearchParams({session_id:thread.upstream,chat_id:thread.active});
      await hostRequest("/console/chat/stop?" + query,{},AbortSignal.timeout(8000));
    }
  } catch (error) {
    releaseThread(thread,thread.pending);
    throw error;
  }
  releaseThread(thread,null,undefined,thread.pending ? "interrupted" : undefined);
  return Response.json({stopped:true});
}
