/**
 * 应用工厂登记、列表与单据详情共用受控结构。正式数据只在独立的经营者界面打开。
 * 草稿里的角色切换只是可见字段预览，不能产生任何真实对外访问权限。
 */
import { useEffect, useState, type FormEvent, type ReactElement } from "react";
import { ArrowLeft, ChevronRight, MessageSquarePlus, PawPrint, Plus, RefreshCw, Scissors, Shirt, WandSparkles } from "lucide-react";
import { examples, templates, type FactoryApp, type FactoryField, type FactoryKind, type FactoryRow, type FactorySpec } from "@/domain/app-factory/model";
import type { FactoryClient } from "./input";
import s from "./workspace.module.css";

/** 场景名词和主操作在列表、表单中保持一致。 */
const scenes = {
  /** 洗衣收件。 */ laundry: { icon:Shirt, noun:"工单", add:"收衣登记" },
  /** 宠物寄养。 */ pet: { icon:PawPrint, noun:"寄养单", add:"寄养登记" },
  /** 理发预约。 */ book: { icon:Scissors, noun:"预约", add:"新增预约" },
} satisfies Record<FactoryKind, { icon: typeof Shirt; noun: string; add: string }>;

/** 列表只接收已经选定版本的表单，不能通过预览身份切换到正式表。 */
type RecordsProps = {
  api: FactoryClient; app: FactoryApp; spec: FactorySpec; live: boolean; enabled: boolean;
  setSaving: (value: boolean) => void; setDirty: (value: boolean) => void; saving: boolean;
  chat: () => void; changes: () => void;
};

/** 表单维护增量而非把整条旧记录抄回服务端。 */
type Edit = { original?: FactoryRow; values: Record<string, string> };

/** 为新单生成可改的编号和本地日历日期，状态以当前应用首项为准。 */
function newRecord(spec: FactorySpec): Edit {
  const today = new Date();
  const date = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const suffix = crypto.getRandomValues(new Uint32Array(1))[0].toString(36).toUpperCase();
  return { values:{ code:date.replaceAll("-", "") + "-" + suffix, date, status:spec.statuses[0] } };
}

/** 根据当前版本的列类型生成原生控件。旧单编号只读，状态始终单选。 */
function Control({ field, spec, edit, update }: {
  field: FactoryField; spec: FactorySpec; edit: Edit; update: (key: string, value: string) => void;
}): ReactElement {
  const value = edit.values[field.key] ?? "";
  const common = {
    value, required:field.required, name:field.key,
    /** 写入本地输入缓冲，切换对话或追加字段时不会丢失。 */
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>): void =>
      update(field.key, event.currentTarget.value),
  };
  const isNumber = field.type === "number";
  if (field.type === "status") return <select {...common}>{spec.statuses.map(
    /** 进度文本和值都来自当前应用。 */ (status): ReactElement => <option key={status}>{status}</option>)}</select>;
  if (field.type === "multiline") return <textarea {...common} maxLength={2000} rows={3} />;
  return <input {...common} type={field.type} maxLength={field.key === "code" ? 48 : 120}
    min={isNumber ? (field.key === "quantity" ? 1 : 0) : undefined} max={isNumber ? 99999999.99 : undefined}
    step={isNumber ? (field.key === "quantity" ? 1 : .01) : undefined}
    readOnly={Boolean(edit.original && field.key === "code")} placeholder={field.required ? "请输入" : "选填"} />;
}

/** 演示一条已关联样例，只读取允许公开的字段，不显示内部备注、其他顾客或编辑控件。 */
function Customer({ spec, row }: {spec: FactorySpec; row?: FactoryRow}): ReactElement {
  const status = row?.values.status;
  const pos = spec.statuses.indexOf(status ?? "");
  return <div className={s.col}>
    <div className={s.spread}><h3>我的{scenes[spec.kind].noun}</h3><span className={s.stamp}>只读演示</span></div>
    <p className={s.tip}>用一条样例预览顾客能看到的进度。尚未开放真实顾客入口。</p>
    {!row ? <p>还没有样例。</p> : <>
      <div className={s.spread}><strong>{row.values.item}</strong><span className={s.stamp + " " + s.ok}>{status}</span></div>
      {spec.kind !== "book" && <div className={s.flow}>{spec.statuses.map(
        /** 用当前进度标记已过节点和当前节点。 */ (label, i): ReactElement =>
          <div key={label} className={s.phase + " " + (i < pos ? s.past : i === pos ? s.now : "")}>
            <span className={s.dot} />{label}</div>)}</div>}
      <div>{spec.fields.map(/** 先过滤字段再渲染，避免把内部值隐藏在顾客视图的 DOM 中。 */ (field): ReactElement | null =>
        field.internal || ["item", "customer", "status"].includes(field.key) ? null :
          <div className={s.dimrow} key={field.key}><span>{field.label}</span><span>{row.values[field.key] || "待填写"}</span></div>)}</div>
    </>}
  </div>;
}

