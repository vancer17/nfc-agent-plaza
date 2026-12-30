/** 工厂版本和授权边界。发布、回退与停用只能来自经营者的明确操作，不能从模型回复触发。 */
import { assertCompatible, type FactoryApp, type FactoryOperation, type FactorySpec } from "@/domain/app-factory/model";
import { RequestError } from "@/server/request";
import { changeApp, expose, newTask, type AppRecord, type Scope } from "./repository";

/** 写入已确认的变更说明。限长历史仅用于展示，当前配置始终来自完整的版本快照。 */
export function receipt(app: AppRecord, detail: string, prompt?: string): void {
  const history = app.data.history;
  if (prompt) history.push({ role: "user", text: prompt });
  history.push({ role: "assistant", text: detail });
  app.data.history = history.slice(-30);
}

/** 所有异步发布入口均在受理和切换时执行此约束。 */
export function canPublish(app: AppRecord): void {
  const { spec, live, check, draft, active } = app.data;
  if (spec.kind !== "laundry") throw new RequestError(403, "当前仅洗护工单可在本店启用。");
  if (!draft || !check?.passed || !check.items.length || check.items.some(/** 任意一项失败均不能启用。 */ item => !item.ok)) {
    throw new RequestError(409, "请先完成当前草稿的发布检查。");
  }
  if (live) assertCompatible(live, spec);
  if (active && !expose(app).changed) throw new RequestError(409, "当前版本已经启用。");
}

/** 应用只追加的修改。先验证与既有版本兼容，再由执行进程同步草稿表。 */
export function revise(app: AppRecord, next: FactorySpec, prompt: string): void {
  const { data } = app;
  assertCompatible(data.spec, next);
  if (JSON.stringify(data.spec) === JSON.stringify(next)) throw new RequestError(400, "当前应用已包含这些设置，请尝试其他改动。");
  const added: string[] = [];
  for (const field of next.fields) {
    if (!data.spec.fields.some(/** 对照稳定列键。 */ old => old.key === field.key)) {
      added.push(field.label + (field.internal ? "（仅店内）" : ""));
    }
  }
  data.undo = data.spec;
  data.spec = next;
  data.check = null;
  receipt(app, added.length ? "已增加" + added.join("、") + "，原有单据可留空。" : "已更新草稿的显示设置。", prompt);
}

/** 首次发布和兼容更新共用稳定入口。重启相同的停用版本不会递增版本号。 */
export function activate(app: AppRecord): void {
  canPublish(app);
  const data = app.data;
  if (!data.production) throw new RequestError(409, "正式数据表尚未就绪。");
  if (expose(app).changed) {
    data.previous = data.live;
    data.live = data.spec;
    data.version++;
  }
  data.active = true;
  data.liveSince = app.revision + 1;
  data.undo = null;
  receipt(app, "已启用 v" + data.version + "，只有本店经营者可以使用。");
}

/** 受理用户操作，失败任务仅在显式重试时恢复，不重复执行过期或已取消的发布。 */
export function runAction(scope: Scope, id: string, revision: number, action: FactoryOperation, prompt = ""): FactoryApp {
  return changeApp(scope, id, revision, /** 每个请求只切换一次状态。 */ (app): void => {
    const data = app.data, task = data.task;
    if (action === "stop") {
      if (!task) throw new RequestError(409, "当前任务已结束。");
      if (task.action === "create") task.error = "已停止搭建，可重新尝试。";
      else data.task = null;
      return;
    }
    if (task && !task.error) throw new RequestError(409, "请先完成或停止当前任务。");
    if (action === "retry") {
      if (!task?.error) throw new RequestError(409, "当前没有失败任务。");
      if (task.action === "publish") canPublish(app);
      data.task = newTask(task.action, task.prompt);
      return;
    }
    if (!data.draft) throw new RequestError(409, "请先重试搭建应用。");
    data.task = null;
    switch (action) {
      case "undo":
        if (!data.undo) throw new RequestError(409, "没有可以撤销的草稿变更。");
        data.spec = data.undo;
        data.undo = data.check = null;
        receipt(app, "已撤销上次草稿变更，保留历史记录。");
        break;
      case "pause":
        if (!data.active) throw new RequestError(409, "当前应用未启用。");
        data.active = false;
        data.liveSince = app.revision + 1;
        data.check = null;
        receipt(app, "正式入口已停用，保留历史记录。");
        break;
      case "rollback":
        if (!data.previous || !data.active) throw new RequestError(409, "没有可以回退的版本。");
        data.live = data.previous;
        data.previous = null;
        data.version--;
        data.liveSince = app.revision + 1;
        data.check = null;
        data.undo = null;
        receipt(app, "正式入口已回退至 v" + data.version + "，较新的配置留在草稿中。");
        break;
      case "publish":
        canPublish(app);
        data.task = newTask(action);
        break;
      case "modify":
        if (!prompt.trim()) throw new RequestError(400, "请填写修改要求。");
        data.task = newTask(action, prompt.trim());
        break;
      case "check":
      case "repair":
        if (action === "repair" && data.check?.passed !== false) throw new RequestError(409, "当前没有待修复的检查。");
        data.task = newTask(action);
        data.check = null;
        break;
    }
  });
}
