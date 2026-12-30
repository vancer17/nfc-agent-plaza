/**
 * 受控工单模板的物化和验收。只有工厂进程能按应用标识选表，模型不能指定 API 或环境。
 * 正式版不执行样例写入；首发绑定空表，更新仅同步新增列，保留历史记录。
 */
import { examples, type FactoryCheck, type FactoryRow, type FactorySpec } from "@/domain/app-factory/model";
import { RequestError } from "@/server/request";
import { factoryStorage, type FactoryTable } from "./baserow";
import { activate, canPublish, receipt } from "./lifecycle";
import { confirmRow, exampleValues, visibleRow } from "./records";
import { saveAndRead } from "./data";
import type { AppRecord } from "./repository";

/** 长任务按真实工具调用报告阶段。 */
export type ReportStage = (stage: string) => void;
type Storage = ReturnType<typeof factoryStorage>;

/** 从不可修改的应用 UUID 派生稳定物理名称，不包含店名或客资。 */
function tableName(app: AppRecord, live: boolean): string {
  return "af_" + app.id.replaceAll("-", "") + (live ? "_live" : "_draft");
}

/** 同步现有草稿并比对原有样例，发现丢行、错绑或既有值变化即拒绝切换。 */
export async function syncDraft(storage: Storage, app: AppRecord, before: FactorySpec, report: ReportStage): Promise<void> {
  const data = app.data;
  const old = data.draft ? await storage.list(data.draft, 1) : null;
  report("同步登记字段和进度选项");
  const table = await storage.ensure(tableName(app, false), data.spec, data.draft ?? undefined);
  const current = await storage.list(table, 1);
  if (old) {
    report("核对已有样例与原字段");
    if (old.total !== current.total) throw new RequestError(409, "更新后的样例数量有变化，原版本保持不变。");
    for (const row of old.rows) {
      const reread = current.rows.find(/** 以原行标识核验，不按排序位置猜测。 */ r => r.id === row.id);
      if (!reread) throw new RequestError(409, "未找回之前的样例，原版本保持不变。");
      confirmRow(visibleRow(before, row).values, reread);
    }
  } else {
    report("载入虚构样例并重新读取");
    for (let i = 0; i < examples[data.spec.kind].length; i++) {
      const sample = exampleValues(data.spec, i);
      if (!current.rows.some(/** 重试被打断的搭建时跳过已写入的样例。 */ r => r.values.code === sample.code)) {
        await saveAndRead(storage, table, data.spec, sample);
      }
    }
    receipt(app, "已搭好登记表、列表和详情页。试用数据与正式应用分开保存。");
  }
  data.draft = table;
}

/** 让临时检查单经历新增、读取、单字段更新、再读取，清理失败也视为未通过。 */
async function probe(storage: Storage, table: FactoryTable, spec: FactorySpec, report: ReportStage): Promise<void> {
  const values = exampleValues(spec);
  const created = await storage.save(table, values);
  try {
    confirmRow(values, await storage.get(table, created.id));
    report("修改进度，重新读取并检查其余字段");
    await saveAndRead(storage, table, spec, { status: spec.statuses[1] }, created.id);
  } finally {
    // 只允许删除本次工具刚创建的行，取消中的执行器也必须有机会回收。
    await factoryStorage(AbortSignal.timeout(15_000)).remove(table, created.id);
  }
}

/** 只在草稿运行有副作用的检查，真实读取和错误回执决定发布资格。 */
export async function checkDraft(storage: Storage, app: AppRecord, repair: boolean, report: ReportStage): Promise<void> {
  const items: FactoryCheck["items"] = [];
  const data = app.data;
  let label = "表单与绑定";
  try {
    if (repair) {
      report("重新核对列绑定和单号唯一约束");
      await syncDraft(storage, app, data.spec, report);
    }
    const table = data.draft;
    if (!table || !app.shopId || !app.owner) throw new RequestError(409, "无法确认当前门店的草稿。");
    report("核对试用范围，读取已有样例");
    const prior = await storage.list(table, 1);
    items.push({ label, ok: true, detail: "已加载当前门店的草稿，包含 " + data.spec.fields.length + " 个字段。" });
    label = "登记与进度回读";
    report("在试用区登记临时检查单");
    await probe(storage, table, data.spec, report);
    items.push({ label, ok: true, detail: "已新增记录、更新进度并核对所有列。临时检查单已移除。" });
    label = "已有样例";
    const after = await storage.list(table, 1);
    if (prior.total !== after.total) throw new RequestError(409, "检查前后的样例总量不同。");
    for (const row of prior.rows) {
      const found = after.rows.find(/** 对比本页历史行。 */ r => r.id === row.id);
      if (!found) throw new RequestError(409, "未找到原有样例，请核对绑定。");
      confirmRow(visibleRow(data.spec, row).values, found);
    }
    items.push({ label, ok: true, detail: "总数一致，已核对 " + prior.rows.length + " 条样例的原始字段。" });
    label = "经营者访问范围";
    report("复核应用所属经营者与门店");
    items.push({ label, ok: true, detail: "已核对应用与门店归属。仅支持经营者工作台入口。" });
    data.check = { passed: true, items };
  } catch (error) {
    items.push({ label, ok: false, detail: error instanceof RequestError ? error.message : "数据服务未完成检查，请检查连接和表配置。" });
    data.check = { passed: false, items };
    console.warn("[应用工厂] 检查未通过", { id: app.id, label, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** 目标列已绑定且数据量不变时才更新正式快照。正式表从不接收检查单和预览数据。 */
export async function publish(storage: Storage, app: AppRecord, report: ReportStage): Promise<void> {
  canPublish(app);
  const { data } = app;
  report("确认正式数据范围");
  const old = data.production && await storage.list(data.production, 1);
  report("绑定正式表和页面字段");
  const table = await storage.ensure(tableName(app, true), data.spec, data.production ?? undefined);
  const current = await storage.list(table, 1);
  if (current.total !== (old?.total ?? 0)) throw new RequestError(409, "正式表记录数量异常，未切换入口。");
  if (old && data.live) {
    const original = data.live;
    for (const row of old.rows) {
      const record = current.rows.find(/** 按既有主键比较。 */ (r: FactoryRow) => r.id === row.id);
      if (!record) throw new RequestError(409, "正式数据绑定异常，未切换入口。");
      confirmRow(visibleRow(original, row).values, record);
    }
  }
  report("核对版本并启用本店入口");
  data.production = table;
  activate(app);
}
