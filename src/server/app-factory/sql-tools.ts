/**
 * 编程 Agent 的单次工作区。文件保留在本任务内，只有通过浏览器检查的版本才交给目录。
 * 试跑总从空库起步，模型看不到经营者在草稿内填写的记录或任何营业数据。
 */
import { z } from "zod";
import { localPath, operation } from "../../../scripts/app-factory/check.ts";
import { RequestError } from "../request.ts";
import type { AppServerTurn, ToolReply } from "../b1/app-server-protocol.ts";
import { trial, type TrialReport } from "./sql-tools-browser.ts";
import type { SqlRuntime, SqlVersion } from "./sql-runtime.ts";

/** 工厂目录持久化的交付清单。摘要和检查事实均来自运行端。 */
export type CheckedDraft = SqlVersion & { title: string; summary: string; checks: string[] };
/** 单轮的归属、进度和中断回调由目录任务提供，运行服务按版本分隔文件和数据。 */
export interface TrialContext {
  runtime: SqlRuntime;
  current?: string;
  /** 上次未通过检查的源码不具备发布或读库能力。 */
  attempt?: Record<string, string>;
  /** 仅当失败时以本轮授权暂存源文件，绝不传入数据库、试验记录或浏览器回执。 */
  saveAttempt?(files: Record<string, string>): Promise<void>;
  signal: AbortSignal;
  authorize(): void;
  progress(text: string): void;
}

const filePath = z.string().regex(/^(?:[A-Za-z][A-Za-z0-9_-]{0,63}|sqlpage\/migrations\/\d{1,16}_[A-Za-z0-9_-]+)\.sql$/);
const read = z.strictObject({ path: filePath.optional(), offset: z.int().min(0).optional() });
const write = z.strictObject({
  files: z.array(z.strictObject({ path: filePath, sql: z.string().trim().min(1).max(18000) })).min(1).max(16),
  remove: z.array(filePath).max(12).optional().describe("仅删除当前回合误建的源码文件"),
  run: z.boolean().optional().describe("默认为 true，写完马上建立空库并打开首页。分批写入未完成时先设 false"),
});
const inspect = z.strictObject({ table: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/).optional() });
const finish = z.strictObject({ title: z.string().trim().min(1).max(20), summary: z.string().trim().min(1).max(300) });
const clarify = z.strictObject({ question: z.string().trim().min(1).max(160) });

/** 原生临时线程只注册下方的结构化工具。 */
function tool(name: string, description: string, schema: z.ZodObject): AppServerTurn["tools"][number] {
  return { name, description, inputSchema: z.toJSONSchema(schema, { target: "draft-7", reused: "inline", io: "input" }) };
}

const tools = [
  tool("read_project", "不传 path 读取全部小项目文件或列出大型项目目录；指定 path 读取完整源码，每次最多 6500 字，可按 offset 继续。", read),
  tool("write_project", "只提交本次有变更文件的完整内容，其他文件保留。会重置试跑库。已有草稿的历史迁移禁止修改。", write),
  tool("browser", "对试跑库执行一次真实 Chromium 操作。path 如 /index.sql。传 form 序号时填入 fields 并提交，返回页面可见内容、表单编号、链接。每次新开窗口，POST 后自动读回虚构数据。", operation),
  tool("read_sample", "读取本轮试跑库的表结构。传 table 可读回该表的虚构记录以核实写入。", inspect),
  tool("finish_project", "完成浏览器及数据读回验证后提交草稿名称和中文简述，说明可试用功能、默认规则及重要限制。不得宣称已发布。", finish),
  tool("clarify", "仅在关键资料不可读、核心需求互斥或涉及丢失数据时，简短请求用户说明。", clarify),
];

/** 截断模型可见的回执，预留协议封装空间。 */
function reply(value: unknown, success = true): ToolReply {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return { success, text: text.length <= 9000 ? text : text.slice(0, 9000) + "…（仅显示前 9000 字）" };
}

/** 除了 HTTP 状态，还必须识别 SQLPage 在流式输出中插入的错误详情。 */
function checkPage(report: TrialReport): void {
  if (report.failure || !report.text || /(?:Error in query number|error occurred while generating this page|SQLPage encountered an error|error returned from database|error while executing|error in SQL statement|SQLPage error|no such (?:table|column|function):)/i.test(report.text)) {
    throw new Error((report.failure ?? "页面未正常显示。") + " " + JSON.stringify(report).slice(0, 2500));
  }
}

