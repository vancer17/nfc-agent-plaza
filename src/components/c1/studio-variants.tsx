/** C1 候选制作与本店风格。改版和转画幅共享同一份母稿，风格只由商户主动保存与应用。 */
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { useState, type ReactElement } from "react";
import type { StudioState, StudioVersion } from "@/domain/c1/studio";
import { variantAspect, variantLimit, type StudioBrand, type VariantRequest } from "@/domain/c1/variants";
import type { StudioSubmission } from "./use-studio-session";
import s from "./studio-tools.module.css";
import v from "./studio-variants.module.css";

/** 编辑中只使用当前作品和本店的已授权内容。 */
interface Props {
  version:StudioVersion; brands:StudioBrand[]; photos:NonNullable<StudioState["shopPhotos"]>;
  locked:boolean; different:boolean; ready:boolean; assistant?:boolean; issue:string;
  submit:(input:StudioSubmission)=>Promise<boolean>; close:()=>void; branch:()=>void;
}
/** 单份候选输入，未指定画幅时沿用原设置。 */
type Item = VariantRequest["items"][number];

/** 界面只提交风格标识与修订，渲染使用的真实内容由服务端解析。 */
function reference({id,revision}:StudioBrand):NonNullable<VariantRequest["brand"]> {
  return {id,revision};
}

