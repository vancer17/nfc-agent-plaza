/** 工厂项目图标和灵感短句。图标只表达用途，不决定模板、存储结构或功能。 */
import { AppWindow, CarFront, ClipboardCheck, Package, Piano, type LucideIcon } from "lucide-react";
import type { ReactElement } from "react";
import s from "./workspace.module.css";

/** 首页、侧栏、版本历史共用的展示属性。 */
type Visual = { icon: LucideIcon; color: string; match: RegExp; label: string; prompt: string };

/** 选择后仍可修改文字或附件。 */
export const ideas: Visual[] = [
  /** 预约和排期。 */
  { icon:Piano, color:"#7655dd", match:/琴房|预约|排期|订房/, label:"琴房预约",
    prompt:"我有三间琴房，帮我做个按小时预约的应用，同一间琴房不能重复预约。" },
  /** 库存流转。 */
  { icon:Package, color:"#008a78", match:/仓库|库存|出入库|进销存/, label:"仓库出入库",
    prompt:"做一个仓库出入库应用，记录每次进出，库存不够时不能出库。" },
  /** 维修登记。 */
  { icon:CarFront, color:"#d76824", match:/汽修|工单|汽车|洗车/, label:"汽修工单",
    prompt:"做个汽修登记应用，按车牌查历史工单，自动合计工时费和配件费。" },
  /** 检查与复核。 */
  { icon:ClipboardCheck, color:"#3769dc", match:/巡检|复检|设备|检查/, label:"设备巡检",
    prompt:"做个设备巡检应用，发现异常时能指派维修人、设置期限和跟踪复检。" },
];

/** 未匹配行业的项目统一使用通用应用标志。 */
export function projectVisual(title: string): Pick<Visual,"color"|"icon"> {
  return ideas.find(/** 按应用名称找到对应图标。 */ item => item.match.test(title)) ?? {icon:AppWindow, color:"#3769dc"};
}

/** 最近使用卡片与导航的同色插画。 */
export function ProjectArt({ title }: { title: string }): ReactElement {
  const { color, icon:Icon } = projectVisual(title);
  return <span className={s.art + " " + s.projectArt} style={{color}}>
    <svg viewBox="0 0 160 100" aria-hidden="true">
      <g transform="rotate(-8 78 50)">
        <rect x="35" y="21" width="83" height="67" fill="currentColor" opacity=".36" rx="10"/>
        <rect x="32" y="17" width="83" height="67" fill="white" rx="10"/>
        <path d="M32 27Q32 17 42 17H105Q115 17 115 27V36H32" fill="currentColor"/>
        <path d="M50 12V23 M96 12V23" stroke="currentColor" strokeWidth="5" strokeLinecap="round"/>
        <path d="M45 48H95M45 59H85M45 70H65" stroke="currentColor" opacity=".32" strokeWidth="5" strokeLinecap="round"/>
      </g>
      <g transform="translate(80,42) rotate(7 26 23)">
        <rect width="52" height="45" rx="10" fill="currentColor"/>
        <Icon x="9" y="5" width="34" height="34" stroke="white" strokeWidth={1.6}/>
      </g>
    </svg>
  </span>;
}
