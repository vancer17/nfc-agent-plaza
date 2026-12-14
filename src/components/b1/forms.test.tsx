/** B1 数值补录与位置确认都需要经营者确认；回传数据保持单位、顺序和版本。 */
import {describe,it,expect,vi} from "vitest";
import {fireEvent,render,screen,waitFor} from "@testing-library/react";
import {MeasureForm} from "./measure-form";
import {LocationForm} from "./location-form";

describe("经营者经营数据补充",()=>{
  it("只更正本期工时即可提交完整两期，并保留版本和数据来源", async()=>{
    const submit=vi.fn();
    render(<MeasureForm kind="staffing" saved={{kind:"staffing",current:[180,36],previous:[160,40],
      revision:2,scope:"午市",estimated:true}} endpoint="/api/merchant/shops/sample/diagnosis" disabled={false} submit={submit} skip={vi.fn()}/>);
    fireEvent.change(screen.getByRole("spinbutton",{name:"本期前厅实际投入工时"}),{target:{value:"45"}});
    expect(screen.getByRole("radio",{name:"商家估算"})).toBeChecked();
    fireEvent.click(screen.getByRole("button",{name:"确认并分析"}));
    await waitFor(()=>expect(submit).toHaveBeenCalledWith({kind:"staffing",current:[180,45],previous:[160,40],
      revision:2,scope:"午市",estimated:true}));
  });
  it("可仅确认门店登记地址，不依赖设备定位",()=>{
    const submit=vi.fn(),skip=vi.fn();
    render(<LocationForm address="沿江商圈" saved={null} disabled={false} submit={submit} skip={skip}/>);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button",{name:"仅用于本次分析"}));
    expect(submit).toHaveBeenCalledWith({kind:"location",label:"沿江商圈",save:false,revision:0});
    fireEvent.click(screen.getByRole("button",{name:"跳过定位"}));expect(skip).toHaveBeenCalledTimes(1);
  });
  it("地址变化后清除旧坐标，手动搜索只带查询关键词",()=>{
    const submit=vi.fn();
    render(<LocationForm address="江北旧店" saved={{kind:"location",label:"江北旧店",latitude:31,longitude:121,
      revision:2,save:true}} disabled={false} submit={submit} skip={vi.fn()}/>);
    expect(screen.getByRole("link",{name:"在地图中核对"})).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox",{name:"确认门店地址或所属商圈"}),{target:{value:"江南路分店"}});
    expect(screen.queryByRole("link",{name:"在地图中核对"})).toBeNull();
    const link=screen.getByRole("link",{name:"在地图搜索门店或地址"});
    expect(new URL(link.getAttribute("href")!).searchParams.get("keyword")).toBe("江南路分店");
    fireEvent.click(screen.getByRole("button",{name:"确认并保存位置"}));
    expect(submit).toHaveBeenCalledWith({kind:"location",label:"江南路分店",save:true,revision:2});
  });
});
