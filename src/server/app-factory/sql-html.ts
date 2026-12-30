/**
 * 应用工厂的无脚本页面网关。浏览器试跑和用户实际页面只接收相同的 HTML 子集。
 * 生成页面、跳转和表单的路径以当前项目根为限。样式、CSRF 和页面外壳由平台持有。
 */
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { RequestError } from "../request.ts";
import type { SqlRuntime } from "./sql-runtime.ts";

const css = `
:root{color-scheme:light dark;font:14px/1.6 system-ui,'Noto Sans CJK SC',sans-serif;--bg:light-dark(#fff,#181e29);--ink:light-dark(#1d2840,#e2eafa);--line:light-dark(#e3e8f1,#354053);--wash:light-dark(#f6f8fc,#202a38);--accent:light-dark(#2854dc,#a3bbff)}
*{box-sizing:border-box;min-width:0;overflow-wrap:anywhere}
body{margin:0 auto;padding:clamp(12px,3vw,24px);color:var(--ink);background:var(--bg);max-width:1200px}
main,section,form,article,header,div,nav,table{max-width:100%}
h1,h2,h3,h4,h5,h6,p,ol,ul{margin:0 0 10px}h1{font-size:1.45rem}h2{font-size:1.24rem}h3,h4{font-size:1.12rem}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
label,legend,.form-label{display:block;font-weight:550;margin:2px 0 5px}
fieldset{border:0;padding:0}input,textarea,button,select,.btn{font:inherit;border:1px solid var(--line);border-radius:9px;padding:8px 11px;color:inherit;background:var(--bg);max-width:100%}
input:not([type=checkbox],[type=radio],[type=submit]),textarea,select{width:100%;margin-bottom:9px}
button,input[type=submit],.btn{display:inline-block;background:#315efb;color:white;border-color:transparent;font-weight:550;cursor:pointer;margin:3px 5px 5px 0;text-align:center}
.btn-link,.btn-secondary,.btn-outline-primary{background:var(--wash);color:var(--accent)}button:disabled{opacity:.6}
.btn-danger{background:#be3445}.btn:hover,button:hover{filter:brightness(.92);text-decoration:none}
form,.card,article,.alert,details{background:var(--bg);border:1px solid var(--line);border-radius:13px;margin:0 0 14px;padding:14px}
.card form,.card .card,form .card{border:0;margin:0;padding:0}
.alert,thead,.badge,summary{background:var(--wash)}.alert-danger,.text-danger{color:light-dark(#b02334,#ff9fa5)}.alert-success,.text-success{color:light-dark(#087754,#7bdfbe)}
summary{cursor:pointer}.badge{display:inline-block;padding:2px 7px;border-radius:9px}
.row,.btn-list,.nav,.pagination{display:flex;flex-wrap:wrap;gap:8px;align-items:center;list-style:none;padding:0}
.row>*{flex:1 1 200px}.row>.col-auto{flex:0 1 auto}.row>.col-12{flex-basis:100%}
table{display:block;overflow:auto;border-collapse:collapse;width:100%;margin:0 0 12px}
tr{border-bottom:1px solid var(--line)}td,th{text-align:left;padding:9px 11px;min-width:5.2em;max-width:22em}
th{font-weight:600}pre{white-space:pre-wrap}hr{border:0;border-top:1px solid var(--line)}
[hidden],.d-none,.visually-hidden{display:none!important}
@media(max-width:540px){input,textarea,select{font-size:16px}button,.btn{min-height:40px}form,.card{padding:11px}td,th{padding:8px}}
`;
const tags = new Set(("article main section header nav aside div span p h1 h2 h3 h4 h5 h6 hr br strong b i em u small pre code " +
  "ol ul li dl dt dd blockquote mark time a form fieldset legend label input textarea select option optgroup button " +
  "table caption thead tbody tfoot tr td th details summary progress").split(" "));
const attributes = new Set(("id class for name value placeholder checked selected required readonly disabled multiple hidden " +
  "min max step maxlength minlength pattern rows cols label aria-label aria-hidden title colspan rowspan open role").split(" "));
const types = new Set("text number search date time datetime-local month tel email url checkbox radio submit hidden button".split(" "));