/** 加载真实分页和单据值，保存后等待服务端独立回读，再刷新列表。 */
export function Records({ api, app, spec, live, enabled, saving, setDirty, setSaving, chat, changes }: RecordsProps): ReactElement {
  const scene = scenes[spec.kind];
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [role, setRole] = useState("经营者");
  const [edit, setEdit] = useState<Edit>();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [snapshot, setSnapshot] = useState<{revision: number; rows: FactoryRow[]; total: number}>();
  const {id, revision} = app;
  const result = snapshot?.revision === revision ? snapshot : undefined;

  useEffect(/** 草稿任务结束、翻页或编辑保存后，重新加载此版本可读列表。 */ () => {
    if (!enabled) return;
    const controller = new AbortController();
    api.rows(id, live, page, controller.signal).then(/** 晚到的数据不得覆盖新页。 */ (next): void => {
      if (!controller.signal.aborted) setSnapshot({...next, revision});
    }).catch(/** 接口失败时不给出虚假的空列表。 */ (cause: unknown): void => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "列表读取失败。");
    });
    return /** 切换应用或进入版本确认时停止旧读取。 */ (): void => controller.abort();
  }, [api, enabled, id, live, page, refresh, revision]);

  /** 新增、详情和取消共用编辑状态切换。 */
  function show(next?: Edit): void {
    setDirty(false);
    setEdit(next);
    setMessage("");
    setError("");
  }

  /** 只更新当前正在编辑的单据，允许保留未保存值。 */
  function update(key: string, value: string): void {
    if (!edit) return;
    setDirty(true);
    setEdit({ ...edit, values:{ ...edit.values, [key]:value } });
  }

  /** 示例只填充试用表，始终保留新单编号。 */
  function fill(): void {
    if (!edit || live || edit.original) return;
    const { code } = edit.values;
    setDirty(true);
    setEdit({values:{ ...examples[spec.kind][0], code, status:spec.statuses[0] }});
  }

  /** 重新获取目标页，清空过期的错误与旧列表。 */
  function reload(target = page): void {
    setSnapshot(undefined);
    setPage(target);
    setError("");
    setRefresh(refresh + 1);
  }

  /** 编辑时只提交发生变化的键，避免覆盖并发更改或清空旧单选项。 */
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!edit || saving || !enabled) return;
    const changes: Record<string, string> = {};
    for (const field of spec.fields) {
      const value = (edit.values[field.key] ?? "").trim();
      if (!edit.original || value !== (edit.original.values[field.key] ?? "")) changes[field.key] = value;
    }
    if (!Object.keys(changes).length) { show(); return; }
    setSaving(true);
    setError("");
    try {
      const saved = await api.save(app, live, changes, edit.original?.id);
      show();
      setMessage((live ? "记录已保存" : "样例已保存") + " · " + saved.values.code + " · " + saved.values.status);
      reload(edit.original ? page : 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "保存结果未确认，请刷新后核对。");
    } finally { setSaving(false); }
  }

  return <section className={s.preview + (live ? " " + s.full : "")} aria-label={live ? "正式应用" : "试用预览"}>
    <div className={s.spread}>
      <strong className={s.label}>{live ? "正式应用 · " + app.shopName : "试用预览"}</strong>
      {live ? <span className={s.stamp + " " + s.ok}>v{app.version} · 已启用</span>
        : <div className={s.toggle} aria-label="预览身份">{["经营者","店员","顾客"].map(
          /** 仅切换试用视图，不改变请求的门店、版本或访问权限。 */ (label): ReactElement =>
            <button type="button" key={label} disabled={saving} aria-pressed={role === label}
              onClick={/** 视角切回经营者后可继续编辑未提交记录。 */ (): void => setRole(label)}>{label}</button>)}</div>}
    </div>
    {!live && role === "店员" && <p className={s.tip}>仅演示店员视角。店员账号尚未开放。</p>}
    <div className={s.pvbody}>
      <div className={s.pvbar + " " + s.spread}>
        <div className={s.row}><scene.icon size={17} /><strong>{spec.title}</strong></div>
        <span className={s.stamp + " " + (live ? s.ok : s.neutral)}>{live ? "正式数据" : "示例数据"}</span>
      </div>
      <div className={s.content}>
        {error && <div role="alert" className={s.alert}>{error}
          {!edit && <button type="button" className={s.link} onClick={/** 重试失败的分页。 */ (): void => reload()}>重试</button>}</div>}
        {message && role !== "顾客" && <p className={s.announce} role="status">{message}</p>}
        {!result && !error && !edit && <p role="status">正在读取记录…</p>}
        {!live && role === "顾客" ? result && <Customer spec={spec} row={result.rows[0]} />
          : edit ? <form className={s.col} onSubmit={save}>
            <div className={s.spread}>
              <div className={s.row}><button className={s.icon} type="button" aria-label="返回列表" disabled={saving}
                onClick={/** 放弃本次编辑。 */ (): void => show()}><ArrowLeft size={17} /></button>
                <h3>{edit.original ? scene.noun + "详情" : scene.add}</h3></div>
              {!live && !edit.original && <button type="button" disabled={saving} onClick={fill} className={s.link}>
                <WandSparkles size={15} />填入样例</button>}
            </div>
            <fieldset className={s.fields} disabled={saving}>
              {spec.fields.map(/** 动态字段适配当前应用快照，追加字段允许历史记录留空。 */ (f): ReactElement => {
                const added = !live && !(app.live ?? templates[spec.kind]).fields.some(
                  /** 新增标识由稳定业务键派生。 */ (old): boolean => old.key === f.key);
                return <label className={s.field + (added ? " " + s.added : "") + (f.type === "multiline" ? " " + s.wide : "")} key={f.key}>
                  <span>{f.label}{f.required ? " *" : ""}{f.internal ? <span className={s.green}> 仅店内</span> :
                    added && <span className={s.green}> 新增</span>}</span>
                  <Control field={f} spec={spec} edit={edit} update={update} />
                </label>;
              })}
            </fieldset>
            <div className={s.spread}>
              <span className={s.tiny}>{live ? "保存将写入正式记录" : "仅修改试用数据"}</span>
              <div className={s.row}>
                <button className={s.out} type="button" disabled={saving} onClick={/** 取消编辑。 */ (): void => show()}>取消</button>
                <button className={s.primary} type="submit" disabled={saving || !enabled}>{saving ? "保存中…" : live ? "保存记录" : "保存样例"}</button>
              </div>
            </div>
          </form> : result && <div className={s.col}>
            <div className={s.spread}>
              <div className={s.row}><h3>{scene.noun}列表 <span className={s.tiny}>{result.total}</span></h3>
                <button className={s.icon} type="button" onClick={/** 重新读取本页。 */ (): void => reload()} aria-label="刷新列表"><RefreshCw size={15} /></button></div>
              <button className={s.primary} type="button" onClick={/** 按当前版本新建。 */ (): void => show(newRecord(spec))}>
                <Plus size={16} />{scene.add}</button>
            </div>
            {result.total === 0 ? <p className={s.tip}>还没有{scene.noun}，点击「{scene.add}」开始。</p> :
              <div>{result.rows.map(/** 保留完整原始行用于生成增量。 */ (row): ReactElement =>
                <button className={s.item} type="button" key={row.id}
                  onClick={/** 打开已登记记录。 */ (): void => show({ original:row, values:row.values })}>
                  <span className={s.avatar}><scene.icon size={16} /></span>
                  <span className={s.grow}><strong>{row.values.item} · {row.values.customer}</strong>
                    <span className={s.detail}>{row.values.code}　{row.values.date}</span>
                    {spec.fields.map(/** 追加的简短字段同步到列表，避免展开长备注。 */ (f): ReactElement | null =>
                      f.type !== "multiline" && !templates[spec.kind].fields.some(
                        /** 模板字段已经在主信息或详情显示。 */ (old): boolean => old.key === f.key) ?
                        <span className={s.detail} key={f.key}>{f.label}　{row.values[f.key] || "未填"}</span> : null)}
                  </span>
                  <span className={s.stamp + " " + (row.values.status === spec.statuses[0] ? s.neutral : s.ok)}>{row.values.status}</span>
                  <ChevronRight size={16} />
                </button>)}</div>}
            {result.total > 20 && <div className={s.actions}>
              <button className={s.out} disabled={page === 1} type="button" onClick={/** 读取前一页。 */ (): void => reload(page - 1)}>上一页</button>
              <span>{page} / {Math.ceil(result.total / 20)}</span>
              <button className={s.out} disabled={page * 20 >= result.total} type="button" onClick={/** 读取后一页。 */ (): void => reload(page + 1)}>下一页</button>
            </div>}
            {!live && <>
              <p className={s.tip}>{app.canUndo ? "草稿已更新，可点开一条记录试填新字段。" :
                "点开记录即可改状态。这里的试用数据不会进入正式应用。"}</p>
              <button className={s.out} type="button" onClick={chat}><MessageSquarePlus size={16} />试试对话修改</button>
            </>}
          </div>}
      </div>
    </div>
    {!live && <div className={s.spread}>
      <span className={s.tiny}>草稿仅你可见</span>
      <button className={s.link} type="button" onClick={changes} disabled={saving}>查看变更</button>
    </div>}
  </section>;
}