/** 绑定一次开发任务。试验副本与候选稿分离，取消或异常退出后释放本轮暂存目录。 */
export async function sqlTools(ctx: TrialContext) {
  const { runtime, current, signal } = ctx;
  ctx.authorize();
  const original = current ? await runtime.read(current, signal) : {};
  const files = { ...original };
  if (ctx.attempt) {
    const prior = z.record(filePath, z.string().trim().min(1).max(18000)).safeParse(ctx.attempt);
    if (!prior.success) throw new RequestError(422, "暂存项目格式无效，请重新发起生成。");
    for (const [path, sql] of Object.entries(prior.data)) {
      if (!path.startsWith("sqlpage/") || !original[path]) files[path] = sql;
    }
    if (Object.keys(files).length > 128 || Buffer.byteLength(JSON.stringify(files)) > 512 * 1024) {
      throw new RequestError(413, "暂存项目超出大小限制，请重新发起生成。");
    }
  }
  let scratch: SqlVersion | undefined;
  let metadata: z.infer<typeof finish> | undefined, question: string | undefined;
  let posted = false, verified = false, mobile = false, desktop = false, failures = 0;
  let lastIssue = "", postProblem = "";
  let homeInteractive: boolean | undefined;
  const submittedPages = new Set<string>(), formTargets = new Set<string>(), linked = new Set<string>();
  const visited = new Set<string>();
  let pending: Promise<ToolReply> | undefined;

  /** 收回每个被后续改写淘汰的临时版本，不触碰旧草稿和正式目录。 */
  async function release(): Promise<void> {
    if (!scratch) return;
    const ref = scratch.ref;
    scratch = undefined;
    try { await runtime.drop(ref, AbortSignal.timeout(5000)); }
    catch { console.warn("[应用工厂] 临时试验库待下一次清理"); }
  }

  /** 新版代码需重建空试跑库、重新验证。试跑失败时工作区仍可继续修补。 */
  async function start(): Promise<SqlVersion> {
    if (scratch) return scratch;
    if (!files["index.sql"]) throw new Error("缺少 index.sql。");
    ctx.progress("正在创建试用数据库");
    const result = await runtime.build({ files }, signal);
    scratch = result;
    return result;
  }

  /** 每次从原生表单进行操作，使用实际响应与浏览器读回建立检查记录。 */
  async function visit(input: z.infer<typeof operation>): Promise<TrialReport> {
    const version = await start();
    ctx.progress(input.form ? "正在填写表单并检查保存结果" : input.mobile ? "正在检查手机布局" : "正在检查试用页面");
    const page = await trial(runtime, version.ref, input, signal, ctx.authorize);
    if (page.posted && page.failure) postProblem = page.failure;
    checkPage(page);
    if (page.posted && page.action) {
      posted = true;
      submittedPages.add(page.action);
    }
    if (!input.form) visited.add(input.path);
    for (const descriptor of page.forms) {
      const target = /^\d+\s+post\s+(\/[\w-]+\.sql)\b/i.exec(descriptor)?.[1];
      if (target) formTargets.add(target);
    }
    if (page.path.split("?")[0] === "/index.sql") {
      for (const link of page.links) {
        const path = link.split(/\s+/).at(-1)?.split("#")[0];
        if (path && localPath.safeParse(path).success && path !== "/index.sql") linked.add(path);
      }
    }
    if (!input.form && ["/index.sql", "/"].includes(input.path)) {
      // 首次进入空库就要有入口，避免通过手输深层路径造出记录后才出现操作按钮。
      homeInteractive ??= page.forms.length > 0 || page.links.length > 0;
      if (input.mobile) {
        if (page.overflow) throw new Error("手机首页出现横向溢出，请精简布局。");
        mobile = true;
      } else desktop = true;
    }
    return page;
  }

  /** 每次写文件都吊销先前的检查结果，拒绝覆盖旧迁移。 */
  async function save(params: z.infer<typeof write>): Promise<ToolReply> {
    const replacements: Record<string, string> = {};
    for (const { path, sql } of params.files) {
      if (path.startsWith("sqlpage/") && original[path] && original[path].trim() !== sql) {
        throw new Error("既有迁移已冻结，请保留旧文件并追加更高序号的迁移。");
      }
      replacements[path] = sql;
    }
    const next = { ...files, ...replacements };
    for (const path of params.remove ?? []) {
      if (original[path]) throw new Error("只能移除本轮新建的文件。");
      delete next[path];
    }
    for (const path of Object.keys(next)) {
      if (/^(?:seed|fixtures?|samples?)\.sql$/i.test(path)) {
        throw new Error("禁止初始化样例页面，请用 remove 移除 " + path + "。固定选项直接放在表单和列表中，禁止依赖预置业务记录。");
      }
    }
    if (Object.keys(next).length > 128 || Buffer.byteLength(JSON.stringify(next)) > 512 * 1024) {
      throw new Error("项目内容过多，请减少文件和 SQL 长度。");
    }
    await release();
    for (const path of params.remove ?? []) delete files[path];
    Object.assign(files, next);
    posted = verified = mobile = desktop = false;
    homeInteractive = undefined;
    postProblem = "";
    submittedPages.clear(); formTargets.clear(); linked.clear(); visited.clear();
    if (params.run === false) return reply({ files: Object.keys(files), note: "已保存到工作区。项目写好后请打开 /index.sql。" });
    return reply(await visit({ path: "/index.sql" }));
  }

  /** 检查是否有可操作的首页，以及最新版本的写入是否经过浏览器和数据读回。 */
  async function complete(input: z.infer<typeof finish>): Promise<ToolReply> {
    if (JSON.stringify(files) === JSON.stringify(original)) throw new Error("项目尚未发生变化，请先写入所需代码。");
    if (postProblem) throw new Error("上一次提交发现错误，请修改源码并重新试跑。" + postProblem);
    if (!desktop) await visit({ path: "/index.sql" });
    if (!mobile) await visit({ path: "/index.sql", mobile: true });
    // 每个首页链接验证实际目标，避免空页、未生成的页面或 POST 动作误用 GET。
    for (const path of [...linked].slice(0, 12)) {
      if (visited.has(path)) continue;
      const page = path.split("?")[0].slice(1);
      if (page && !files[page]) throw new Error("首页链接 " + path + " 没有对应页面，请补齐或移除。");
      try { await visit({ path }); }
      catch (error) {
        if (error instanceof RequestError && error.status >= 500) throw error;
        throw new Error("首页链接 " + path + " 无法正常打开。写入页必须由表单 POST。 " + (error instanceof Error ? error.message : ""));
      }
    }
    const untested: string[] = [];
    for (const target of formTargets) {
      const sql = files[target.slice(1)];
      if (!sql) throw new Error("表单缺少目标页 " + target + "。");
      if (!submittedPages.has(target) && /\b(?:insert|replace)\s+(?:or\s+\w+\s+)?into\b/i.test(sql)) untested.push(target);
    }
    if (untested.length) throw new Error("请用 browser 提交下列核心表单对应的写入操作：" + untested.join("、"));
    const writes = Object.entries(files).some(
      /** 有提交页面时，至少需实际写入试验记录并读回，不能只查看空页面。 */
      ([path, sql]): boolean => !path.startsWith("sqlpage/") && /\b(?:insert\s+(?:or\s+\w+\s+)?into|update\s+\w+\s+set|delete\s+from)\b/i.test(sql),
    );
    if ((writes || posted) && !homeInteractive) {
      throw new Error("空库首页没有表单或链接。请在首页放置入口，并从首页核对。按钮组件需要两条语句：" +
        "SELECT 'button' AS component; SELECT '登记' AS title, '/new.sql' AS link; 目标请改成已有表单页。");
    }
    if ((writes || posted) && (!posted || !verified)) {
      throw new Error(posted ? "请调用 read_sample 指定表名，核实已写入至少一条有效试用记录。" : "请用 browser 提交表单，成功后用 read_sample 核对实际记录。");
    }
    metadata = input;
    return reply("试用版已通过检查，请简短结束本轮。");
  }

  /** 只在该临时线程内分派动作，运行失败的反馈供同一 Agent 继续调整。 */
  async function execute(name: string, args: unknown): Promise<ToolReply> {
    signal.throwIfAborted();
    ctx.authorize();
    if (metadata || question) return reply("本轮已提交，请结束。", false);
    try {
      if (name === "read_project") {
        const { path, offset = 0 } = read.parse(args);
        if (!path) return reply(JSON.stringify(files).length <= 8000 ? files : Object.keys(files));
        const file = files[path];
        return file ? reply({ path, length: file.length, sql: file.slice(offset, offset + 6500) }) : reply("没有该文件。", false);
      }
      if (name === "write_project") return await save(write.parse(args));
      if (name === "browser") {
        const page = await visit(operation.parse(args));
        if (!page.posted || !scratch) return reply(page);
        const data: Record<string, unknown[]> = {};
        const tables = await runtime.inspect(scratch.ref, undefined, signal);
        ctx.progress("正在读回试用数据");
        for (const { name } of tables.slice(0, 6)) {
          if (typeof name !== "string") continue;
          const rows = await runtime.inspect(scratch.ref, name, signal);
          if (rows.length) verified = true;
          data[name] = rows.slice(0, 3);
        }
        return reply({ ...page, records: data });
      }
      if (name === "read_sample") {
        const { table } = inspect.parse(args);
        const version = await start();
        ctx.progress("正在读回试用数据");
        const rows = await runtime.inspect(version.ref, table, signal);
        if (posted && table && rows.length) verified = true;
        return reply(rows);
      }
      if (name === "finish_project") return await complete(finish.parse(args));
      if (name === "clarify") {
        question = clarify.parse(args).question;
        return reply("已记录需要经营者确认的问题，请结束。");
      }
      return reply("未授权的工具。", false);
    } catch (error) {
      signal.throwIfAborted();
      ctx.authorize();
      if (error instanceof RequestError && error.status !== 422) throw error;
      failures++;
      lastIssue = error instanceof z.ZodError ? "参数无效，请检查 " + error.issues[0].path.join(".") + " 的格式和长度。"
        : error instanceof Error ? error.message : "试跑失败，请检查代码。";
      ctx.progress("正在根据检查结果调整应用");
      return reply(lastIssue, false);
    }
  }

  return {
    tools,
    /** 原生协议串行投递工具。保存未决操作引用供取消后等待并清理。 */
    call(_callId: string, name: string, args: unknown): Promise<ToolReply> {
      pending = execute(name, args);
      return pending;
    },
    /** 不把副本用户数据交给编程 Agent，待原生回合结束后再在最新草稿副本执行已测迁移。 */
    async result(): Promise<CheckedDraft> {
      signal.throwIfAborted();
      ctx.authorize();
      if (!metadata || !scratch) {
        throw new RequestError(422, question ?? (lastIssue ? "应用未通过试用检查，请补充需求后继续修改。" : "这次没有生成可试用的应用，请补充需求后重试。"));
      }
      const checks = ["试用库迁移完成", "桌面和手机首页均可打开"];
      if (linked.size) checks.push("已检查 " + Math.min(12, linked.size) + " 个首页链接");
      if (posted) checks.push("已通过浏览器提交表单并读回试用记录");
      ctx.progress(current ? "正在保留原有试用记录并应用修改" : "正在创建独立的试用版本");
      const candidate = await runtime.build({ base: current, files }, signal);
      if (candidate.digest !== scratch.digest) throw new RequestError(409, "代码校验未通过，请重试。");
      if (current) checks.push("已在原试用库副本上执行升级");
      return { ...metadata, ...candidate, checks };
    },
    /** 仅保存未交付的源文件，重新开始时必须从零检查。 */
    async saveAttempt(): Promise<void> {
      if (!ctx.saveAttempt || JSON.stringify(original) === JSON.stringify(files)) return;
      ctx.authorize();
      await ctx.saveAttempt({ ...files });
    },
    /** 输出不含文件和业务记录的试跑统计，统一回收当前临时库。 */
    async dispose(): Promise<void> {
      if (pending) await pending.catch(
        /** 失败由外层回合处理，清理阶段不覆盖原始错误。 */
        (): void => {},
      );
      await release();
      console.info("[应用工厂] 试跑结束", { failures, postedPages: submittedPages.size, desktop, mobile, verified });
    },
  };
}