/** 允许相对页面、同页查询或项目绝对路径，不接受协议、路径穿越、保留目录和外部资源。 */
export function sqlPath(target: string, current: string): string | null {
  if (target.length > 8192 || /[\u0000-\u001f\\]/.test(target)) return null;
  const path = target.split(/[?#]/, 1)[0];
  if (path && !/^(?:\.?\/)?(?:[a-zA-Z0-9_-]+(?:\.sql)?)?$/.test(path)) return null;
  const url = URL.parse(target, "http://sql.invalid" + current);
  if (!url || url.origin !== "http://sql.invalid") return null;
  const page = url.pathname === "/" ? "/index.sql" : url.pathname;
  return (page.endsWith(".sql") ? page : page + ".sql") + url.search + url.hash;
}

/** 对文本和带引号的属性使用同样的转义规则。 */
function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** SQLPage 表格默认把操作路径输出为纯文本。仅转换明确的操作列，普通备注和混合内容保持原样。 */
function tableLink(column: string, text: string, current: string, prefix: string): string | null {
  const match = /(?:^|\s)_col_(\S+)(?:\s|$)/.exec(column);
  if (!match || !/^\/[a-zA-Z][\w-]*\.sql(?:\?[^\s"'<>]*)?$/.test(text)) return null;
  const name = match[1];
  const action = /^(?:actions?|links?|url|view|details?|edit|manage|update|open)(?:_url|_link)?$/i.test(name);
  const label = /^(?:操作|链接|入口|详情|查看|编辑|修改|取消|处理|管理|更新|确认|打开)(?:详情|记录|预约)?$/.test(name)
    ? name : action ? "打开" : null;
  // 未起列别名时，SQLPage 将路径拼接表达式作为表头，要求路径与该表达式的常量前缀一致。
  const source = /^'(\/[a-zA-Z][\w-]*\.sql\?\w+=)'_*\|\|_*[\w.]+$/.exec(name);
  if (!label && !(source && text.startsWith(source[1]))) return null;
  const path = sqlPath(text, current);
  return path ? `<a href="${escape(prefix + path)}">${label ?? "打开"}</a>` : null;
}

/** 顶层 HTML 只保留业务组件，丢弃 SQLPage 自带的外部资源、脚本、底栏、样式和内联事件。 */
export function sqlDocument(body: string, current: string, prefix: string, token: string): string {
  const document = parse(body);
  /** 只重建白名单元素，非 HTML 命名空间和过深的子树全部舍弃。 */
  function render(node: DefaultTreeAdapterMap["childNode"], depth: number): string {
    if ("value" in node) return escape(node.value);
    if (!("tagName" in node) || depth > 80 || node.namespaceURI !== "http://www.w3.org/1999/xhtml") return "";
    const tag = node.tagName;
    const pass = tag === "html" || tag === "body";
    if (!pass && !tags.has(tag)) return "";
    let attrs = "", field = "";
    const raw = new Map(node.attrs.map(/** 从解析后唯一的属性名取值。 */ a => [a.name, a.value]));
    if (!pass) {
      const only = node.childNodes.length === 1 ? node.childNodes[0] : undefined;
      if ((tag === "td" || tag === "th") && only && "value" in only) {
        const text = only.value.trim();
        const column = raw.get("class") ?? "";
        if (tag === "th" && /^'\/[a-zA-Z][\w-]*\.sql\?\w+='\s*\|\|\s*[\w.]+$/.test(text)) return "<th>操作</th>";
        if (tag === "td" && column === "text-center" && text === "No data") return "<td>暂无数据</td>";
        if (tag === "td") {
          const link = tableLink(column, text, current, prefix);
          if (link) return `<td>${link}</td>`;
        }
      }
      if (raw.get("name") === "_factory" || raw.get("name") === "_factory_version") return "";
      for (const [key, val] of raw) {
        if (attributes.has(key) || (key === "type" && types.has(val))) attrs += ` ${key}="${escape(val)}"`;
      }
      if (tag === "form" || (tag === "a" && raw.has("href"))) {
        const attr = tag === "form" ? "action" : "href";
        const path = sqlPath(raw.get(attr) ?? "", current);
        if (path) attrs += ` ${attr}="${escape(prefix + path)}"`;
        else if (tag === "form") throw new RequestError(422, "表单地址超出当前应用。");
        if (tag === "form") {
          const post = raw.get("method")?.toLowerCase() === "post";
          attrs += post ? ' method="post" enctype="application/x-www-form-urlencoded"' : ' method="get"';
          if (post && token) field = `<input type="hidden" name="_factory" value="${escape(token)}">`;
        }
      }
      if (tag === "input" || tag === "br" || tag === "hr") return `<${tag}${attrs}>`;
    }
    const children = node.childNodes.map(/** 递归保留文本和安全组件。 */ child => render(child, depth + 1)).join("");
    return pass ? children : `<${tag}${attrs}>${field}${children}</${tag}>`;
  }
  const content = document.childNodes.map(/** 排除声明及注释。 */ node => render(node, 0)).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body>${content}</body></html>`;
}

/** 浏览器与模型试跑共同使用的页面请求，不转发身份凭据或上游响应头。 */
export async function sqlPage(runtime: SqlRuntime, ref: string, req: {path: string; method: "GET" | "POST"; body?: string},
  prefix: string, token: string, signal?: AbortSignal): Promise<{status: number; type: string; location?: string; body: string}> {
  const result = await runtime.request(ref, req, signal);
  const type = "text/html; charset=utf-8";
  if (result.status >= 300 && result.status < 400) {
    const path = result.location && sqlPath(result.location, req.path);
    if (!path) throw new RequestError(422, "应用返回了不支持的跳转地址。");
    return { status: 303, type, body: "", location: prefix + path };
  }
  if (!/^text\/html\b/i.test(result.type)) throw new RequestError(422, "请使用应用内的页面和表单。");
  return { status: result.status, type, body: sqlDocument(result.body, req.path, prefix, token) };
}
