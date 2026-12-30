/**
 * 工厂浏览器私有协议。只传单页净化后的代码和虚构试用字段，浏览器不能自行选择应用、
 * 访问运行套接字或获得工作台会话；表单请求仍须在调用方复核。
 */
import { z } from "zod";

/** 只接受站内 SQL 页面地址，不允许跨域、任意脚本或文件路径。 */
export const localPath = z.string().max(2048).regex(/^\/(?:[a-zA-Z0-9_-]+\.sql)?(?:\?[^#\\\s]*)?$/);
/** 以顺序和名称定位原生表单，不接收页面脚本或选择器。 */
export const operation = z.strictObject({
  path: localPath,
  form: z.int().min(1).max(100).optional().describe("从 1 开始的表单序号，填了就会提交该表单"),
  fields: z.array(z.strictObject({ name: z.string().min(1).max(60), value: z.string().max(500) })).max(40).optional(),
  mobile: z.boolean().optional(),
});
/** 一次请求最多打开一页，不允许 JS、远程资源或文件选择器。 */
export const pageInput = operation.extend({ html: z.string().max(1024 * 1024) });
/** 将页面可见状态和可能发生的同应用提交带回工具进程。 */
export const pageOutput = z.strictObject({
  text: z.string().max(1600),
  forms: z.array(z.string().max(900)).max(10),
  links: z.array(z.string().max(200)).max(12),
  overflow: z.boolean(),
  failure: z.string().max(400).optional(),
  submission: z.strictObject({ path: localPath, method: z.enum(["GET", "POST"]), body: z.string().max(32768).optional() }).optional(),
});
/** 已绑定项目和来源的浏览器工作负载及结果类型。 */
export type BrowserInput = z.infer<typeof pageInput>;
/** 可安全返回草稿 Agent 的短文本和待提交表单。 */
export type BrowserOutput = z.infer<typeof pageOutput>;