/** 仅保存排版、配色和收尾。名称与更新当前版本样式分别确认。 */
function BrandManager({brands,submit,version,locked,use}:Pick<Props,"brands"|"submit"|"version"|"locked"> & {
  use:(brand:StudioBrand)=>void;
}):ReactElement {
  const [name,setName] = useState("");
  const [editing,setEditing] = useState<StudioBrand>();
  const [confirm,setConfirm] = useState<"delete"|"replace">();
  const [notice,setNotice] = useState("");
  /** 自行切换编辑目标时不将待确认删除操作迁移到另一份风格。 */
  function edit(brand?:StudioBrand):void {
    setEditing(brand);
    setName(brand?.name ?? "");
    setConfirm(undefined);
    setNotice("");
  }
  /** 只在服务端确认后清理表单。 */
  async function write(action:StudioSubmission):Promise<void> {
    if (await submit(action)) {
      edit();
      setNotice(action.action === "deleteBrand" ? "已删除风格，现有作品未改变。" : "已保存到本店。");
    }
  }
  return <>
    <p>保存第 {version.version} 版的字体、配色、字幕和片尾布局。标志图片需在使用时重新选择。</p>
    <div className={v.form}>
      <input aria-label="风格名称" placeholder="给这份风格命名" maxLength={40} value={name} disabled={locked || !!confirm}
        onChange={/** 输入仅供命名，无权修改样式字段。 */ event => setName(event.target.value)}/>
      {!editing ? <button disabled={locked || !name.trim()} className={s.primary}
        onClick={/** 提取正在查看的成片风格。 */ () => void write({action:"saveBrand",version:version.version,name})}>存为本店风格</button>
        : confirm ? <>
          <p>{confirm === "delete" ? "删除后将不能再套用，现有作品不受影响。" : "用本版风格替换「" + editing.name + "」？"}</p>
          <div className={s.row}>
            <button disabled={locked} onClick={/** 放弃不可逆的操作。 */ () => setConfirm(undefined)}>取消</button>
            <button disabled={locked} onClick={/** 绑定正在编辑的修订号。 */ () => void write(confirm === "delete"
              ? {action:"deleteBrand",target:reference(editing)}
              : {action:"saveBrand",version:version.version,name,target:reference(editing)})}>
              {confirm === "delete" ? "确认删除" : "确认更新"}</button>
          </div>
        </> : <div className={s.row}>
          <button disabled={locked} onClick={/** 不保存本次编辑。 */ () => edit()}>取消</button>
          <button disabled={locked || !name.trim() || name.trim() === editing.name}
            onClick={/** 改名保留已有的设置。 */ () => void write({action:"renameBrand",target:reference(editing),name})}>改名</button>
          <button disabled={locked || !name.trim()} onClick={/** 二次确认后才覆盖。 */ () => setConfirm("replace")}>用本版更新</button>
          <button disabled={locked} onClick={/** 二次确认后才删除。 */ () => setConfirm("delete")}>删除</button>
        </div>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {brands.map(/** 展示保存时的原始字幕和片尾参数，不带入原片内容。 */ brand =>
      <div key={brand.id} className={v.form}>
        <strong>{brand.name}</strong>
        <p><span className={v.dot} style={{backgroundColor:"rgb("+brand.typography.font_color.slice(0,3).join(" ")+")"}}/>
          {brand.typography.typeface === "NotoSerif" ? "宋体" : brand.typography.typeface === "NotoBold" ? "粗黑体" : "黑体"}
          {" · " + brand.typography.font_size + " 号字"}{brand.fadeMs && " · 淡出"}{brand.logo && " · 标志布局"}</p>
        <div className={s.row}>
          <button disabled={locked} onClick={/** 载入当前名称以便修改。 */ () => edit(brand)}>管理</button>
          <button className={s.stamp} disabled={locked} onClick={/** 返回候选设置，尚未提交制作。 */ () => use(brand)}>套用风格</button>
        </div>
      </div>)}
  </>;
}

/** 同一面板可直接转画幅，也可以为每个版本分别给助手一条修改要求。 */
export function StudioVariants({version,brands,photos,locked,different,ready,assistant=true,issue,submit,close,branch}:Props):ReactElement {
  const [manage,setManage] = useState(false);
  const [items,setItems] = useState<Item[]>([{}]);
  const [selected,setSelected] = useState("");
  const [logo,setLogo] = useState("");
  const brand = brands.find(/** 应用时再次匹配当前可见门店列表。 */ b => b.id === selected);
  const logos = photos.filter(/** 不允许普通照片替代已授权的商标。 */ item => item.logo);
  const choices = items.map(/** 对空指令不调用助手。 */ item => ({
    aspect:item.aspect,direction:item.direction?.trim() || undefined,
  }));
  const duplicate = new Set(choices.map(/** 不重复排队同一方向。 */ item => JSON.stringify(item))).size !== choices.length;
  const invalid = choices.some(/** 每项都需要明确目标。 */ item => !item.aspect && !item.direction && !brand);
  /** 手动选择风格后需重新明确使用的标志。 */
  function select(id:string):void {
    setSelected(id);
    setLogo("");
    setManage(false);
  }
  /** 保留其他候选尚未提交的方向。 */
  function change(index:number, patch:Item):void {
    setItems(items.map(/** 仅修改当前行。 */ (item,i) => i === index ? {...item,...patch} : item));
  }
  /** 明确制作后才入队，不占用当前编辑框的选区或本轮附件。 */
  async function make():Promise<void> {
    if (await submit({action:"variants",baseVersion:version.version,items:choices,
      brand:brand && reference(brand),logoId:brand?.logo && logo ? logo : undefined})) close();
  }
  return <section className={s.panel} aria-label="多稿与本店风格">
    <header>
      <button aria-label="返回创作助手" onClick={close}><ArrowLeft/></button>
      <strong>{manage ? "本店风格" : "多稿与画幅"}</strong><span>第 {version.version} 版</span>
      <button disabled={locked} onClick={/** 管理和应用互不触发保存。 */ () => setManage(!manage)}>{manage ? "返回多稿" : "本店风格"}</button>
    </header>
    {issue && <p role="alert" className={s.issue}>{issue}</p>}
    <div className={s.body}>
      {manage ? <BrandManager version={version} brands={brands} submit={submit} locked={locked} use={/** 先选中，再确认。 */ b => select(b.id)}/> : <>
        <p>每份候选都从第 {version.version} 版开始。只换画幅时保留完整画面，填入要求后由助手改编。</p>
        {brands.length > 0 && <select aria-label="使用本店风格" value={brand?.id ?? ""} disabled={locked}
          onChange={/** 更换风格清除旧标志选择。 */ event => select(event.target.value)}>
          <option value="">沿用原稿风格</option>
          {brands.map(/** 按同店风格 ID 选择。 */ b => <option key={b.id} value={b.id}>{b.name}</option>)}
        </select>}
        {brand?.logo && <select aria-label="本店标志" disabled={locked} value={logo}
          onChange={/** 提交时由后台复核授权。 */ event => setLogo(event.target.value)}>
          <option value="">保留当前标志设置</option>
          {logos.map(/** 只展示本店授权照片。 */ item => <option key={item.id} value={item.id}>使用布局 · {item.name}</option>)}
        </select>}
        {items.map(/** 有序独立的候选，删除时保留其余输入。 */ (item,index) =>
          <div className={v.form} key={index}>
            <div className={s.row}>
              <strong>候选 {index+1}</strong>
              {items.length > 1 && <button aria-label={"移除候选 "+(index+1)} disabled={locked}
                onClick={/** 尚未提交的候选可直接移除。 */ () => setItems(items.filter(/** 只移除点击项。 */ (_,i) => i !== index))}><Trash2/></button>}
            </div>
            <select aria-label={"候选 "+(index+1)+" 画幅"} value={item.aspect ?? ""} disabled={locked}
              onChange={/** 未指定则由原稿或创意指令决定。 */ event => change(index,{aspect:variantAspect.safeParse(event.target.value).data})}>
              <option value="">沿用原画幅</option>
              <option value="9:16">竖版 9∶16</option>
              <option value="16:9">横版 16∶9</option>
              <option value="1:1">方版 1∶1</option>
            </select>
            <textarea aria-label={"候选 "+(index+1)+" 创作要求"} value={item.direction ?? ""} disabled={locked || !assistant}
              placeholder={assistant ? "可选，告诉助手这版怎么改" : "助手离线，仍可换画幅和风格"} rows={2} maxLength={1000}
              onChange={/** 只将要求发给对应候选。 */ event => change(index,{direction:event.target.value})}/>
          </div>)}
        {items.length < variantLimit && <button disabled={locked} onClick={/** 新稿沿用原画幅。 */ () => setItems([...items,{}])}><Plus/>添加候选</button>}
      </>}
    </div>
    {!manage && <footer>
      <p>{duplicate && !invalid ? "请为候选选择不同画幅或创作要求。" : "复用已有素材，保留原稿和已采用版。"}</p>
      {different ? <button className={s.primary} disabled={locked} onClick={branch}>从第 {version.version} 版继续</button> :
        <button className={s.primary} disabled={locked || !ready || invalid || duplicate} onClick={/** 明确提交整批。 */ () => void make()}>制作 {items.length} 份候选</button>}
      <button onClick={close}>取消</button>
    </footer>}
  </section>;
}
