/** 创作母版请求与旧浏览器数据的一次性导入；成功确认前始终保留原值。 */
import { A2_FILMING_STYLES, type CreativeTemplate } from "@/domain/a2/creative-templates";
import { contentUrl, type ContentScope } from "@/domain/a2/content-scope";

export function legacyCreativeTemplateKey(shopId: string): string {
  return "nfc-a2:creative-templates:" + shopId;
}

/** 校验可导入的旧结构，不把损坏数据作为空列表覆盖到服务端。 */
function legacyTemplates(value: string): CreativeTemplate[] | null {
  try {
    const rows: unknown = JSON.parse(value);
    if (!Array.isArray(rows) || rows.length > 40) return null;
    const valid = rows.every((item: unknown) => {
      if (!item || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return typeof row.id === "string" && !!row.id && row.id.length <= 100 &&
        typeof row.name === "string" && !!row.name.trim() && row.name.trim().length <= 50 &&
        typeof row.style === "string" && (A2_FILMING_STYLES as readonly string[]).includes(row.style) &&
        typeof row.brief === "string" && row.brief.length <= 750 && typeof row.shopName === "boolean";
    });
    return valid ? (rows as CreativeTemplate[]).map(({ id, name, style, brief, shopName }) => ({ id, name, style, brief, shopName })) : null;
  } catch { return null; }
}

/** 只允许在当前创作入口的账号或顾客会话中查看和修改母版。 */
async function request(shopId: string, scope: ContentScope, change?: object, signal?: AbortSignal): Promise<CreativeTemplate[]> {
  const response = await fetch(contentUrl("/api/a2/creative-templates?shopId=" + encodeURIComponent(shopId), scope), {
    cache: "no-store", credentials: "same-origin", signal,
    ...(change ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : {}),
  });
  const value = await response.json().catch(() => null) as { templates?: CreativeTemplate[]; error?: string } | null;
  if (!response.ok || !Array.isArray(value?.templates)) throw new Error(value?.error || "创作母版暂未读取成功，请重试。");
  return value.templates;
}

/** 旧浏览器内容只归入当前匿名会话，经营者不自动接收顾客在此设备留下的母版。 */
export async function loadCreativeTemplates(shopId: string, signal?: AbortSignal, scope: ContentScope = "customer"): Promise<CreativeTemplate[]> {
  let templates = await request(shopId, scope, undefined, signal);
  if (scope === "merchant") return templates;
  const key = legacyCreativeTemplateKey(shopId);
  let legacy: string | null = null;
  try { legacy = localStorage.getItem(key); } catch { return templates; }
  if (legacy === null) return templates;
  const imported = legacyTemplates(legacy);
  if (imported === null) throw new Error("旧浏览器母版格式不完整，原内容已保留，可继续创作。");
  if (imported.length) templates = await request(shopId, scope, { action: "import", templates: imported }, signal);
  if (!imported.every(item => templates.some(template => template.id === item.id))) throw new Error("部分旧母版尚未保存成功，原内容已保留，请重试。");
  try {
    if (localStorage.getItem(key) === legacy) localStorage.removeItem(key);
  } catch { /* 服务端已经保存，保留旧值只会触发一次幂等重试。 */ }
  return templates;
}

/** 保存当前门店的拍摄设置。 */
export function saveCreativeTemplate(shopId: string, template: CreativeTemplate, scope: ContentScope): Promise<CreativeTemplate[]> {
  return request(shopId, scope, { action: "save", template });
}

/** 删除当前范围且属于本店的母版。 */
export function deleteCreativeTemplate(shopId: string, id: string, scope: ContentScope): Promise<CreativeTemplate[]> {
  return request(shopId, scope, { action: "delete", id });
}
